"""Starts an app with the SDK loaded. Put it in front of the start command:

    prioby-run python app.py                      or: python -m prioby app.py
    prioby-run gunicorn -w 4 app:app              or: python -m prioby -m gunicorn -w 4 app:app

The command runs as it would by itself; every Python process it starts, worker processes too, loads the SDK
(autoload/sitecustomize.py, through PYTHONPATH). Settings are environment variables: docs/sdk/python.md.
`python -m prioby` with nothing after it: a self-check.
"""
import os
import re
import shutil
import sys
import time

import prioby

from . import _HERE, _say


def main():
    argv = sys.argv[1:]
    if not argv and not re.search(r"prioby-run", sys.argv[0]):
        return _self_check()
    if argv[:1] in ([], ["-h"], ["--help"]):
        return print(__doc__)
    app = argv[0]
    if app.startswith("-") or app.endswith(".py") or os.path.isdir(app) or os.path.isfile(app) and not os.access(app, os.X_OK):
        # `python app.py` with the options this Python was given (-u, -X dev), without its own `-m prioby` or path of prioby-run
        options = re.sub("(m\n?prioby|.*)$", "", "\n".join(sys.orig_argv[1:len(sys.orig_argv) - len(argv)]))
        argv = [sys.executable, *(o for o in options.split("\n") if o not in ("", "-")), *argv]
    else:
        argv[0] = shutil.which(app) or shutil.which(app, path=os.path.dirname(sys.executable))
        if not argv[0]:
            sys.exit(f"prioby: there is no command or file {app}")
    if os.environ.get("PRIOBY_SDK_ENABLED", "").strip() == "1":
        path = [_HERE + "autoload", os.environ.get("PYTHONPATH")]
        otel = sys.modules.get("opentelemetry.instrumentation.auto_instrumentation")
        if otel:  # opentelemetry-instrument prioby-run ...: up to 0.60 it takes itself out of PYTHONPATH as it loads
            path.insert(1, os.path.dirname(otel.__file__))
        os.environ["PYTHONPATH"] = os.pathsep.join(p for p in path if p)
        if argv[0] == sys.executable and sys.flags.ignore_environment:
            _say("off: python -E and -I ignore PYTHONPATH; put `import prioby` into the app instead")
    elif not os.environ.get("PRIOBY_SDK_ENABLED"):
        _say("off: PRIOBY_SDK_ENABLED is not set to 1")
    sys.stderr.flush()
    try:
        os.execv(argv[0], argv)
    except OSError as e:
        sys.exit(f"prioby: {argv[0]}: {e.strerror}")


def _varints(b, i=0, count=None):
    """packed varints of b; with count: that many from i, and the next position"""
    out = []
    while i < len(b) and (count is None or len(out) < count):
        n = s = 0
        while True:
            x = b[i]
            i += 1
            n |= (x & 127) << s
            s += 7
            if x < 128:
                break
        out.append(n)
    return out if count is None else (out, i)


def _pb(b):
    """protobuf fields of b: [(number, int or bytes)]"""
    out, i = [], 0
    while i < len(b):
        (k,), i = _varints(b, i, 1)
        (n,), i = _varints(b, i, 1)
        if k & 7 == 2:
            out.append((k >> 3, b[i:i + n]))
            i += n
        else:
            out.append((k >> 3, n))
    return out


def _cells(prof):
    """the samples of a pprof: [(function names, leaf first; values)]"""
    fields = [(no, x if no == 6 or isinstance(x, int) else _pb(x)) for no, x in _pb(prof)]
    text = [x.decode() for no, x in fields if no == 6]
    names = {f[1]: text[f[2]] for f in (dict(x) for no, x in fields if no == 5)}
    at = {loc[1]: names[dict(_pb(loc[4]))[1]] for loc in (dict(x) for no, x in fields if no == 4)}
    return [([at[i] for i in _varints(s[1])], _varints(s[2])) for s in (dict(x) for no, x in fields if no == 2)]


class _Server:
    """Stands in for Parca and keeps what it is sent; with another answer, for a login page or a proxy in front of it; asleep: for one
    that does not answer, until it is asked for /wake."""
    def __init__(self, status=200, body=b"{}", location="", asleep=False):
        import base64
        import gzip
        import json
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        self.sent, self.auth = [], []  # [(labels, cells)] and the authorization header of each request
        me, awake = self, threading.Event()

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                me.auth.append(self.headers.get("authorization"))
                for s in json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b'{"series": []}')["series"]:
                    prof = gzip.decompress(base64.b64decode(s["samples"][0]["rawProfile"]))
                    me.sent.append(({x["name"]: x["value"] for x in s["labels"]["labels"]}, _cells(prof)))
                if self.path == "/wake" or not asleep:
                    awake.set()
                awake.wait()
                self.send_response(status)
                self.send_header("location", location)
                self.end_headers()
                self.wfile.write(body)

            do_GET = do_POST

            def log_message(self, *a):
                pass

        http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        http.handle_error = lambda *_: None  # the process that asked has ended
        threading.Thread(target=http.serve_forever, daemon=True).start()
        self.address = f"127.0.0.1:{http.server_port}"

    def of(self, kind, operation=None):
        """(calls, ms, the names on the stacks) of one kind and operation; kind may be a __name__"""
        cells = [c for lab, cs in self.sent if kind in (lab.get("kind"), lab["__name__"]) and lab.get("operation") == operation for c in cs]
        return sum(v[1] for _, v in cells), sum(v[0] for _, v in cells) / 1e6, {n for names, _ in cells for n in names}


# stand-ins for the client libraries, in a folder named site-packages: each call sleeps 2 ms, and what the hooks replace is there
_LIBRARIES = {
    "asyncpg/__init__.py": "from . import cursor, pool\nfrom .connection import Connection, connect\n",
    "asyncpg/connection.py": """
import asyncio
from .prepared_stmt import PreparedStatement
class Connection:
    async def fetch(self, query, *args):
        if args and callable(args[0]): asyncio.get_running_loop().call_later(0.005, args[0])  # as a LISTEN callback: called later, with this call's context
        await asyncio.sleep(0.002)
    fetchrow = fetchval = execute = executemany = copy_from_query = copy_from_table = copy_records_to_table = copy_to_table = close = fetch
    async def prepare(self, query): await asyncio.sleep(0.002); return PreparedStatement(query)
async def connect(*args, **kwargs): return Connection()
""",
    "asyncpg/prepared_stmt.py": """
import asyncio
class PreparedStatement:
    def __init__(self, query): self._query = query
    async def fetch(self, *args): await asyncio.sleep(0.002)
    fetchrow = fetchval = executemany = fetch
""",
    "asyncpg/cursor.py": """
import asyncio
class BaseCursor:
    def __init__(self, query): self._query = query
    async def _bind_exec(self, n, timeout): await asyncio.sleep(0.002)
    async def _exec(self, n, timeout): await asyncio.sleep(0.03)
class Cursor(BaseCursor):
    async def _init(self, timeout): await asyncio.sleep(0.002)
    async def forward(self, n): await asyncio.sleep(0.03)
""",
    "asyncpg/pool.py": """
import asyncio
class Pool:
    def __init__(self, free): self._queue = asyncio.Queue(); [self._queue.put_nowait(1) for _ in range(free)]
    async def _acquire(self, timeout): await asyncio.sleep(0.002)
""",
    "psycopg_pool/__init__.py": "",
    "psycopg_pool/pool_async.py": "import asyncio\nclass WaitingClient:\n    async def wait(self, timeout): await asyncio.sleep(0.002)\n",
    "sqlalchemy/__init__.py": "",
    "sqlalchemy/util/__init__.py": "",
    "sqlalchemy/util/queue.py": """
import sys, time, types
class AsyncAdaptedQueue:
    def __init__(self, free): self.free = free
    def empty(self): return not self.free
    def get(self, block=True, timeout=None): time.sleep(0.002)
def app_in_parent(): return sys._getframe()  # the real get() runs in a greenlet: the app's functions are on its parent's stack only
sys.modules["greenlet"] = types.SimpleNamespace(getcurrent=lambda: types.SimpleNamespace(parent=types.SimpleNamespace(gr_frame=app_in_parent())))
""",
    "psycopg/__init__.py": """
import asyncio
class AsyncCursor:
    async def execute(self, query, *args): await asyncio.sleep(0.002); return self
    executemany = execute
class AsyncServerCursor(AsyncCursor):
    async def execute(self, query, *args): return await super().execute(query, *args)
class AsyncConnection:
    @classmethod
    async def connect(cls, *args): return cls()
    async def execute(self, query, *args): return await AsyncCursor().execute(query, *args)
    async def wait(self, gen, *args): await asyncio.sleep(0.002)
    async def commit(self): await self.wait(None)
    rollback = commit
""",
    "redis/__init__.py": "",
    "redis/asyncio/__init__.py": "from .client import Redis\nfrom .cluster import RedisCluster\n",
    "redis/asyncio/client.py": """
import asyncio
class Redis:
    async def execute_command(self, *args, **options): await asyncio.sleep(0.002)
    def get(self, key): return self.execute_command("GET", key)
    def pipeline(self): return Pipeline()
class Pipeline(Redis):
    immediate_execute_command = Redis.execute_command
    def execute_command(self, *args): return self
    async def execute(self): await asyncio.sleep(0.002)
""",
    "redis/asyncio/cluster.py": """
import asyncio
class RedisCluster:
    async def execute_command(self, *args): await asyncio.sleep(0.002)
class ClusterPipeline:
    async def execute(self): await asyncio.sleep(0.002)
""",
    "aiohttp/__init__.py": """
import asyncio
class ClientResponse:
    async def read(self): await asyncio.sleep(0.03)
class ClientSession:
    async def _request(self, method, url): await asyncio.sleep(0.002); return ClientResponse()
""",
    "httpx/__init__.py": "import asyncio\nclass AsyncClient:\n    async def send(self, request): await asyncio.sleep(0.002)\n",
    "aiomysql/__init__.py": "from . import connection, cursors, pool\n",
    "aiomysql/pool.py": """
import asyncio
class Pool:
    maxsize = 2
    def __init__(self, free, size): self._free, self.size = [1] * free, size
    async def _acquire(self): await asyncio.sleep(0.002)
""",
    "aiomysql/connection.py": """
import asyncio
class Connection:
    async def _connect(self): await asyncio.sleep(0.002)
    ping = begin = commit = rollback = _connect
""",
    "aiomysql/cursors.py": """
import asyncio
class Cursor:
    async def execute(self, query, args=None): await asyncio.sleep(0.002)
    async def executemany(self, query, args):
        for a in args: await self.execute(query, a)
    async def callproc(self, name): await asyncio.sleep(0.002)
class SSCursor(Cursor):
    async def fetchone(self): await asyncio.sleep(0.002)
    fetchmany = fetchall = fetchone
""",
    "motor/__init__.py": "",
    "motor/core.py": """
import asyncio
def later():
    f = asyncio.get_running_loop().create_future()
    asyncio.get_running_loop().call_later(0.002, f.set_result, True)
    return f
class AgnosticBaseCursor:
    def __init__(self, collection): self.collection, self.n = collection, 2
    def _get_more(self): return later()
    def to_list(self, length=None):
        f = asyncio.get_running_loop().create_future()
        self._get_more().add_done_callback(lambda _: f.set_result([]))
        return f
    def __aiter__(self): return self
    async def __anext__(self):
        if not self.n: raise StopAsyncIteration
        self.n -= 1
        return await self._get_more()
class AgnosticCommandCursor(AgnosticBaseCursor): pass
class AgnosticLatentCommandCursor(AgnosticCommandCursor):
    def _get_more(self): return later()
""",
    "motor/motor_asyncio.py": """
from .core import AgnosticBaseCursor, AgnosticLatentCommandCursor, later
class AsyncIOMotorCollection:
    def __init__(self, name): self.name = name
    def find_one(self, *args): return later()
    insert_one = find_one
    def find(self, *args): return AgnosticBaseCursor(self)
    def aggregate(self, *args): return AgnosticLatentCommandCursor(self)
""",
    "pymongo/__init__.py": "",
    "pymongo/asynchronous/__init__.py": "",
    "pymongo/asynchronous/collection.py": """
import asyncio, prioby
class AsyncCollection:
    def __init__(self, name): self.name = name
    async def find_one(self, *args): await asyncio.sleep(0.002)
    locals().update(dict.fromkeys((*prioby._MONGO, "aggregate"), find_one))
""",
    "pymongo/asynchronous/cursor.py": """
import asyncio
class AsyncCursor:
    def __init__(self, collection): self._collection = collection
    async def _send_message(self, operation): await asyncio.sleep(0.002)
""",
    "pymongo/asynchronous/command_cursor.py": "from .cursor import AsyncCursor\nclass AsyncCommandCursor(AsyncCursor): pass\n",
    "grpc/__init__.py": """
class UnaryUnaryClientInterceptor: pass
class Call:
    def add_done_callback(self, callback): callback(self)
class Channel:
    def __init__(self, interceptor): self.interceptor = interceptor
    def call(self, request): return self.interceptor.intercept_unary_unary(lambda details, request: Call(), "/shop.Recs/List", request)
def insecure_channel(target): return None
secure_channel = insecure_channel
def intercept_channel(channel, interceptor): return Channel(interceptor)
""",
    "grpc/aio/__init__.py": "from ._channel import UnaryUnaryMultiCallable\n",
    "grpc/aio/_channel.py": """
import asyncio
class Call:
    def __init__(self): self.t = asyncio.get_running_loop().create_task(asyncio.sleep(0.002))
    def add_done_callback(self, callback): self.t.add_done_callback(lambda _: callback(self))
    def __await__(self): return self.t.__await__()
class UnaryUnaryMultiCallable:
    def __call__(self, request): return Call()
""",
    "asgiref/__init__.py": "",
    "asgiref/sync.py": """
import asyncio, contextvars, threading
class AsyncToSync:
    def __init__(self, awaitable): self.awaitable = awaitable
    def __call__(self, *args):
        t = threading.Thread(target=contextvars.copy_context().run, args=(asyncio.run, self.awaitable(*args))); t.start(); t.join()
""",
    "uvicorn/__init__.py": "",
    "uvicorn/server.py": "import signal\ndef stop(): signal.raise_signal(signal.SIGTERM)\n",
    "framework/__init__.py": "",
    "framework/asyncio/__init__.py": """
import asyncio
async def inner(fn): await fn()
async def outer(fn): await asyncio.create_task(inner(fn))
async def run(fn): await asyncio.create_task(outer(fn))
""",
}


def _check_parts():
    """what needs no app: the encoder, the labels, the identity, the stack budget"""
    o = bytearray()
    prioby._varint(300, o)
    assert o == b"\xac\x02"
    frames = (("list_products", "a.py", 3), ("caf\udce9", "b\udcff.py", None))  # a file name that is not UTF-8
    prof = prioby.pprof([("async_wait", "nanoseconds"), ("calls", "count")], ("calls", "count"), [(frames, [5_000_000, 2])], 1.0, 10.0)
    assert _cells(prof) == [(["list_products", "caf?"], [5_000_000, 2])], _cells(prof)
    assert prioby._owner(__file__, 1) == "<module>" and prioby._owner(__file__, _check_parts.__code__.co_firstlineno + 2) == "_check_parts"

    def examples(name):  # not in the installed package
        path = os.path.join(_HERE, "..", "..", "testdata", name)
        for line in open(path, encoding="utf-8") if os.path.exists(path) else ():
            if not line.startswith("#"):
                yield [re.sub(r"\\(.)", lambda m: {"n": "\n", "t": "\t"}.get(m[1], m[1]), x) for x in line.rstrip("\n").split("\t")]
    for sql, op in [*examples("labels.tsv"), ("SELECT 'mail from bob' AS note", "SELECT"), ('select a from "public"."orders" where id = $1', "SELECT public.orders"),
                    ("-" * 80 + "\n(SELECT id FROM orders) UNION (SELECT 1)", "SELECT orders"), ("?", ""), ("INSERT INTO items(a) VALUES (1)", "INSERT items")]:
        assert prioby._sql_op(sql) == op, (sql, op, prioby._sql_op(sql))
    assert prioby._redis_op("get") == "GET" and prioby._redis_op("CLIENT SETNAME") == "CLIENT" and prioby._redis_op("1") is None
    for case, cgroup, mounts, pod_name, hostname, namespace, labels in examples("identity.tsv"):
        got = prioby._identify(cgroup, mounts, pod_name or hostname, namespace.strip())
        assert got == dict(x.split("=") for x in labels.split(",") if x), (case, got)

    for total, known, weights, parts in (3, [0] * 6, [1] * 6, [1, 0, 1, 0, 1, 0]), (107, [7, 0, 0], [1, 2, 1], [32, 50, 25]), (5, [2, 0], [0, 0], [2, 3]):
        assert prioby._shares(total, known, weights) == parts, prioby._shares(total, known, weights)
    app = {"sys": sys, "end": prioby._end, "now": time.perf_counter_ns}  # calls of 1 us, and 4 of a second between them from another function
    exec(compile("def fast(s, us=1): end((s, None, None, now() - us * 1000), 1, sys._getframe())\ndef slow(s): fast(s, 10**6)", "app.py", "exec"), app)
    busy, rare, stack, taken = prioby._series("db", "busy"), prioby._series("db", "rare"), prioby._stack, []
    prioby._stack = lambda f: taken.append(1) or stack(f)
    for i in range(20000):
        app["fast"](busy)
        if i % 500 == 0:
            app["fast"](rare)
        if i % 5000 == 4999:
            app["slow"](busy)
    prioby._stack = stack
    calls = {f[1][0] == "slow": c for f, c in busy.stacks.items()}  # the slow ones count for themselves, the fast ones that were picked for the others too
    assert busy.calls == 20004 and len(taken) < 1000 and calls[True][1:] == [4, 0, 0] and 8000 < calls[False][3] < 50000, (busy.calls, len(taken), calls)
    assert rare.calls == 40 == sum(e[1] for e in rare.stacks.values()), "a rare operation lost a stack"
    prioby._all.clear()
    left, parca = prioby._series("db"), _Server()  # 5 calls, 3 with a stack, and none of those stands for the others
    left.ns, left.calls, left.stacks = 50, 5, {prioby._NO_STACK: [10, 1, 0, 0], frames: [20, 2, 0, 0]}
    prioby._flush(("http://" + parca.address, {}))
    assert parca.sent[0][1] == [(["list_products", "caf?"], [20, 2]), (["[not unwound]"], [30, 3])], parca.sent


def _check_hooks(run):
    """each library's calls, once each, under the app's function, however the app starts them; the last upload at exit sends them"""
    parca = _Server()
    r = run("-c", """
import sys, prioby
assert not {"asyncpg", "httpx", "asyncio", "ssl"} & {*sys.modules}, "loaded before the app asked for it"
import asyncio, threading, asgiref.sync, asyncpg, psycopg, psycopg_pool.pool_async, aiohttp, httpx, grpc, grpc.aio, aiomysql, framework.asyncio, motor.motor_asyncio
from sqlalchemy.util.queue import AsyncAdaptedQueue
from pymongo.asynchronous.collection import AsyncCollection
from pymongo.asynchronous.cursor import AsyncCursor
from redis.asyncio import Redis, RedisCluster
def priced(n): return n * 2
async def slow_total(): await asyncio.sleep(0.02)
def fails(): raise ValueError()
class Repo:
    def save(self): return 1
async def list_orders(c): return await c.fetch('SELECT * FROM "orders" WHERE id = $1', 1)
async def prepared(c): s = await c.prepare("SELECT * FROM prepared"); await s.fetch(); await s.fetch()
async def in_batches(): c = asyncpg.cursor.Cursor("SELECT * FROM batches"); await c._bind_exec(10, None); await c._exec(10, None); await c._init(None); await c.forward(1)
async def copied(c): await c.copy_records_to_table("orders")
async def drop_sessions():
    c = await psycopg.AsyncConnection.connect(); await c.execute("DELETE FROM sessions"); await c.commit(); await c.wait(None)
    news = (x for x in ()); news.__name__ = "notifies"; await c.wait(news)
async def all_in_use():
    for free in 0, 1: await asyncpg.pool.Pool(free)._acquire(None); await aiomysql.pool.Pool(free, 2)._acquire(); AsyncAdaptedQueue(free).get()
    await aiomysql.pool.Pool(0, 1)._acquire(); AsyncAdaptedQueue(0).get(False); await psycopg_pool.pool_async.WaitingClient().wait(1)
async def cached_cart(r): await r.get("cart:1"); await r.pipeline().get("a").execute()
async def shipping_quote(s): resp = await s._request("GET", "http://x"); await resp.read()
async def currency(c): await c.send(None)
def recommendations(): grpc.insecure_channel("x").call("req")
async def recs_aio(): await grpc.aio.UnaryUnaryMultiCallable()("req")
async def mysql_orders():
    c = aiomysql.cursors.SSCursor(); await c.execute("SELECT * FROM mysql_orders"); await c.fetchall()
    await c.executemany("UPDATE stock SET n = %s", [(1,), (2,)]); await c.callproc("p"); await aiomysql.connection.Connection().commit()
async def mongo_orders():
    col = motor.motor_asyncio.AsyncIOMotorCollection("orders")
    await col.find_one({}); await col.insert_one({}); await col.find().to_list(None)
    async for _ in col.find(): pass
    async for _ in col.aggregate([]): pass
async def pymongo_orders(): col = AsyncCollection("carts"); await col.find_one({}); await AsyncCursor(col)._send_message(None)
async def gathered(c): await asyncio.gather(c.fetch("SELECT * FROM gathered"), c.fetch("SELECT * FROM gathered"))
def start(coro): return asyncio.create_task(coro)
async def task_made(c): await start(c.fetch("SELECT * FROM tasks"))
async def again(c, n):
    await c.fetch("SELECT * FROM again")
    if n: await start(again(c, n - 1))
async def grouped(c):
    async with asyncio.TaskGroup() as g: g.create_task(c.fetch("SELECT * FROM grouped"))
async def through_library(c): await framework.asyncio.run(lambda: c.fetch("SELECT * FROM library"))
async def eager(c):
    asyncio.get_running_loop().set_task_factory(getattr(asyncio, "eager_task_factory", None))
    await asyncio.gather(c.fetch("SELECT * FROM eager")); asyncio.get_running_loop().set_task_factory(None)
async def on_news(c):
    done = asyncio.Event()
    async def refresh_cache(): await c.fetch("SELECT * FROM cache"); done.set()
    await c.execute("LISTEN news", lambda: KEEP.append(asyncio.create_task(refresh_cache()))); await done.wait()
class Acquire:  # as asyncpg's pool.acquire()
    def __init__(self, coro): self.coro = coro
    def __await__(self): return self.coro.__await__()
async def gives_up(c): await Acquire(c.fetch("SELECT * FROM cancelled"))
async def gives_up_too(c): await Acquire(gives_up(c))
async def through(c): await gives_up_too(c)
async def cancelled(c): t = asyncio.create_task(through(c)); await asyncio.sleep(0); t.cancel(); await asyncio.wait([t])
async def in_threads(c):
    loop = asyncio.new_event_loop(); threading.Thread(target=loop.run_forever, daemon=True).start()
    def sync_code(): asyncio.run_coroutine_threadsafe(c.fetch("SELECT * FROM threads"), loop).result(); loop.call_soon_threadsafe(loop.stop)
    def sync_view(): asgiref.sync.AsyncToSync(c.fetch)("SELECT * FROM asgiref")
    sync_code(); sync_view(); await c.fetch("SELECT * FROM nothread")
async def thrown_away(c): call = c.fetch("SELECT * FROM thrown"); call.send(None); call.close()
async def busy(r): await asyncio.gather(*(r.execute_command("PING") for _ in range(2000)))
KEEP = []
async def main():
    c = await asyncpg.connect(); r = Redis()
    await list_orders(c); await c.execute(b"UPDATE carts SET n = 1"); await prepared(c); await in_batches(); await copied(c); await drop_sessions(); await all_in_use()
    await cached_cart(r); await RedisCluster().execute_command("GET", "k"); await shipping_quote(aiohttp.ClientSession()); await currency(httpx.AsyncClient())
    recommendations(); await recs_aio(); await mysql_orders(); await mongo_orders(); await pymongo_orders()
    await gathered(c); await task_made(c); await again(c, 3); await grouped(c); await through_library(c); await eager(c); await on_news(c); await cancelled(c); await in_threads(c); await thrown_away(c)
    priced(1); priced(2); await slow_total(); Repo().save()
    try: fails()
    except ValueError: pass
    await busy(r)
    for i in range(60): await c.fetch(f"select * from t{i}")
asyncio.run(main())
""", PRIOBY_SERVER=parca.address, PRIOBY_COUNT="priced, slow_total,Repo.save,fails,nothere", PRIOBY_SERVICE="check")
    assert r.returncode == 0 and "not hooked" not in r.stderr and "not timed" not in r.stderr, r.stderr
    assert f"prioby: sdk 1.5.0 on, sending to http://{parca.address}; hooks: asyncpg, psycopg, aiomysql, motor, pymongo, aiohttp, httpx, redis, grpc" in r.stderr, r.stderr
    assert "; memory: off\n" in r.stderr and not parca.of("prioby_memory")[0], "memory without being asked"
    assert all(lab["service"] == "check" and lab["sdk_version"] == "1.5.0" for lab, _ in parca.sent), parca.sent[0]
    for kind, op, calls, function in (
            ("db", "SELECT orders", 1, "list_orders"), ("db", "UPDATE carts", 1, "main"), ("db", "SELECT prepared", 2, "prepared"),
            ("db", "SELECT batches", 2, "in_batches"), ("db", "COPY", 1, "copied"), ("db", "DELETE sessions", 1, "drop_sessions"),
            ("db", "pool wait", 4, "all_in_use"), ("db", "pool wait", 4, "app_in_parent"), ("db", "GET", 2, "cached_cart"), ("http", None, 2, "shipping_quote"), ("http", None, 2, "currency"),
            ("grpc", None, 2, "recommendations"), ("grpc", None, 2, "recs_aio"), ("db", "SELECT mysql_orders", 1, "mysql_orders"),
            ("db", "UPDATE stock", 1, "mysql_orders"), ("db", "CALL", 1, "mysql_orders"), ("db", "COMMIT", 2, "drop_sessions"), ("db", "orders.insert_one", 1, "mongo_orders"),
            ("db", "orders.find", 3, "mongo_orders"), ("db", "orders.aggregate", 2, "mongo_orders"), ("db", "carts.find_one", 1, "pymongo_orders"), ("db", "carts.find", 1, "pymongo_orders"),
            ("db", "SELECT gathered", 2, "gathered"), ("db", "SELECT gathered", 2, "main"), ("db", "SELECT tasks", 1, "start"), ("db", "SELECT tasks", 1, "task_made"),
            ("db", "SELECT grouped", 1, "grouped"), ("db", "SELECT library", 1, "through_library"), ("db", "SELECT library", 1, "main"), ("db", "SELECT eager", 1, "eager"), ("db", "SELECT cache", 1, "on_news.<locals>.refresh_cache"), ("db", "SELECT thrown", 1, "[not unwound]"),
            ("db", "SELECT threads", 1, "in_threads.<locals>.sync_code"), ("db", "SELECT asgiref", 1, "in_threads.<locals>.sync_view"),
            ("db", "PING", 2000, "busy"), ("db", None, 4, "drop_sessions")):  # no label: two connects, a pipeline, psycopg's other round trips
        got = parca.of(kind, op)
        assert got[0] == calls and function in got[2], (kind, op, calls, function, got)
    assert parca.of("http")[1] >= 34 and parca.of("db", "SELECT batches")[1] >= 64 and parca.of("db", "PING")[1] >= 4000, "time is missing"  # 2 or 30 ms a sleep
    for op, order in ("cancelled", ["gives_up", "gives_up_too", "through", "cancelled", "main"]), ("again", ["again", "start", "again", "main"]):
        cells = next(cells for lab, cells in parca.sent if lab.get("operation") == "SELECT " + op)
        assert all([n for n in names if n in order] in (order, ["again", "main"]) for names, _ in cells), cells
    assert not {n for n in parca.of("db", "SELECT nothread")[2] if "sync_" in n}, "a function that asked for another call"
    ops = {lab.get("operation") for lab, _ in parca.sent if lab.get("kind") == "db"}
    assert len(ops) == prioby.OPS_MAX + 2 and {None, "other"} < ops, ops
    if sys.version_info >= (3, 12):
        assert "grpc, count Repo.save fails nothere priced slow_total;" in r.stderr, r.stderr
        calls, ms, names = parca.of("prioby_calls")
        assert calls == 5 and ms >= 20 and {"priced", "slow_total", "Repo.save", "fails", "main"} <= names, (calls, ms, names)


_CALL = "import asyncio, prioby, asyncpg\nasync def one_call(): await (await asyncpg.connect()).fetch('SELECT 1 FROM orders')\nasyncio.run(one_call())\n"


def _check_processes(run):
    """prioby-run: the app starts as with python, and every process it starts sends its own calls, however it ends"""
    import tempfile
    parca = _Server()
    with tempfile.TemporaryDirectory() as tmp:
        for name, text in {"sitecustomize.py": "import builtins\nbuiltins.IMAGE_OWN = True\n", "near.py": "", "main.py": """
import asyncio, multiprocessing, os, pickle, sys, threading
class Point: pass
def work(name):
    from redis.asyncio import Redis
    asyncio.run(Redis().execute_command(name))
if __name__ == "__main__":
    import near
    assert IMAGE_OWN and sys.argv == ["main.py", "-x", "a b"] and sys.orig_argv[1:3] == ["-X", "dev"], (sys.argv, sys.orig_argv)
    for op in "FORK", "STOPPED":
        pid = os.fork()
        if not pid:
            work(op)
            if op == "STOPPED":
                import uvicorn.server
                uvicorn.server.stop()
            os._exit(0)
        os.waitpid(pid, 0)
    p = multiprocessing.get_context("spawn").Process(target=work, args=("SPAWN",))
    p.start()
    p.join()
    work("PARENT")
    threading.Thread(target=lambda: (threading.main_thread().join(), print("pickled", bool(pickle.dumps(Point()))))).start()
"""}.items():
            with open(os.path.join(tmp, name), "w") as fh:
                fh.write(text)
        r = run("-X", "dev", "-m", "prioby", "main.py", "-x", "a b", cwd=tmp, PRIOBY_SERVER=parca.address + "/", PYTHONSAFEPATH="1", folders=[tmp])
        assert r.returncode == 0 and r.stdout == "pickled True\n" and r.stderr.count("prioby: sdk") == 1, (r.returncode, r.stdout, r.stderr)
        for op in ("FORK", "STOPPED", "SPAWN", "PARENT"):
            assert parca.of("db", op)[0] == 1 and "work" in parca.of("db", op)[2], (op, parca.sent)
        assert len({lab["pid"] for lab, _ in parca.sent}) == 4, parca.sent
        if sys.version_info >= (3, 14):
            r = run("-m", "prioby", "-c", "from concurrent.futures import InterpreterPoolExecutor\nwith InterpreterPoolExecutor(2) as pool: print(*pool.map(abs, [1, -2]))", cwd=tmp)
            assert r.returncode == 0 and r.stdout == "1 2\n" and r.stderr.count("prioby: ") == 2 and "prioby: calls made in sub-interpreters are not timed\n" in r.stderr, r.stderr
        r = run("-m", "prioby", "no-such-command", cwd=tmp)
        assert r.returncode == 1 and r.stderr == "prioby: there is no command or file no-such-command\n", r.stderr
        r = run("-m", "prioby", "near.py", cwd=tmp, PRIOBY_SDK_ENABLED="")
        assert r.returncode == 0 and r.stderr == "prioby: off: PRIOBY_SDK_ENABLED is not set to 1\n", r.stderr
        r = run("-m", "prioby", "near.py", cwd=tmp, PRIOBY_SDK_ENABLED="true")
        assert r.returncode == 0 and r.stderr == "prioby: PRIOBY_SDK_ENABLED=true: the SDK is off, only 1 switches it on\n", r.stderr


def _check_server(run):
    """the login goes to the server alone, and a wrong server is said in one line"""
    parca = _Server()
    for env, sent in (({"PRIOBY_TOKEN": "s3cret\n"}, "Bearer s3cret"), ({"PRIOBY_SERVER": f"http://user:s3cret%40@{parca.address}"}, "Basic dXNlcjpzM2NyZXRA")):
        parca.auth.clear()
        r = run("-c", _CALL, **{"PRIOBY_SERVER": parca.address, **env})
        assert parca.auth == [sent] and "s3cret" not in r.stderr and parca.address in r.stderr, (parca.auth, r.stderr)
    login, page = _Server(body=b"<html>"), _Server(405)
    proxy = _Server(302, location=f"http://{login.address}/login")
    for server, line in ((login, "it answered 200, but not as Parca does (PRIOBY_SERVER must be"), (proxy, f"it redirects to http://{login.address}/login (PRIOBY_SERVER must be"),
                         (page, "HTTP Error 405: Method Not Allowed (PRIOBY_SERVER must be")):
        login.auth.clear()
        r = run("-c", _CALL + "print('done')", PRIOBY_SERVER=server.address, PRIOBY_TOKEN="s3cret")
        assert r.returncode == 0 and r.stdout == "done\n" and f"prioby: writeraw: http://{server.address}: {line}" in r.stderr and "s3cret" not in r.stderr, r.stderr
        assert len(login.auth) == (server is login), "the token went to another host"
    r = run("-c", "import prioby", PRIOBY_SERVER="", PRIOBY_FLUSH="x")
    assert "PRIOBY_FLUSH=x is not seconds between 0 and 86400: using 10\n" in r.stderr and "on, sending to http://parca:7070; " in r.stderr, r.stderr


def _check_failures(run):
    """the app runs to its end when something around the SDK does not work"""
    r = run("-c", "import socket, time\nsocket.getaddrinfo = lambda *a, **k: time.sleep(30)\n" + _CALL, limit=20, PRIOBY_SERVER="http://parca.example")  # a slow name look-up
    assert r.returncode == 0 and "no answer in 2 s at exit" in r.stderr, r.stderr
    parca = _Server(asleep=True)  # a queue that forks a process for each job: one of them waits for it, not each, and when it answers again they send
    r = run("-c", """
import asyncio, http.client, os, time, prioby, asyncpg
def job(table):
    pid = os.fork()
    if not pid:
        asyncio.run(asyncpg.Connection().fetch("SELECT 1 FROM " + table))
        os._exit(0)
    os.waitpid(pid, 0)
t = time.time()
for _ in range(4): job("asleep")
print(time.time() - t)
http.client.HTTPConnection(os.environ["PRIOBY_SERVER"]).request("GET", "/wake")
time.sleep(1)
job("awake")
""", PRIOBY_SERVER=parca.address, PRIOBY_FLUSH="10")
    assert r.returncode == 0 and float(r.stdout) < 2 * prioby.EXIT_TIMEOUT_S, f"4 jobs waited {r.stdout} s for a silent server: {r.stderr}"
    assert parca.of("db", "SELECT awake")[0] == 1, f"nothing is sent after a silent server is back: {r.stderr}"
    r = run("-c", """
import asyncio, os, prioby, asyncpg
for _ in range(4):
    pid = os.fork()
    if not pid:
        asyncio.run(asyncpg.Connection().fetch("SELECT 1 FROM t"))
        os._exit(0)
    os.waitpid(pid, 0)
""", PRIOBY_SERVER="127.0.0.1:1", PRIOBY_FLUSH="10")
    assert r.returncode == 0 and r.stderr.count("prioby: writeraw: ") == 1, f"one line a minute, not one for each job: {r.stderr}"
    r = run("-c", "import sys\nsys.stderr.close()\n" + _CALL + "print('done')", PRIOBY_SERVER="127.0.0.1:1")
    assert r.returncode == 0 and r.stdout == "done\n", r.stdout
    r = run("-c", """
import asyncio, importlib.util, os, sys, types
class Loader:  # as wrapt's: what is set on it is set on the loader inside
    def __init__(self, own): object.__setattr__(self, "own", own)
    def __getattr__(self, name): return getattr(self.own, name)
    def __setattr__(self, name, value): setattr(self.own, name, value)
    def exec_module(self, module): self.own.exec_module(module)
class Tracer:  # its import hook asks every other finder again
    busy = False
    def find_spec(self, name, path=None, target=None):
        if not Tracer.busy:
            Tracer.busy = True
            spec = importlib.util.find_spec(name)
            Tracer.busy = False
            if spec and spec.loader: spec.loader = Loader(spec.loader)
            return spec
sys.meta_path.insert(0, Tracer())
import prioby, asyncpg
assert "prioby" in asyncpg.Connection.fetch.__code__.co_filename, "not hooked"
assert type(asyncpg.__loader__).__name__ == type(asyncpg.__spec__.loader).__name__ == "Loader", "our loader stays on the module"
sys.modules["aiohttp"] = types.ModuleType("aiohttp")  # a version we do not know
prioby._hook("aiohttp")
prioby._methods(Tracer, ["fetch"])
otel = types.ModuleType("opentelemetry.instrumentation.auto_instrumentation")
otel.execl = lambda *args: print(os.environ["PYTHONPATH"].split(":")[0] == prioby._HERE + "autoload")
sys.modules[otel.__name__] = otel
prioby._hook(otel.__name__)
otel.execl("python", "python", "app.py")
""", PRIOBY_SERVER="127.0.0.1:1")
    assert r.returncode == 0 and r.stdout == "True\n" and "prioby: aiohttp not hooked, its calls are not timed: AttributeError" in r.stderr, (r.stdout, r.stderr)
    assert "prioby: __main__.Tracer has no fetch: not timed\n" in r.stderr, r.stderr


def _check_memory(run):
    """prioby_memory from the app and from a forked child; tracemalloc is on 0.2 s per round, not while an upload waits, and the app's own stays on"""
    import socket
    parca = _Server()
    r = run("-c", "import os, time, prioby\npid = os.fork()\nkeep = []\nt = time.time()\n"
            "while time.time() - t < 1.5: keep.append(str(time.time())); time.sleep(0.001)\n"
            "if pid == 0: os._exit(0)\nos.waitpid(pid, 0)\nprint(pid)", PRIOBY_SERVER=parca.address, PRIOBY_MEMORY="1", PRIOBY_FLUSH="0.5s")
    assert r.returncode == 0 and "; memory: on\n" in r.stderr and "PRIOBY_FLUSH" not in r.stderr, r.stderr
    assert r.stdout.strip() in {lab["pid"] for lab, _ in parca.sent if lab["__name__"] == "prioby_memory"}, f"forked child {r.stdout} sent no memory"
    with socket.socket() as hang:  # accepts and never answers
        hang.bind(("127.0.0.1", 0))
        hang.listen(8)
        r = run("-c", "import time, tracemalloc, prioby\nn = on = 0\nt = time.time()\n"
                "while time.time() - t < 3: n += 1; on += tracemalloc.is_tracing(); time.sleep(0.005)\nprint(on / n)",
                PRIOBY_SERVER=f"http://127.0.0.1:{hang.getsockname()[1]}", PRIOBY_MEMORY="1", PRIOBY_FLUSH="0.5")
        assert r.returncode == 0 and float(r.stdout) < 0.6, f"tracemalloc on during the upload: {r.stdout} {r.stderr}"  # 0.2 of 0.5 s; about 0.9 before
    r = run("-c", "import tracemalloc, time\ntracemalloc.start()\nimport prioby\nt = time.time()\nwhile time.time() - t < 1:\n    assert tracemalloc.is_tracing()\n    time.sleep(0.01)",
            PRIOBY_SERVER="127.0.0.1:1", PRIOBY_MEMORY="1", PRIOBY_FLUSH="0.5")
    assert r.returncode == 0, f"the app's own tracemalloc was stopped: {r.stderr}"


def _self_check():
    import subprocess
    import tempfile
    from concurrent.futures import ThreadPoolExecutor

    _check_parts()
    with tempfile.TemporaryDirectory() as tmp:
        libs = os.path.join(tmp, "site-packages")
        for name, text in _LIBRARIES.items():
            os.makedirs(os.path.dirname(os.path.join(libs, name)), exist_ok=True)
            with open(os.path.join(libs, name), "w") as fh:
                fh.write(text)

        def run(*args, folders=(), limit=60, cwd=None, **env):
            clean = {k: v for k, v in os.environ.items() if not re.match("PRIOBY_|.*_proxy$", k, re.I)}
            env = {**clean, "PYTHONPATH": os.pathsep.join([*folders, libs, os.path.dirname(_HERE[:-1])]), "PRIOBY_SDK_ENABLED": "1", "PRIOBY_FLUSH": "60", **env}
            return subprocess.run([sys.executable, *args], env=env, capture_output=True, text=True, timeout=limit, cwd=cwd)
        with ThreadPoolExecutor(4) as pool:
            for check in [pool.submit(f, run) for f in (_check_hooks, _check_processes, _check_server, _check_failures, _check_memory)]:
                check.result()
    print("self-check ok")


if __name__ == "__main__":
    main()
