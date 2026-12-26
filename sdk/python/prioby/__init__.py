"""Prioby SDK for Python (docs/sdk/spec.md).

Load with `prioby-run` (or `python -m prioby`) in front of the start command, or with `import prioby` in the app.
Does nothing unless PRIOBY_SDK_ENABLED=1. Never stops the app: every failure of the SDK is caught and logged.
Reports to Parca's WriteRaw, like the collector:
- prioby_async: the calls of the async database, Redis and HTTP clients in _LIBRARIES and the time until each completed, by the
  stack of the coroutine that WAITS for it, with those that started its task above. Unary gRPC calls (grpcio, grpc.aio) too: the
  gRPC library sends from its own thread, so the collector cannot name the caller. DB calls carry a bounded `operation` label:
  "SELECT orders" (the statement's first word and table), "GET", "pool wait" (all connections of a pool in use).
- prioby_memory (only with PRIOBY_MEMORY=1), sample type window_inuse_space: bytes by allocation stack, from tracemalloc
  (standard library), traced for TRACE_S of every flush interval: tracemalloc records every allocation (10-17x slower
  allocation-heavy code, NOTES "P14"), so it runs duty-cycled.
  Value: bytes of objects allocated in that window and still alive at its end, not the process's memory in use.
- prioby_calls (PRIOBY_COUNT=fn1,fn2, Python 3.12+): calls and time of the functions with these names.
Every call is counted and timed; its stack is taken to a budget of STACKS a second.
At exit, one last upload of what was collected since the previous one (EXIT_TIMEOUT_S at most).
shortcut: grpcio streams, and channels made before the SDK was loaded, are not timed; not asyncmy (compiled classes cannot be
changed); sync clients: the collector names those.
"""
import atexit
import base64
import contextvars
import functools
import gc
import gzip
import importlib.util
import json
import operator
import os
import random
import re
import sys
import threading
import time
import weakref

__all__ = ["pprof"]
__version__ = "1.4.0"

_inside = contextvars.ContextVar("prioby_inside", default=None)  # [True] while a recorded call runs: the calls it makes are part of it
_asked = contextvars.ContextVar("prioby_asked", default=())  # the functions of another thread that wait for what runs in this context
_lock = threading.RLock()  # a signal handler or __del__ may make a hooked call inside it
_forks = threading.RLock()  # held while the upload thread imports: a fork just then would leave the import locked in the child
_all = {}  # (kind, operation) or ("call", code object) -> _Series
_ops = set()  # operation labels used so far: the first OPS_MAX get their own, later ones are "other" (cardinality)
OPS_MAX = 50
STACKS = 100  # stacks taken per second, all series together
_planned = _taken = 0  # when the budget was last shared out, and the stacks taken since
_random = random.Random().random
_since = time.time()
_HERE = os.path.dirname(os.path.abspath(__file__)) + os.sep
_own_tracing = False  # tracemalloc is on because of the SDK (not the app)
TRACE_S = 0.2  # tracemalloc on for this long per flush interval
EXIT_TIMEOUT_S = 2  # the last upload at exit: a finished program waits at most this long
# memory that a process shares with those forked from it, from start() on: 1 while the server does not answer in time, when none waits for it at
# its end; and when the log had its last line: a queue that forks a process for each job must not fill it
_shared = [0.0, 0.0]
_memory = False  # PRIOBY_MEMORY=1
FRAMES = 16  # stack depth per allocation; the function is usually within the first few
_NO_STACK = (("[not unwound]", "", 0),)  # the collector's name for it


class _Series:
    """Calls and time of one operation, exact, and the stacks of the calls picked: {frames: [ns, calls, ns, calls]}: the calls that were
    certain to be picked, then the others, each weighed by 1 / its chance."""
    __slots__ = ("ns", "calls", "stacks", "seen", "spent", "chance", "per_ns", "alone")

    def __init__(self, alone=_NO_STACK):
        self.seen, self.spent, self.chance, self.per_ns, self.alone = 0, 0, 1.0, 0.0, alone
        self.clear()

    def clear(self):
        self.ns, self.calls, self.stacks = 0, 0, {}


def _series(kind, op=None):
    s = _all.get((kind, op))
    if s is None:
        with _lock:
            if op and op != "other" and op not in _ops:
                if len(_ops) >= OPS_MAX:
                    return _series(kind, "other")
                _ops.add(op)
            s = _all.setdefault((kind, op), _Series())
    return s


def _plan(now):
    """Once a second, and when the budget is used up: a series' chance to have a stack taken, from the calls since the last plan.
    One with few calls keeps all its stacks. The busy ones get the same number each, half of them by the number of calls and half
    by their time: a call that is slow among fast ones has its stack."""
    global _planned, _taken
    seconds = max(now - _planned, 10**8) / 10**9
    left, todo = STACKS, sorted(list(_all.values()), key=lambda s: s.seen)
    for i, s in enumerate(todo):
        rate = s.seen / seconds
        share = min(rate, left / (len(todo) - i))
        left -= share
        s.chance, s.per_ns = (1.0, 0.0) if share == rate else (share / 2 / rate, share / 2 * seconds / max(s.spent, 1))
        s.seen = s.spent = 0
    _planned, _taken = now, 0


_ASYNCIO = os.path.join(os.path.dirname(os.__file__), "asyncio")
_places = {}  # file name -> "own", "library", "loop" (the event loop: nobody above it started the task) or "" (asyncio's helpers, the SDK)


def _place(file):
    p = _places.get(file)
    if p is None:
        folder, name = os.path.split(file)
        if folder == _ASYNCIO or folder.endswith("/uvloop"):
            p = "loop" if name in ("__init__.py", "base_events.py", "events.py", "runners.py") else ""
        elif file.startswith(_HERE):
            p = ""
        else:
            p = "library" if re.search(r"/(site|dist)-packages/|/lib/python\d|^<frozen ", file) else "own"
        if len(_places) >= 10000:  # code compiled under a new name each time
            _places.clear()
        _places[file] = p
    return p


def _task():
    try:
        return sys.modules["asyncio"].current_task()
    except Exception:  # no event loop runs here (gRPC in a thread, trio)
        return None


def _started_by(f):
    """Who starts a task: the frames up to the first coroutine of the app's own code, the task that this runs in, and who started that one.
    Runs for every task: no line numbers yet, and the callers of that coroutine are looked up when a stack is taken. Each frame costs 0.2 us."""
    out = []
    while f is not None and len(out) < 20:
        co = f.f_code
        p = _places.get(co.co_filename)
        if p is None:
            p = _place(co.co_filename)
        if p:
            if p == "loop":
                break
            out.append((co, f.f_lasti))
            if p == "own" and co.co_flags & 0x280:  # a coroutine or an async generator: only plain functions return before the task runs
                break
        f = f.f_back
    if out:
        task = _task()
        if task:
            by = getattr(task, "_prioby", None)
            if by and by[:len(out)] == out:
                return by  # a function that starts itself again and again is there once
            out.append((None, weakref.ref(task)))
            if by:
                out += by
    return out[:20]


_PARTS = {"coroutine": operator.attrgetter("cr_frame", "cr_await"), "generator": operator.attrgetter("gi_frame", "gi_yieldfrom"),
          "async_generator": operator.attrgetter("ag_frame", "ag_await")}


def _awaits(task):
    """The frames of a task that waits, outermost first."""
    out, c = [], task and task.get_coro()
    while c is not None:
        part = _PARTS.get(type(c).__name__)
        if part:
            f, c = part(c)
            if f:
                out.append(f)
        else:  # coroutine.__await__(), a step of an async generator: each refers to one of those alone
            c = next((x for x in gc.get_referents(c) if type(x).__name__ in _PARTS), None)
    return out


def _mend(frames, task):
    """Before 3.14, while an error (a timeout, a cancel) goes through `await pool.acquire()` or anything else with its own __await__, the
    function that awaits it is not on the stack. The coroutines of the task still refer to each other: it is put back."""
    c = task.get_coro()
    at = next((i for i, f in enumerate(frames) if _place(f.f_code.co_filename) == "loop"), len(frames))
    while c is not None:
        f = getattr(c, "cr_frame", None) or getattr(c, "gi_frame", None)
        if f in frames:
            at = frames.index(f)
        elif f:
            frames.insert(at, f)
        c = next((x for x in gc.get_referents(c) if type(x).__name__ in ("coroutine", "coroutine_wrapper", "generator")
                  and getattr(x, "cr_running", getattr(x, "gi_running", True))), None)


_lines = {}  # (id of a code object, position in it) -> the code, which keeps that id its own, and its function, file and line


def _line(co, at):
    """The function, file and line of a position in code. Kept: to find the line takes 1 us and more in a long function."""
    known = _lines.get((id(co), at))
    if known is None:
        if len(_lines) >= 10000:
            _lines.clear()
        known = _lines[id(co), at] = co, (co.co_qualname, co.co_filename, next((line for a, b, line in co.co_lines() if a <= at < b), None))
    return known[1]


def _stack(f):
    """Leaf first, like pprof. A task's first function is followed by the functions that started the task (gather, create_task) and
    their callers, or that wait for it in another thread: they are not on its stack."""
    frames, out, task = [], [], _task()
    while f is not None and len(frames) < 64:
        frames.append(f)
        f = f.f_back
    if task and sys.version_info < (3, 14) and sys.exception():
        _mend(frames, task)
    by = [*getattr(task, "_prioby", ()), *_asked.get()]
    first = getattr(task.get_coro(), "cr_frame", None) if task and by else None
    for f in frames:
        co = f.f_code
        if not co.co_filename.startswith(_HERE):
            out.append(_line(co, f.f_lasti))
        if f is first:
            for c, at in by:
                if c:
                    co = c
                    out.append(_line(co, at))
                else:  # co runs in this task: the functions that wait for co
                    above = _awaits(at())
                    while above and above.pop().f_code is not co:
                        pass
                    out += [_line(f.f_code, f.f_lasti) for f in reversed(above)]
    return tuple(out[:128])


def _pick(s, now, ns=0, f=None):
    """The stack of a call of series s (from frame f, or this one: the SDK's own are left out), and the number of calls it counts for;
    None, 0 when the call is left out for the budget."""
    global _taken
    if _taken >= STACKS or now - _planned > 10**9:
        _plan(now)
    s.seen += 1
    s.spent += ns
    chance = ns * s.per_ns
    if chance < s.chance:
        chance = s.chance
    if chance < 1.0 and _random() >= chance:
        return None, 0
    _taken += 1
    return _stack(f or sys._getframe()), 1 if chance >= 1.0 else 1 / chance


def _begin(find, arg=None, now=False):
    """A hooked call starts: its record, or None inside a call that is recorded already. find(arg) gives its series. The stack is taken
    by _end: the functions that await a call are on the stack again when it ends. now: they will not be, take it here."""
    mark = _inside.get()
    if mark and mark[0]:
        return None
    try:
        s, mark = find(arg), [True]
        picked = _pick(s, time.perf_counter_ns()) if now else None
        _inside.set(mark)
        return s, picked, mark, time.perf_counter_ns()
    except Exception as e:
        _warn(f"a call was not recorded: {e!r}")


def _end(call, calls=1, f=None):
    s, picked, mark, t = call
    now = time.perf_counter_ns()
    ns = now - t
    if mark:
        mark[0] = False  # not _inside.reset: tasks and callbacks made during the call hold the same mark, and outlive it
    try:
        frames, weight = picked or _pick(s, now, ns, f)
    except Exception as e:
        frames, weight = None, 0
        _warn(f"a stack was not taken: {e!r}")
    with _lock:
        s.ns += ns
        s.calls += calls
        if frames:
            e = s.stacks.setdefault(frames, [0, 0, 0, 0])
            i = 2 if weight > 1 else 0
            e[i] += ns * weight
            e[i + 1] += calls * weight


# a space or comment (1), quoted text (2, 3, 4), $tag$ (5), a word (6; what is not ASCII is part of it: größe, ग्राहक), else a sign
_SQL_TOKEN = re.compile(r"([\s\ufeff]+|--[^\n]*|/\*(?s:.*?)\*/)|'([^']*)'|\"([^\"]*)\"|`([^`]*)`|(\$(?!\d)\w*\$)|([^\x00-#%-/:-@\[-^`{-\x7f\s\ufeff]+)|(?s:.)")
# plain columns after SELECT, each with its comma: passed over in one step (an ORM lists them all)
_SQL_COLUMNS = re.compile(r"(?:\s*N(?:\.N)*(?:\s+AS\s+N)?\s*,)*".replace("N", r"(?:(?!FROM\b)[\w$]+|\"[^\"\\]*\"|`[^`\\]*`)"), re.I)
_SQL_COUNT = re.compile(r"\s+|[\w$]+|\"[^\"]*\"|`[^`]*`|.")
_SQL_BEFORE = {"SELECT": "FROM", "DELETE": "FROM", "INSERT": "INTO", "REPLACE": "INTO", "UPDATE": ""}  # the word before the table
_SQL_BETWEEN = {"SELECT": ("ONLY",), "DELETE": ("ONLY",), "UPDATE": ("ONLY", "LOW_PRIORITY", "IGNORE", "OR", "ROLLBACK", "ABORT", "FAIL", "REPLACE")}


def _sql_op(s):
    """"SELECT orders": the first word of the statement and its table (docs/sdk/spec.md, section 5). No values: no data leaves."""
    verb = last = name = ""
    level, want, fresh = 0, False, True  # want: the next name is the table; fresh: a query starts here, its own brackets do not count
    pos, left, columns = 0, 2000, (0, 0)
    while left > 0 and (m := _SQL_TOKEN.match(s, pos)):
        t, what, pos, left = m[0], m.lastindex, m.end(), left - 1
        if what == 1:
            if name:
                break
        elif what in (2, 3, 4):
            body = m[what]
            if what != 4 and (len(body) - len(body.rstrip("\\"))) % 2 or what == 2 and last == "Q":
                return verb  # it can end in two places
            if want and what != 2:
                name += body
            elif name:
                break
            elif want:
                return verb
            last = ""
        elif what == 5 and not want:
            pos = s.find(t, pos) + len(t)
            if pos < len(t):
                return verb
            last = ""
        elif t in "'\"`":
            return verb  # it does not end
        elif t == "[" and want:
            end = s.find("]", pos)
            if end < 0:
                return verb
            name, pos = name + s[pos:end], end + 1
        elif t == "." and want:
            name += t
            last = t
        elif name and name[-1] != "." or t == "/" and s.startswith("*", pos):
            break  # the name is over, or a comment that does not end
        elif t == "(":
            if want:
                level, want, fresh = 0, False, True
            elif not fresh:
                level += 1
            last = ""
        elif t == "[":
            level += 1
            last = ""
        elif t in ")]":
            level -= bool(verb)
            if level < 0:
                return verb
            last = ""
        elif t == ";":
            if verb:
                return verb
        elif t == "#" and s[pos:pos + 1] not in (">", "-"):
            return verb
        elif not what:
            last = t
        else:
            w, fresh = t.upper(), False
            if not verb:
                verb = re.match("[A-Z]*", w)[0]
                if verb not in _SQL_BEFORE:
                    return verb[:80]
                want, last = verb == "UPDATE", w
                if verb == "SELECT":
                    columns = pos, _SQL_COLUMNS.match(s, pos).end()
                    pos = columns[1]
            elif want:
                if name or w not in _SQL_BETWEEN.get(verb, ()):
                    name += t
            else:
                want = level == 0 and w == _SQL_BEFORE[verb] and last not in (".", "DISTINCT")
                last = w
    if re.fullmatch("[0-9]*", name) or pos > 2000 and len(_SQL_COUNT.findall(s, *columns)) > left:
        return verb
    return f"{verb} {name}"[:80]


def _redis_op(c):
    """"GET": the command name, never its keys or values."""
    m = re.match(r"[A-Za-z][\w.-]*", c)
    return m[0].upper()[:80] if m else None


def _by_text(rule):
    """The series of a statement or command. The rule runs once per text; its hash is kept, not the text: at most 1,000."""
    known = {}

    def find(q):
        if not isinstance(q, (str, bytes)):  # psycopg's sql objects: no label
            return _series("db")
        h = hash(q)
        s = known.get(h)
        if s is None:
            try:
                op = rule(q if isinstance(q, str) else q.decode(errors="replace"))
            except Exception as e:
                op = None
                _warn(f"operation: {e!r}")
            if len(known) >= 1000:
                known.clear()
            s = known[h] = _series("db", op)
        return s
    return find


_sql, _redis = _by_text(_sql_op), _by_text(_redis_op)


def _finder(kind, op):
    return op if callable(op) else lambda _: _series(kind, op)


def _wrap(kind, fn, op=None, at=1, calls=1):
    """fn, its calls timed until they end. op: their operation, or a function that gives the series for argument `at` (0: self, 1: the
    statement). calls=0: the time is added without counting another call (a body read after its request)."""
    find = _finder(kind, op)

    @functools.wraps(fn)
    async def prioby(*args, **kwargs):
        call = _begin(find, args[at] if len(args) > at else kwargs.get("query", kwargs.get("command")))
        if call is None:
            return await fn(*args, **kwargs)
        try:
            return await fn(*args, **kwargs)
        except GeneratorExit:  # thrown away while it waited: the functions that run now are others
            call = call[0], (_NO_STACK, 1), *call[2:]
            raise
        finally:
            _end(call, calls)
    return prioby


def _until_done(call, fn, *args, **kwargs):
    """fn returns a future or a gRPC call at once: the record ends when that is done."""
    try:
        f = fn(*args, **kwargs)
    except BaseException:
        _end(call)
        raise
    finally:
        _inside.set(None)  # the callbacks fn registered keep the mark: their inner calls are part of this one
    try:
        f.add_done_callback(lambda _: _end(call))
    except Exception as e:
        _warn(f"a call was not recorded: {e!r}")
    return f


def _wrap_future(kind, fn, op=None):
    """_wrap for a method that returns a future (motor) or a call object (grpc.aio). Stays a plain function, so a future kept
    without an await still runs."""
    find = _finder(kind, op)

    @functools.wraps(fn)
    def prioby(*args, **kwargs):
        call = _begin(find, args[0], True)
        return fn(*args, **kwargs) if call is None else _until_done(call, fn, *args, **kwargs)
    return prioby


def _methods(cls, names, op=None, at=1, calls=1):
    for m in names:
        if hasattr(cls, m):
            setattr(cls, m, _wrap("db", getattr(cls, m), op, at, calls))
        else:  # a version we do not know
            _say(f"{cls.__module__}.{cls.__name__} has no {m}: not timed")


_FULL = "pool wait"  # the operation of a wait for a free connection, all of the pool's in use: a word that no SQL statement gives


def _only(cls, m, when, op=None):
    """The calls of method m timed only when when(self, ...) is true"""
    plain = getattr(cls, m)
    timed = _wrap("db", plain, op)

    @functools.wraps(plain)
    def prioby(self, *args, **kwargs):
        try:
            fn = timed if when(self, *args) else plain
        except Exception:  # a version we do not know
            fn = plain
        return fn(self, *args, **kwargs)
    setattr(cls, m, prioby)


def _hook_asyncpg():
    import asyncpg
    from asyncpg import connection, cursor, pool, prepared_stmt
    asyncpg.connect = connection.connect = _wrap("db", connection.connect)  # the second name is the one a pool calls
    con, stmt = connection.Connection, prepared_stmt.PreparedStatement
    many = ["fetchmany"] if hasattr(con, "fetchmany") else []  # asyncpg 0.30
    _methods(con, ["fetch", "fetchrow", "fetchval", "execute", "executemany", *many], _sql)
    _methods(con, ["prepare"], _sql, calls=0)
    _methods(con, ["copy_from_query", "copy_from_table", "copy_records_to_table", "copy_to_table"], "COPY")
    _methods(con, ["close"])
    _only(pool.Pool, "_acquire", lambda self, *_: self._queue.empty(), _FULL)

    def prepared(self):  # SQLAlchemy prepares every statement
        return _sql(self._query)
    _methods(stmt, ["fetch", "fetchrow", "fetchval", "executemany", *many], prepared, at=0)
    _methods(cursor.BaseCursor, ["_bind_exec"], prepared, at=0)
    _methods(cursor.Cursor, ["_init"], prepared, at=0)
    ends = ["_close_portal"] if hasattr(cursor.BaseCursor, "_close_portal") else []  # asyncpg 0.29
    _methods(cursor.BaseCursor, ["_exec", *ends], prepared, at=0, calls=0)  # the next rows of the same query
    _methods(cursor.Cursor, ["forward"], prepared, at=0, calls=0)


def _hook_psycopg():
    from psycopg import AsyncConnection, AsyncCursor, AsyncServerCursor
    AsyncConnection.connect = classmethod(_wrap("db", AsyncConnection.connect.__func__))
    _methods(AsyncConnection, ["commit"], "COMMIT")
    _methods(AsyncConnection, ["rollback"], "ROLLBACK")
    for cls in (AsyncConnection, AsyncCursor, AsyncServerCursor):  # the connection's calls the cursor's: counted once
        _methods(cls, ["execute"], _sql)
    _methods(AsyncCursor, ["executemany"], _sql)
    # every other round trip: the ends of a transaction() block, rows of a server-side cursor, COPY. Not notifies(): that waits for news
    _only(AsyncConnection, "wait", lambda self, gen, *_: getattr(gen, "__name__", "") != "notifies")


def _hook_aiomysql():
    from aiomysql.connection import Connection
    from aiomysql.cursors import Cursor, SSCursor
    from aiomysql.pool import Pool
    _methods(Cursor, ["execute", "executemany"], _sql)  # every cursor class inherits them; executemany of a non-INSERT calls execute: counted once
    _methods(SSCursor, ["fetchone", "fetchmany", "fetchall"], calls=0)  # the rows come after execute
    _methods(Cursor, ["callproc"], "CALL")
    _methods(Connection, ["_connect", "ping"])
    for m in ("begin", "commit", "rollback"):
        _methods(Connection, [m], m.upper())
    _only(Pool, "_acquire", lambda self: not self._free and self.size >= self.maxsize, _FULL)


def _hook_sqlalchemy():
    """Its pool's wait. Not a coroutine: it runs in a greenlet, and the parent of that has the app's stack."""
    from sqlalchemy.util.queue import AsyncAdaptedQueue
    get, find = AsyncAdaptedQueue.get, _finder("db", _FULL)

    @functools.wraps(get)
    def prioby(self, block=True, timeout=None):
        call = _begin(find) if block and self.empty() else None
        try:
            return get(self, block, timeout)
        finally:
            if call:
                _end(call, 1, getattr(sys.modules["greenlet"].getcurrent().parent, "gr_frame", None))
    AsyncAdaptedQueue.get = prioby


_MONGO = ("bulk_write", "count_documents", "create_index", "create_indexes", "delete_many", "delete_one", "distinct", "drop",
          "drop_index", "drop_indexes", "estimated_document_count", "find_one", "find_one_and_delete", "find_one_and_replace",
          "find_one_and_update", "index_information", "insert_many", "insert_one", "rename", "replace_one", "update_many", "update_one")


def _mongo(m):
    return lambda collection: _series("db", f"{collection.name}.{m}"[:80])


def _hook_motor():
    """Each call runs pymongo in a thread pool and returns a Future, so the collector sees the wait in a pool thread."""
    from motor.motor_asyncio import AsyncIOMotorCollection
    from motor.core import AgnosticBaseCursor, AgnosticCommandCursor, AgnosticLatentCommandCursor
    for m in _MONGO:
        if m in AsyncIOMotorCollection.__dict__:
            setattr(AsyncIOMotorCollection, m, _wrap_future("db", AsyncIOMotorCollection.__dict__[m], _mongo(m)))

    def batch(cursor):
        return _mongo("aggregate" if isinstance(cursor, AgnosticCommandCursor) else "find")(cursor.collection)
    for cls, m in ((AgnosticBaseCursor, "to_list"), (AgnosticBaseCursor, "_get_more"), (AgnosticLatentCommandCursor, "_get_more")):  # `async for`: each batch
        setattr(cls, m, _wrap_future("db", getattr(cls, m), batch))


def _hook_pymongo():
    from pymongo.asynchronous.collection import AsyncCollection
    from pymongo.asynchronous.command_cursor import AsyncCommandCursor
    from pymongo.asynchronous.cursor import AsyncCursor
    for m in (*_MONGO, "aggregate"):
        _methods(AsyncCollection, [m], _mongo(m), at=0)
    for cls, m in ((AsyncCursor, "find"), (AsyncCommandCursor, "getMore")):  # each batch of rows, to_list or `async for`
        find = _mongo(m)
        _methods(cls, ["_send_message"], lambda cursor, find=find: find(cursor._collection), at=0)


def _hook_aiohttp():
    import aiohttp
    aiohttp.ClientSession._request = _wrap("http", aiohttp.ClientSession._request)  # until the headers
    aiohttp.ClientResponse.read = _wrap("http", aiohttp.ClientResponse.read, calls=0)  # the body (json()/text() call read()): same request


def _hook_httpx():
    import httpx
    httpx.AsyncClient.send = _wrap("http", httpx.AsyncClient.send)  # get/post/request call send; reads the body too


def _hook_redis():
    from redis.asyncio.client import Pipeline, Redis
    _methods(Redis, ["execute_command"], _redis)  # every command method calls it; connects too
    _methods(Pipeline, ["immediate_execute_command"], _redis)  # after WATCH
    _methods(Pipeline, ["execute"])  # a pipeline's own execute_command only queues
    from redis.asyncio.cluster import ClusterPipeline, RedisCluster  # last: redis 4.2 has none
    _methods(RedisCluster, ["execute_command"], _redis)
    _methods(ClusterPipeline, ["execute"])


def _hook_grpc():
    import grpc
    find = _finder("grpc", None)

    class Timer(grpc.UnaryUnaryClientInterceptor):
        def intercept_unary_unary(self, continuation, details, request):  # a blocking call is done when it returns; .future() is done later
            call = _begin(find, None, True)
            return continuation(details, request) if call is None else _until_done(call, continuation, details, request)

    timer = Timer()
    for name in ("insecure_channel", "secure_channel"):
        def channel(*args, _make=getattr(grpc, name), **kwargs):
            return grpc.intercept_channel(_make(*args, **kwargs), timer)
        setattr(grpc, name, channel)


def _hook_grpc_aio():
    """grpc.aio: interceptors run in another task, so the call itself is wrapped."""
    from grpc.aio._channel import UnaryUnaryMultiCallable
    UnaryUnaryMultiCallable.__call__ = _wrap_future("grpc", UnaryUnaryMultiCallable.__call__)


def _hook_tasks(loop):
    """Notes on each task who started it."""
    real = loop.create_task

    @functools.wraps(real)
    def create_task(self, coro, **kwargs):
        task = real(self, coro, **kwargs)  # an eager task runs here, with its starter below it on the stack: no note needed yet
        try:
            by = _started_by(sys._getframe(1))
            if by:
                task._prioby = by
        except Exception:
            pass  # a task factory of the app whose tasks take no attribute
        return task
    loop.create_task = create_task


def _hook_asking(name, *owners):
    """A function that has something run by an event loop in another thread, with a copy of this thread's context."""
    real = getattr(owners[0], name)

    @functools.wraps(real)
    def prioby(*args, **kwargs):
        before = _asked.get()
        try:
            _asked.set(_started_by(sys._getframe(1)))
        except Exception:
            pass  # called in a task of the app's own class that takes no weakref
        try:
            return real(*args, **kwargs)
        finally:
            _asked.set(before)
    for owner in owners:
        setattr(owner, name, prioby)


def _hook_otel():
    """opentelemetry-instrument starts the app with its own sitecustomize in front, and that one loads no other: ours goes before it."""
    launcher = sys.modules["opentelemetry.instrumentation.auto_instrumentation"]
    execl = launcher.execl

    def prioby(*args):
        os.environ["PYTHONPATH"] = _HERE + "autoload" + os.pathsep + os.environ["PYTHONPATH"]
        execl(*args)
    launcher.execl = prioby


def _hook_uvicorn():
    """Stopped by a signal, uvicorn (gunicorn's uvicorn workers too) finishes its work and raises the signal again: no atexit after that."""
    import signal
    again = signal.raise_signal

    def raise_signal(n):
        if n in (signal.SIGTERM, signal.SIGINT) and signal.getsignal(n) == signal.SIG_DFL:
            _at_exit()
        again(n)
    signal.raise_signal = raise_signal


_LIBRARIES = {"asyncpg": _hook_asyncpg, "psycopg": _hook_psycopg, "aiomysql": _hook_aiomysql, "motor.motor_asyncio": _hook_motor,
              "pymongo": _hook_pymongo, "aiohttp": _hook_aiohttp, "httpx": _hook_httpx, "redis.asyncio": _hook_redis,
              "grpc": _hook_grpc, "grpc.aio": _hook_grpc_aio}
_OTHERS = {"asyncio.base_events": lambda: _hook_tasks(sys.modules["asyncio.base_events"].BaseEventLoop),
           "uvloop": lambda: _hook_tasks(sys.modules["uvloop"].Loop),  # not one of asyncio's
           "asyncio": lambda: _hook_asking("run_coroutine_threadsafe", sys.modules["asyncio"], sys.modules["asyncio.tasks"]),  # anyio's from_thread.run calls it
           "asgiref.sync": lambda: _hook_asking("__call__", sys.modules["asgiref.sync"].AsyncToSync),
           "sqlalchemy.util.queue": _hook_sqlalchemy,
           "psycopg_pool.pool_async": lambda: _methods(sys.modules["psycopg_pool.pool_async"].WaitingClient, ["wait"], _FULL),
           "opentelemetry.instrumentation.auto_instrumentation": _hook_otel,
           "uvicorn.server": _hook_uvicorn,
           "celery.signals": lambda: sys.modules["celery.signals"].worker_process_shutdown.connect(lambda **_: _at_exit(), weak=False),  # then its parent kills it
           "asyncmy": lambda: _say("the calls of asyncmy are not timed: its classes are compiled"),
           "concurrent.interpreters": lambda: _say("calls made in sub-interpreters are not timed")}
_waiting = {}  # module name -> its hook, until the app imports it


def _hook(name):
    hook = _waiting.pop(name, None)
    try:
        if hook:
            hook()
    except ModuleNotFoundError:
        pass  # a version from before the async API
    except Exception as e:  # a version we do not know: the app runs on without its times
        _say(f"{name} not hooked, its calls are not timed: {e!r}")


class _Finder:
    """In sys.meta_path: runs a library's hook right after the app imported it. A library the app does not use is never loaded."""
    @staticmethod
    def find_spec(name, path=None, target=None):
        hook = _waiting.pop(name, None)  # not there while the other finders look: a tracer's finder asks all of them again
        if hook is None:
            return None
        try:
            spec = next((s for f in sys.meta_path if hasattr(f, "find_spec") and (s := f.find_spec(name, path, target))), None)
        finally:
            _waiting[name] = hook
        if spec and spec.loader:
            spec.loader = _Loader(spec)
        return spec


class _Loader:
    """A library's own loader, and after it the hook. The module sees only its own."""
    def __init__(self, spec):
        self.spec, self.own = spec, spec.loader

    def __getattr__(self, name):
        return getattr(self.own, name)

    def exec_module(self, module):
        self.spec.loader = module.__loader__ = self.own
        self.own.exec_module(module)
        _hook(self.spec.name)


def _when_imported(hooks):
    _waiting.update(hooks)
    for name in hooks:
        if name in sys.modules:
            _hook(name)


def _hook_count(names):
    """PRIOBY_COUNT=fn1,fn2: calls and time of the functions with these names (qualified, Repo.save, or plain, save),
    wherever they are defined, __main__ included. sys.monitoring (3.12+) reports the start of every function once and
    is switched off for each one not named, so after that only the named functions cost anything."""
    mon = sys.monitoring
    tool = 3 if mon.get_tool(3) is None else 4  # 2 is the profiler's (cProfile)
    mon.use_tool_id(tool, "prioby")
    ev, codes, starts = mon.events, {}, {}

    def started(code, _):
        s = codes.get(code)
        if s is None:
            if code.co_qualname not in names and code.co_name not in names:
                return mon.DISABLE
            s = codes[code] = _all["call", code] = _Series(((code.co_qualname, code.co_filename, code.co_firstlineno),))
            mon.set_local_events(tool, code, ev.PY_RETURN)
        try:
            if len(starts) >= 10000:  # shortcut: a coroutine dropped before its end stays here; past 10,000 the oldest goes
                del starts[next(iter(starts))]
            starts[id(sys._getframe(1))] = s, None, None, time.perf_counter_ns()
        except Exception as e:  # it would end up in the app's function
            _warn(f"a call was not counted: {e!r}")

    def ended(code, _, _value):
        if code in codes:
            call = starts.pop(id(sys._getframe(1)), None)
            if call:
                _end(call)

    mon.register_callback(tool, ev.PY_START, started)
    mon.register_callback(tool, ev.PY_RETURN, ended)
    mon.register_callback(tool, ev.PY_UNWIND, ended)  # a call that raises; global only, cheap when not counted
    mon.set_events(tool, ev.PY_START | ev.PY_UNWIND)


# --- tracemalloc frames carry file and line only: map them to the function (code object) that owns the line ---
_owners = {}  # filename -> {line: qualname}


def _owner(filename, line):
    m = _owners.get(filename)
    if m is None:
        m = _owners[filename] = {}
        try:
            with open(filename, "rb") as fh:
                todo = [compile(fh.read(), filename, "exec")]
        except (OSError, SyntaxError, ValueError):
            todo = []
        while todo:  # outer code first, so inner functions overwrite the lines they own
            co = todo.pop(0)
            for _, _, ln in co.co_lines():
                if ln is not None:
                    m[ln] = co.co_qualname
            todo.extend(c for c in co.co_consts if hasattr(c, "co_lines"))
    return m.get(line, "<module>")


def _memory_cells(snap):
    if not snap:
        return []
    snap = snap.filter_traces([tracemalloc.Filter(False, tracemalloc.__file__), tracemalloc.Filter(False, _HERE + "*")])
    cells = []
    for st in snap.statistics("traceback"):
        frames = tuple((_owner(f.filename, f.lineno), f.filename, f.lineno) for f in reversed(st.traceback))  # oldest-first -> leaf first
        cells.append((frames, [st.size]))
    return cells


def _memory_window():
    """tracemalloc on for TRACE_S: the cells of prioby_memory"""
    global _own_tracing
    try:
        # the app's own tracemalloc is left as it is. shortcut: an app that starts tracemalloc inside this 0.2 s
        # window has it stopped with ours; a per-app opt-out would fix it if anyone hits it
        _own_tracing = not tracemalloc.is_tracing()
        if _own_tracing:
            tracemalloc.start(FRAMES)
        time.sleep(TRACE_S)
        snap = tracemalloc.is_tracing() and tracemalloc.take_snapshot()
    finally:
        _stop_own_tracing()  # before the upload, which waits up to 10 s for a slow or unreachable server
    return _memory_cells(snap)


def _stop_own_tracing():
    global _own_tracing
    if _own_tracing:
        tracemalloc.stop()  # also frees its traces
        _own_tracing = False


def _identify(cgroup, mounts, pod, namespace):
    """The labels that join this process with the collector's data of its container, or of its systemd service (docs/sdk/spec.md, section 5)."""
    ids = re.findall(r"[0-9a-f]{64}", cgroup)
    m = re.search(r"/pods/[^/\s]+/containers/([^/\s]+)/", mounts)  # cgroup v2 hides the id, and nothing else in a pod has it
    if m and not ids:
        return {k: v for k, v in (("container", m[1]), ("pod", pod), ("namespace", namespace)) if v}
    ids = (ids or re.findall(r"containers/([0-9a-f]{64})/", mounts)[:1]  # Docker, Podman: the /etc/hostname mount
           or re.findall(r"/(?!user@)([^/\s]+\.service)(?=[/\s])", cgroup) or re.findall(r"user-\d+\.slice", cgroup)[:1])
    return {"container_id": ids[-1]} if ids else {}


@functools.cache
def _identity():
    pod = os.environ.get("POD_NAME") or os.environ.get("HOSTNAME") or _read("/proc/sys/kernel/hostname")
    return _identify(_read("/proc/self/cgroup"), _read("/proc/self/mountinfo"), pod, _read("/var/run/secrets/kubernetes.io/serviceaccount/namespace"))


def _profile(labels, **prof):
    labels = {k: v for k, v in labels.items() if v}
    return {"labels": {"labels": [{"name": k, "value": labels[k]} for k in sorted(labels)]},
            "samples": [{"rawProfile": base64.b64encode(gzip.compress(pprof(**prof))).decode()}]}


def _shares(total, known, weights):
    """total in whole numbers that add up to it: what is known, and the rest by weight; to the last when nothing has a weight"""
    out, run, given, whole = [], 0, 0, sum(weights)
    total -= sum(known)
    for w in weights:
        run += w
        upto = int(total * run / whole + 0.5) if whole else 0
        out.append(upto - given)
        given = upto
    out[-1] += total - given
    return [k + x for k, x in zip(known, out)]


def _flush(server, timeout=10, mem=None, hello=False):
    global _since
    with _lock:
        start, _since = _since, time.time()
        now, data = _since, []
        for key, s in list(_all.items()):
            if s.calls or s.ns:
                s.stacks[s.alone] = s.stacks.pop(s.alone, [0, 0, 0, 0])  # the last: for calls that no stack stands for
                data.append((key, s.ns, s.calls, s.stacks))
                s.clear()
    groups = {}  # one profile per kind and operation, one for all counted functions
    for (kind, op), ns, calls, stacks in data:  # the totals are exact: the calls without a stack are shared out over the stacks taken
        of = list(zip(*stacks.values()))
        cells = zip(stacks, zip(_shares(ns, of[0], of[2]), _shares(calls, of[1], of[3])))
        groups.setdefault((kind, "" if kind == "call" else op), []).extend(c for c in cells if any(c[1]))
    me = {"comm": _read("/proc/self/comm") or "python", "pid": str(os.getpid()), "sdk_version": __version__, **_identity(),
          "version": os.environ.get("PRIOBY_VERSION"), "service": os.environ.get("PRIOBY_SERVICE")}
    out = []
    for (kind, op), cells in groups.items():
        if kind == "call":
            name, value = {"__name__": "prioby_calls"}, "call_time"
        else:
            name, value = {"__name__": "prioby_async", "kind": kind, "operation": op}, "async_wait"
        out.append(_profile({**me, **name}, types=[(value, "nanoseconds"), ("calls", "count")], period=("calls", "count"), cells=cells, start=start, dur=now - start))
    if mem:  # duration 0: Parca stores it as a snapshot (gauge), not a delta. Not inuse_space: only the window's objects
        out.append(_profile({**me, "__name__": "prioby_memory"}, types=[("window_inuse_space", "bytes")], period=("space", "bytes"), cells=mem, start=now, dur=0))
    if out or hello:
        _send(server, out, timeout)  # an error drops the batch (caller logs it); never blocks the app
        _shared[0] = 0


_open = None  # urllib's opener


def _send(server, series, timeout):
    global _open
    if _open is None:
        with _forks:  # not at start: it loads ssl, which gevent must patch first, and takes 12 ms and 6 MB
            import urllib.request
            "x".encode("idna")  # the look-up of a host name imports this codec

            class Redirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, req, fp, code, msg, headers, url):
                    """Only from http to https on the same host. By itself urllib sends the login on to any host, and a GET without the data."""
                    a, b = (urllib.request.urlsplit(u) for u in (req.full_url, url))
                    if (a.scheme, a.hostname, a.path) == ("http", b.hostname, b.path) and b.scheme == "https":
                        return urllib.request.Request(url, req.data, req.headers)
                    raise ValueError(f"it redirects to {b.scheme}://{b.netloc.rpartition('@')[2]}{b.path}")
            # proxies of the environment only, as on Linux: asking macOS for its own kills a forked child
            _open = urllib.request.build_opener(Redirect, urllib.request.ProxyHandler(urllib.request.getproxies_environment())).open
    url, headers = server
    with _open(sys.modules["urllib.request"].Request(url + "/api/profiles/writeraw", json.dumps({"series": series}).encode(), headers), timeout=timeout) as r:
        if r.read(4096).lstrip()[:1] != b"{":
            raise ValueError("it answered 200, but not as Parca does")


def _why(url, e):
    """An upload's error with the address, and what to check."""
    reason = getattr(e, "reason", None)
    e = reason if isinstance(reason, Exception) else e
    parca, token = "PRIOBY_SERVER must be the address of Parca itself, not of a login or the Prioby page", "is PRIOBY_TOKEN right?"
    kinds = {"ValueError": parca, 404: parca, 405: parca, 401: token, 403: token, "gaierror": "set PRIOBY_SERVER to an address that this process can reach",
             "SSLCertVerificationError": "a private CA goes into SSL_CERT_FILE", "SSLError": "does this port speak https?"}
    kind = kinds.get(getattr(e, "code", type(e).__name__))
    if isinstance(e, ConnectionRefusedError) and _identity() and re.search(r"//(localhost|127\.|\[::1)", url):
        kind = "in a container this is the container itself, not its host"
    return f"writeraw: {url}: {str(e) or repr(e)}" + (f" ({kind})" if kind else "")


def _say(m):
    try:
        if sys.stderr:
            print(f"prioby: {m}", file=sys.stderr)
    except Exception:
        pass  # a closed stderr must not reach the app


def _warn(m):
    if time.time() - _shared[1] > 60:
        _shared[1] = time.time()
        _say(m)


def _read(p):
    try:
        with open(p, errors="replace") as fh:
            return fh.read().strip()
    except OSError:
        return ""


def _loop(server, every, stop, stopped, hello):
    last = False
    while not last:
        until = time.monotonic() + (max(0.0, every - TRACE_S) if _memory else every)
        while not (last := stop.acquire(timeout=max(0.0, min(1.0, until - time.monotonic())))) and not _shared[0] and time.monotonic() < until:
            pass  # once a second a look at _shared: a forked process may have found the server silent
        t = time.monotonic()
        try:  # to a silent server also without data, to see when it is back: until then the forked ones do not send their last calls
            _flush(server, EXIT_TIMEOUT_S if last else 10, _memory_window() if _memory and not last else None, (hello or _shared[0]) and not last)
        except Exception as e:  # drop the batch; never stop the app
            _shared[0] = time.monotonic() - t >= EXIT_TIMEOUT_S  # not when it is refused at once: that costs no process anything
            _warn(_why(server[0], e))
        hello = False
    stopped.release()
    stop.acquire()  # stays, as a daemon: a thread that ends after gevent patched threading prints an error


def _thread(server, every, hello=False):
    """Uploads every `every` seconds. hello: the first time also without data, so that a wrong address is said in an idle app too."""
    global _leave
    stop, stopped = threading.Lock(), threading.Lock()  # locked until each thing happens
    stop.acquire()
    stopped.acquire()
    threading.Thread(target=_loop, args=(server, every, stop, stopped, hello), name="prioby-flush", daemon=True).start()

    def leave():
        """The last upload, by the same thread: Python 3.12 starts none at exit, and a slow name look-up has no time limit of its own."""
        global _leave
        _leave = lambda: None  # os._exit after atexit
        if _shared[0]:
            return
        stop.release()
        if not stopped.acquire(timeout=EXIT_TIMEOUT_S):
            _shared[0] = 1  # for the next job of a queue that forks a process for each
            _warn(f"writeraw: {server[0]}: no answer in {EXIT_TIMEOUT_S} s at exit, the last calls are not sent")
    _leave = leave


def _at_exit():
    try:
        _leave()
    except Exception as e:
        _warn(f"at exit: {e!r}")


_os_exit = os._exit


def _exit(code):
    _at_exit()
    _os_exit(code)


def _after_fork(server, every):
    """A forked child (gunicorn, Celery prefork, multiprocessing fork) has no flush thread: start its own."""
    global _lock, _since, _random
    try:
        _forks.release()
        _lock, _since, _random = threading.RLock(), time.time(), random.Random().random
        for s in list(_all.values()):
            s.clear()  # the parent sends what it collected
        _stop_own_tracing()  # forked inside the parent's tracing window: do not keep tracing in the child
        _thread(server, every)
        os._exit = _exit  # how multiprocessing, Celery and RQ end a child: without atexit
    except Exception as e:
        _warn(f"after fork: {e!r}")


def _server():
    """PRIOBY_SERVER without its login, and the headers of an upload"""
    url = (os.environ.get("PRIOBY_SERVER") or "").strip().rstrip("/") or "http://parca:7070"
    if "://" not in url:  # "parca:7070/" as the collector takes it
        url = "http://" + url
    headers = {"content-type": "application/json"}
    login = re.fullmatch(r"(.*?://)(.*)@(.*)", url)
    if login:
        from urllib.parse import unquote
        url = login[1] + login[3]
        headers["authorization"] = "Basic " + base64.b64encode(unquote(login[2]).encode()).decode()
    token = os.environ.get("PRIOBY_TOKEN", "").strip()
    if re.search(r"[^ -~]", token):
        _say("PRIOBY_TOKEN has a character that a header cannot carry (a line break?): not sent")
    elif token:
        headers["authorization"] = "Bearer " + token
    return url, headers


def start():
    global _memory, _shared, tracemalloc
    first = "PRIOBY_CHILD" not in os.environ  # autoload/sitecustomize.py sets it: one line per start command, not one per process
    try:
        if sys.version_info < (3, 11):
            return first and _say(f"off: it needs Python 3.11 or newer, this is {sys.version.split()[0]}")
        try:
            threading.Thread(daemon=True)
        except RuntimeError:  # an isolated sub-interpreter: nothing there could upload. The main one says so, in _OTHERS
            return
        import mmap
        _shared = memoryview(mmap.mmap(-1, 16)).cast("d")
        server = _server()
        text = os.environ.get("PRIOBY_FLUSH") or "10"
        try:
            every = float(text.strip().removesuffix("s"))  # "10" or "10s"
        except ValueError:
            every = 0.0
        if not 0 < every <= 86400:  # unreadable, 0, negative or nan (0 would spin a CPU)
            _say(f"PRIOBY_FLUSH={text} is not seconds between 0 and 86400: using 10")
            every = 10.0
        _memory = os.environ.get("PRIOBY_MEMORY") == "1"
        if _memory:
            import tracemalloc
        hooks = [n for n in dict.fromkeys(n.partition(".")[0] for n in _LIBRARIES) if importlib.util.find_spec(n)]
        sys.meta_path.insert(0, _Finder)
        _when_imported({**_LIBRARIES, **_OTHERS})
        names = {n.strip() for n in os.environ.get("PRIOBY_COUNT", "").split(",") if n.strip()}
        if names and not hasattr(sys, "monitoring"):
            _say("PRIOBY_COUNT needs Python 3.12 or newer")
        elif names:
            try:
                _hook_count(names)
                hooks.append("count " + " ".join(sorted(names)))
            except Exception as e:
                _say(f"count not started: {e!r}")
        if first:
            _say(f"sdk {__version__} on, sending to {server[0]}; hooks: {', '.join(hooks) or 'none'}; memory: {'on' if _memory else 'off'}")
        _thread(server, every, first)
        os.register_at_fork(before=_forks.acquire, after_in_parent=_forks.release, after_in_child=lambda: _after_fork(server, every))
        atexit.register(_at_exit)  # a forked child inherits it and sends its own last batch
    except Exception as e:
        _say(f"not started: {e!r}")


# --- minimal pprof (profile.proto) encoder: the fields the collector writes ---
def _varint(n, o):
    while n > 127:
        o.append((n & 127) | 128)
        n >>= 7
    o.append(n)


def _u(no, n, o):
    if n:
        _varint(no << 3, o)
        _varint(n, o)


def _bytes(no, b, o):
    _varint(no << 3 | 2, o)
    _varint(len(b), o)
    o.extend(b)


def _packed(no, ns, o):
    t = bytearray()
    for n in ns:
        _varint(n, t)
    _bytes(no, t, o)


def pprof(types, period, cells, start, dur):
    strings, sidx = [""], {"": 0}

    def s(x):
        if x not in sidx:
            sidx[x] = len(strings)
            strings.append(x)
        return sidx[x]

    def vt(t, unit):
        o = bytearray()
        _u(1, s(t), o)
        _u(2, s(unit), o)
        return o

    out, funcs, locs = bytearray(), {}, {}
    for t, unit in types:
        _bytes(1, vt(t, unit), out)
    for frames, values in cells:
        ids = []
        for fn, file, line in frames:
            if (fn, file, line) not in locs:
                fid = funcs.setdefault((fn, file), len(funcs) + 1)
                locs[(fn, file, line)] = (len(locs) + 1, fid, line)
            ids.append(locs[(fn, file, line)][0])
        smp = bytearray()
        _packed(1, ids, smp)
        _packed(2, values, smp)
        _bytes(2, smp, out)
    for lid, fid, line in locs.values():
        ln, lo = bytearray(), bytearray()
        _u(1, fid, ln)
        _u(2, line, ln)
        _u(1, lid, lo)
        _bytes(4, ln, lo)
        _bytes(4, lo, out)
    for (fn, file), fid in funcs.items():
        fo = bytearray()
        _u(1, fid, fo)
        _u(2, s(fn), fo)
        _u(3, s(fn), fo)
        _u(4, s(file), fo)
        _bytes(5, fo, out)
    pt = vt(*period)
    for x in strings:
        _bytes(6, x.encode(errors="replace"), out)
    _u(9, int(start * 1e9), out)
    _u(10, int(dur * 1e9), out)
    _bytes(11, pt, out)
    _u(12, 1, out)
    return bytes(out)


def _launching():
    """python -m prioby, prioby-run: that process only starts the app (__main__.py)"""
    argv = getattr(sys, "argv", None) or [""]
    return re.search(r"(^|[/\\m])prioby(-run)?$", "".join(sys.orig_argv[-len(argv):][:1]))


_enabled = os.environ.get("PRIOBY_SDK_ENABLED", "").strip()
if _enabled == "1":
    if not _launching():
        start()
elif _enabled.lower() not in ("", "0", "false", "no", "off"):
    _say(f"PRIOBY_SDK_ENABLED={_enabled}: the SDK is off, only 1 switches it on")
