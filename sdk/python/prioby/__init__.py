"""Prioby SDK for Python (docs/sdk/spec.md).

Load with `python -m prioby app.py` (or `python -m prioby -m uvicorn ...`), or `import prioby` in sitecustomize.
Does nothing unless PRIOBY_SDK_ENABLED=1. Never stops the app: every failure of the SDK is caught and logged.
Reports to Parca's WriteRaw, like the collector:
- prioby_async: for each asyncpg, psycopg (async), aiomysql query, motor (MongoDB) operation, redis.asyncio command or
  aiohttp, httpx (async) request, the stack of the coroutine that STARTED it and the time until it completed; for each
  unary gRPC call (grpcio, grpc.aio), the stack of the caller and the time until the reply (the gRPC library sends from
  its own thread, so the collector cannot name the caller). DB calls carry a bounded `operation` label: "SELECT orders" (the statement's first word and table), "GET".
- prioby_memory (only with PRIOBY_MEMORY=1: it cost up to 28% of requests in the lab), sample type window_inuse_space:
  bytes by allocation stack, from tracemalloc (standard library), traced for TRACE_S of every flush interval:
  tracemalloc records every allocation (10-17x slower allocation-heavy code, NOTES "P14"), so it runs duty-cycled.
  Value: bytes of objects allocated in that window and still alive at its end, not the process's memory in use.
- prioby_calls (PRIOBY_COUNT=fn1,fn2, Python 3.12+): calls and time of the functions with these names.
At exit, one last upload of what was collected since the previous one (EXIT_TIMEOUT_S at most).
shortcut: hooks asyncpg, psycopg async, aiomysql, motor, redis.asyncio (not cluster), aiohttp, httpx async, grpcio unary
calls on channels made after start and grpc.aio unary calls (not streams); not asyncmy (compiled classes cannot be
changed); sync clients: the collector names those.
"""
import atexit
import base64
import contextvars
import gzip
import itertools
import json
import os
import re
import sys
import threading
import time
import tracemalloc
import urllib.request

__all__ = ["pprof"]
__version__ = "1.2.1"

_inside = contextvars.ContextVar("prioby_inside", default=False)  # set while a recorded call runs: inner calls skipped
_lock = threading.Lock()
_agg = {}  # (kind, operation, frames) -> [ns, calls]
_ops = set()  # operation labels used so far: the first OPS_MAX get their own, later ones are "other" (cardinality)
OPS_MAX = 50
_since = time.time()
_warned = 0.0
_HERE = os.path.dirname(os.path.abspath(__file__))
_own_tracing = False  # tracemalloc is on because of the SDK (not the app)
TRACE_S = 0.2  # tracemalloc on for this long per flush interval
EXIT_TIMEOUT_S = 2  # the last upload at exit: a finished program waits at most this long per network step
_memory = False  # PRIOBY_MEMORY=1
FRAMES = 16  # stack depth per allocation; the function is usually within the first few


def _stack(f):
    out = []
    while f is not None and len(out) < 64:
        co = f.f_code
        if not co.co_filename.startswith(_HERE):
            out.append((co.co_qualname, co.co_filename, f.f_lineno))
        f = f.f_back
    return tuple(out)  # leaf first, like pprof


def _add(kind, frames, t0, op=None, calls=1):
    ns = time.perf_counter_ns() - t0
    with _lock:
        e = _agg.setdefault((kind, op, frames), [0, 0])
        e[0] += ns
        e[1] += calls


_SQL_VERB = re.compile(r"(?:[\s(;]|--[^\n]*(?:\n|\Z)|/\*(?:[^*]|\*(?!/))*\*/)*([A-Za-z]+)")  # each part ends in one way only: no backtracking
_SQL_TABLE = {"SELECT": r"(?<!\.)\bFROM\s+(?:ONLY\s+)?", "DELETE": r"(?<!\.)\bFROM\s+(?:ONLY\s+)?", "INSERT": r"\bINTO\s+", "REPLACE": r"\bINTO\s+", "UPDATE": r"^\s*(?:ONLY\s+)?"}
# a comment or quoted text with its end, if it has one
_SQL_PART = re.compile(r"--[^\n]*(\n|\Z)|/\*(?s:.)*?(\*/|\Z)|'[^']*('|\Z)|\"[^\"]*(\"|\Z)|`[^`]*(`|\Z)|\$\w*\$|\bq'|#(?![>-])", re.I)
_SQL_BRACKET = re.compile(r"\((\s*(?:SELECT|WITH)\b)?|\)", re.I)
_SQL_OPEN = re.compile(r"'|\bDISTINCT\s*\Z", re.I)


def _elsewhere(s):
    """Is the FROM after this text not the statement's? It is in a comment or a quoted value ('mail from bob'), in IS DISTINCT FROM, or in the
    brackets of a function (extract(epoch FROM x)). After a backslash, $$, q' or MySQL's # comment it cannot be told: then no table either."""
    if "\\" in s:
        return True
    s = _SQL_PART.sub(lambda m: " " if m.lastindex and m.group(m.lastindex) else "'", s)
    opened = []  # the brackets open at the end: does a query start in it?
    for m in _SQL_BRACKET.finditer(s):
        if m.group() != ")":
            opened.append(m.group(1))
        elif opened:
            opened.pop()
    return bool(_SQL_OPEN.search(s) or opened and not opened[-1])


def _sql_op(args):
    """"SELECT orders": the first word of the statement (args[1], after self) and the table after FROM, INTO or UPDATE.
    No values: no data leaves."""
    q = args[1] if len(args) > 1 else None
    if isinstance(q, bytes):
        q = q.decode(errors="replace")
    m = _SQL_VERB.match(q) if isinstance(q, str) else None  # psycopg sql.SQL objects: no label
    if not m:
        return None
    verb = m.group(1).upper()
    rest = q[m.end():]
    for t in itertools.islice(re.finditer(_SQL_TABLE[verb] + r"([\w$.\"`\[\]]+)", rest, re.I), 9) if verb in _SQL_TABLE else ():
        if not _elsewhere(rest[:t.start()]):
            return (verb + " " + re.sub(r"[\"`\[\]]", "", t.group(1)))[:80]
    return verb[:80]


def _redis_op(args):
    """"GET": the command name (args[1], after self), never its keys or values."""
    c = args[1] if len(args) > 1 else None
    if isinstance(c, bytes):
        c = c.decode(errors="replace")
    m = re.match(r"[A-Za-z][\w.-]*", c) if isinstance(c, str) else None
    return m.group(0).upper()[:80] if m else None


def _operation(op, args):
    try:
        o = op(args)
    except Exception as e:
        _warn(f"operation: {e!r}")
        return None
    if not o or o in _ops:
        return o or None
    if len(_ops) < OPS_MAX:
        _ops.add(o)
        return o
    return "other"


def _wrap(kind, fn, op=None, calls=1):
    """calls=0: the time is added to the caller's stack without counting another call (a body read after its request)"""
    async def prioby(*args, **kwargs):
        try:
            frames = None if _inside.get() else _stack(sys._getframe(1))  # frame 1: the coroutine that awaited this call
        except Exception as e:
            frames = None
            _warn(f"stack: {e}")
        if frames is None:
            return await fn(*args, **kwargs)
        o = op and _operation(op, args)
        t0 = time.perf_counter_ns()
        token = _inside.set(True)
        try:
            return await fn(*args, **kwargs)
        finally:
            _inside.reset(token)
            _add(kind, frames, t0, o, calls)
    prioby.__wrapped__ = fn
    return prioby


def _wrap_future(kind, fn, op=None):
    """A call that returns a future at once (motor) or a call object (grpc.aio): the caller's stack now, the time until
    it is done. Stays a plain function, so a future kept without an await still runs."""
    def prioby(*args, **kwargs):
        try:
            frames = None if _inside.get() else _stack(sys._getframe(1))
        except Exception as e:
            frames = None
            _warn(f"stack: {e}")
        if frames is None:
            return fn(*args, **kwargs)
        o = op and _operation(op, args)
        t0 = time.perf_counter_ns()
        token = _inside.set(True)  # also for the callbacks it registers: their inner calls are this one's
        try:
            f = fn(*args, **kwargs)
        finally:
            _inside.reset(token)
        try:
            f.add_done_callback(lambda _: _add(kind, frames, t0, o))
        except Exception as e:
            _warn(f"{kind}: {e!r}")
        return f
    prioby.__wrapped__ = fn
    return prioby


def _hook_asyncpg():
    from asyncpg.connection import Connection
    import asyncpg
    for m in ("fetch", "fetchrow", "fetchval", "execute", "executemany"):
        setattr(Connection, m, _wrap("db", getattr(Connection, m), _sql_op))
    Connection.close = _wrap("db", Connection.close)
    asyncpg.connect = _wrap("db", asyncpg.connect)  # connection setup is part of the DB wait


def _hook_psycopg():
    from psycopg import AsyncConnection, AsyncCursor
    AsyncConnection.connect = classmethod(_wrap("db", AsyncConnection.connect.__func__))  # setup is part of the wait
    AsyncConnection.execute = _wrap("db", AsyncConnection.execute, _sql_op)  # calls AsyncCursor.execute: counted once
    for m in ("execute", "executemany"):
        setattr(AsyncCursor, m, _wrap("db", getattr(AsyncCursor, m), _sql_op))


def _hook_aiomysql():
    from aiomysql.cursors import Cursor  # DictCursor, SSCursor and the others inherit these
    for m in ("execute", "executemany"):  # executemany of a non-INSERT calls execute: counted once
        setattr(Cursor, m, _wrap("db", getattr(Cursor, m), _sql_op))


_MOTOR = ("bulk_write", "count_documents", "create_index", "create_indexes", "delete_many", "delete_one", "distinct", "drop",
          "drop_index", "drop_indexes", "estimated_document_count", "find_one", "find_one_and_delete", "find_one_and_replace",
          "find_one_and_update", "index_information", "insert_many", "insert_one", "rename", "replace_one", "update_many", "update_one")


def _hook_motor():
    """Each call runs pymongo in a thread pool and returns a Future, so the collector sees the wait in a pool thread."""
    from motor.motor_asyncio import AsyncIOMotorCollection
    from motor.core import AgnosticBaseCursor
    for m in _MOTOR:
        if m in AsyncIOMotorCollection.__dict__:
            setattr(AsyncIOMotorCollection, m, _wrap_future("db", AsyncIOMotorCollection.__dict__[m], lambda a, m=m: f"{a[0].name}.{m}"))
    for m in ("to_list", "_get_more"):  # find() and aggregate() cursors: to_list, and each batch of `async for`
        setattr(AgnosticBaseCursor, m, _wrap_future("db", getattr(AgnosticBaseCursor, m)))


def _hook_aiohttp():
    import aiohttp
    aiohttp.ClientSession._request = _wrap("http", aiohttp.ClientSession._request)  # until the headers
    aiohttp.ClientResponse.read = _wrap("http", aiohttp.ClientResponse.read, calls=0)  # the body (json()/text() call read()): same request


def _hook_httpx():
    import httpx
    httpx.AsyncClient.send = _wrap("http", httpx.AsyncClient.send)  # get/post/request call send; reads the body too


def _hook_redis():
    from redis.asyncio.client import Redis, Pipeline
    Redis.execute_command = _wrap("db", Redis.execute_command, _redis_op)  # every command method calls it; connects too
    Pipeline.execute = _wrap("db", Pipeline.execute)  # Pipeline's own execute_command only queues


def _hook_grpc():
    import grpc

    class Timer(grpc.UnaryUnaryClientInterceptor):
        def intercept_unary_unary(self, continuation, details, request):
            try:
                frames = None if _inside.get() else _stack(sys._getframe(1))
            except Exception as e:
                frames = None
                _warn(f"stack: {e}")
            if frames is None:
                return continuation(details, request)
            t0 = time.perf_counter_ns()
            call = continuation(details, request)  # a blocking call is done here; .future() is done later
            call.add_done_callback(lambda _: _add("grpc", frames, t0))
            return call

    timer = Timer()
    for name in ("insecure_channel", "secure_channel"):
        def channel(*args, _make=getattr(grpc, name), **kwargs):
            return grpc.intercept_channel(_make(*args, **kwargs), timer)
        setattr(grpc, name, channel)


def _hook_grpc_aio():
    """grpc.aio: interceptors run in another task, where the caller's stack is gone, so the call itself is wrapped."""
    from grpc.aio._channel import UnaryUnaryMultiCallable
    UnaryUnaryMultiCallable.__call__ = _wrap_future("grpc", UnaryUnaryMultiCallable.__call__)


def _hook_count(names):
    """PRIOBY_COUNT=fn1,fn2: calls and time of the functions with these names (qualified, Repo.save, or plain, save),
    wherever they are defined, __main__ included. sys.monitoring (3.12+) reports the start of every function once and
    is switched off for each one not named, so after that only the named functions cost anything."""
    mon = sys.monitoring
    tool = next(i for i in (3, 4) if mon.get_tool(i) is None)  # 2 is the profiler's (cProfile)
    mon.use_tool_id(tool, "prioby")
    ev, codes, starts = mon.events, set(), {}

    def started(code, _):
        if code not in codes:
            if code.co_qualname not in names and code.co_name not in names:
                return mon.DISABLE
            codes.add(code)
            mon.set_local_events(tool, code, ev.PY_RETURN)
        f = sys._getframe(1)
        if len(starts) > 10000:  # shortcut: a coroutine dropped before its end stays here; cleared at 10,000
            starts.clear()
        starts[id(f)] = (_stack(f), time.perf_counter_ns())

    def ended(code, _, _value):
        if code in codes:
            s = starts.pop(id(sys._getframe(1)), None)
            if s:
                _add("call", *s)

    mon.register_callback(tool, ev.PY_START, started)
    mon.register_callback(tool, ev.PY_RETURN, ended)
    mon.register_callback(tool, ev.PY_UNWIND, ended)  # a call that raises; global only, cheap when not counted
    mon.set_events(tool, ev.PY_START | ev.PY_UNWIND)


def _hook():
    hooked = []
    for name, fn in (("asyncpg", _hook_asyncpg), ("psycopg", _hook_psycopg), ("aiomysql", _hook_aiomysql), ("motor", _hook_motor),
                     ("aiohttp", _hook_aiohttp), ("httpx", _hook_httpx), ("redis", _hook_redis), ("grpc", _hook_grpc), ("grpc.aio", _hook_grpc_aio)):
        try:
            fn()
            hooked.append(name)
        except ImportError:
            pass  # the app does not use it
        except Exception as e:  # a library version we do not know: skip it, never stop the app
            _warn(f"{name} not hooked: {e!r}")
    names = {n.strip() for n in os.environ.get("PRIOBY_COUNT", "").split(",") if n.strip()}
    if names and not hasattr(sys, "monitoring"):
        print("prioby: PRIOBY_COUNT needs Python 3.12 or newer", file=sys.stderr)
    elif names:
        try:
            _hook_count(names)
            hooked.append("count " + " ".join(sorted(names)))
        except Exception as e:
            _warn(f"count not started: {e!r}")
    return hooked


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
    snap = snap.filter_traces([tracemalloc.Filter(False, tracemalloc.__file__), tracemalloc.Filter(False, _HERE + "/*")])
    cells = []
    for st in snap.statistics("traceback"):
        frames = tuple((_owner(f.filename, f.lineno), f.filename, f.lineno) for f in reversed(st.traceback))  # oldest-first -> leaf first
        cells.append((frames, [st.size]))
    return cells


def _labels(name, **extra):
    lab = {"__name__": name, "comm": _read("/proc/self/comm").strip() or "python", "pid": str(os.getpid()), "sdk_version": __version__, **extra}
    # cgroup v2 with a private namespace hides the id in /proc/self/cgroup; Docker's /etc/hostname mount still names it
    cid = re.search(r"[0-9a-f]{64}", _read("/proc/self/cgroup")) or re.search(r"containers/([0-9a-f]{64})/", _read("/proc/self/mountinfo"))
    if cid:
        lab["container_id"] = cid.group(cid.lastindex or 0)
    if os.environ.get("PRIOBY_VERSION"):
        lab["version"] = os.environ["PRIOBY_VERSION"]
    if os.environ.get("PRIOBY_SERVICE"):
        lab["service"] = os.environ["PRIOBY_SERVICE"]
    return {"labels": [{"name": k, "value": lab[k]} for k in sorted(lab)]}


def _series(labels, prof):
    return {"labels": labels, "samples": [{"rawProfile": base64.b64encode(gzip.compress(pprof(**prof))).decode()}]}


def _flush(server, timeout=10, mem=None):
    global _agg, _since
    with _lock:
        data, start, _agg, _since = _agg, _since, {}, time.time()
    now = time.time()
    groups = {}  # one series per kind and operation
    for (kind, op, frames), (ns, n) in data.items():
        groups.setdefault((kind, op), []).append((frames, [ns, n]))
    out = []
    for (kind, op), cells in groups.items():
        if kind == "call":
            name, types, labels = "prioby_calls", [("call_time", "nanoseconds"), ("calls", "count")], {}
        else:
            name, types, labels = "prioby_async", [("async_wait", "nanoseconds"), ("calls", "count")], {"kind": kind, **({"operation": op} if op else {})}
        out.append(_series(_labels(name, **labels), dict(types=types, period=("calls", "count"), cells=cells, start=start, dur=now - start)))
    if mem:  # duration 0: Parca stores it as a snapshot (gauge), not a delta. Not inuse_space: only the window's objects
        out.append(_series(_labels("prioby_memory"), dict(types=[("window_inuse_space", "bytes")], period=("space", "bytes"), cells=mem, start=now, dur=0)))
    if not out:
        return
    headers = {"content-type": "application/json"}
    if os.environ.get("PRIOBY_TOKEN"):
        headers["authorization"] = "Bearer " + os.environ["PRIOBY_TOKEN"]
    req = urllib.request.Request(server + "/api/profiles/writeraw", json.dumps({"series": out}).encode(), headers)
    urllib.request.urlopen(req, timeout=timeout).read()  # an error drops the batch (caller logs it); never blocks the app


def _warn(m):
    global _warned
    if time.time() - _warned > 60:
        _warned = time.time()
        print(f"prioby: {m}", file=sys.stderr)


def _read(p):
    try:
        with open(p) as fh:
            return fh.read()
    except OSError:
        return ""


def _stop_own_tracing():
    global _own_tracing
    if _own_tracing:
        tracemalloc.stop()  # also frees its traces
        _own_tracing = False


def _loop(server, every):
    global _own_tracing
    while True:
        try:
            window = TRACE_S if _memory else 0.0
            time.sleep(max(0.0, every - window))
            # the app's own tracemalloc is left as it is. shortcut: an app that starts tracemalloc inside this 0.2 s
            # window has it stopped with ours; a per-app opt-out would fix it if anyone hits it
            _own_tracing = _memory and not tracemalloc.is_tracing()
            if _own_tracing:
                tracemalloc.start(FRAMES)
            time.sleep(window)
            snap = _memory and tracemalloc.is_tracing() and tracemalloc.take_snapshot()
            _stop_own_tracing()  # before the upload, which waits up to 10 s for a slow or unreachable server
            _flush(server, mem=_memory_cells(snap))
        except Exception as e:  # drop the batch; never stop the app
            _warn(f"writeraw: {e}")
        finally:
            _stop_own_tracing()


def _thread(server, every):
    threading.Thread(target=_loop, args=(server, every), name="prioby-flush", daemon=True).start()


def _at_exit(server):
    try:
        _flush(server, EXIT_TIMEOUT_S)
    except Exception as e:  # drop the batch; never delay the exit further
        _warn(f"writeraw at exit: {e}")


def start():
    global _memory
    try:
        server = os.environ.get("PRIOBY_SERVER", "http://parca:7070").strip().rstrip("/")  # "parca:7070/" as the collector takes it
        if "://" not in server:
            server = "http://" + server
        try:
            every = float(os.environ.get("PRIOBY_FLUSH", "10").strip().removesuffix("s"))  # "10" or "10s"
        except ValueError:
            every = 0.0
        if not 0 < every <= 86400:  # unreadable, 0, negative or nan (0 would spin a CPU)
            print(f"prioby: PRIOBY_FLUSH={os.environ['PRIOBY_FLUSH']} is not seconds between 0 and 86400: using 10", file=sys.stderr)
            every = 10.0
        _memory = os.environ.get("PRIOBY_MEMORY") == "1"
        hooked = _hook()
        _thread(server, every)
        os.register_at_fork(after_in_child=lambda: _after_fork(server, every))
        atexit.register(_at_exit, server)  # a forked child inherits it and sends its own last batch
        print(f"prioby: sdk {__version__} on, sending to {server}; hooks: {', '.join(hooked) or 'none'}; memory: {'on' if _memory else 'off'}", file=sys.stderr)
    except Exception as e:
        print(f"prioby: not started: {e!r}", file=sys.stderr)


def _after_fork(server, every):
    """A forked child (gunicorn, Celery prefork, multiprocessing fork) has no flush thread: start its own."""
    global _lock, _agg, _since
    try:
        _lock, _agg, _since = threading.Lock(), {}, time.time()  # the parent sends what it collected
        _stop_own_tracing()  # forked inside the parent's tracing window: do not keep tracing in the child
        _thread(server, every)
    except Exception as e:
        _warn(f"after fork: {e!r}")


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
        _bytes(6, x.encode(), out)
    _u(9, int(start * 1e9), out)
    _u(10, int(dur * 1e9), out)
    _bytes(11, pt, out)
    _u(12, 1, out)
    return bytes(out)


if os.environ.get("PRIOBY_SDK_ENABLED") == "1":
    start()
