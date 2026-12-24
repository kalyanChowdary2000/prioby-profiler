"""Run an app with the SDK loaded, as `python` would run it:

    python -m prioby app.py [args]            (or: prioby-run app.py [args])
    python -m prioby -m uvicorn main:app ...  (or: prioby-run -m gunicorn -w 2 app:app)

With no arguments: a self-check.
"""
import os
import runpy
import sys

from . import OPS_MAX, _owner, _redis_op, _sql_op, _varint, pprof


def main():
    argv = sys.argv[1:]
    if not argv:
        return _self_check()
    if argv[0] == "-m" and len(argv) > 1:
        sys.argv = argv[1:]
        sys.path[0] = os.getcwd()  # as `python -m` does
        runpy.run_module(argv[1], run_name="__main__", alter_sys=True)
    else:
        sys.argv = argv
        sys.path[0] = os.path.dirname(os.path.abspath(argv[0]))  # as `python app.py` does: the app's folder imports
        runpy.run_path(argv[0], run_name="__main__")


def _pb(b):
    """protobuf fields of b: [(number, int or bytes)]"""
    out, i = [], 0
    while i < len(b):
        (k,), i = _varints(b, i, 1)
        if k & 7 == 2:
            (n,), i = _varints(b, i, 1)
            out.append((k >> 3, b[i:i + n]))
            i += n
        else:
            (n,), i = _varints(b, i, 1)
            out.append((k >> 3, n))
    return out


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


def _self_check():
    import base64
    import gzip
    import json
    import subprocess
    import tempfile
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    o = bytearray()
    _varint(300, o)
    assert o == b"\xac\x02"
    p = pprof([("async_wait", "nanoseconds"), ("calls", "count")], ("calls", "count"), [((("list_products", "a.py", 3),), [5_000_000, 2])], 1.0, 10.0)
    assert b"list_products" in p and b"async_wait" in p
    assert _owner(__file__, 9) == "<module>"  # a module-level line of this file
    assert _sql_op((None, '/* x */ select a from "public"."orders" where id = $1')) == "SELECT public.orders"
    assert _sql_op((None, b"INSERT INTO items(a) VALUES (1)")) == "INSERT items"
    assert _sql_op((None, "  UPDATE `carts` SET n = 1")) == "UPDATE carts" and _sql_op((None, "BEGIN")) == "BEGIN"
    assert _sql_op((None,)) is None and _sql_op((None, object())) is None
    assert _sql_op((None, "SELECT 'hello from alice@x' AS note")) == "SELECT"  # no word of a value
    assert _sql_op((None, "SELECT extract(epoch FROM at), count(*) FILTER (WHERE title LIKE '%from bob%') FROM posts")) == "SELECT posts"
    assert _sql_op((None, "SELECT a -- the customer's note\n, 'a gift from anna' FROM orders")) == "SELECT orders"
    assert _sql_op((None, "SELECT /* don't */ 'a gift from anna' AS note")) == "SELECT" == _sql_op((None, "SELECT 1 # don't\n, 'a gift from anna' FROM orders"))
    assert _sql_op((None, "SELECT b IS DISTINCT FROM 4711, substring(lower(c) from 4711) FROM ONLY größe")) == "SELECT größe"
    rule = "-" * 60 + "\n-- open orders\n" + "-" * 60 + "\n"  # a boxed comment: a pattern that backtracks never returns
    assert _sql_op((None, rule + "(SELECT a FROM orders) UNION (SELECT 1)")) == "SELECT orders" and _sql_op((None, rule + "?")) is None
    assert _redis_op((None, "get", "k")) == "GET" and _redis_op((None, b"CLIENT SETNAME", "x")) == "CLIENT" and _redis_op((None, 1)) is None
    sdk = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

    def run(app, extra_path, **env):
        # no_proxy: macOS looks proxies up through a system library that fails in a forked child; the server is local
        env = {**os.environ, "PYTHONPATH": os.pathsep.join([extra_path, sdk]), "PRIOBY_SDK_ENABLED": "1", "PRIOBY_FLUSH": "0.5", "no_proxy": "*", **env}
        return subprocess.run([sys.executable, "-c", app], env=env, capture_output=True, text=True, timeout=60)

    with tempfile.TemporaryDirectory() as fake:
        # forced failures: a library that raises on import, one whose API changed, an unreachable server, and an app
        # that runs its own tracemalloc (the SDK must leave it on). The app must run to the end.
        os.mkdir(os.path.join(fake, "aiohttp"))
        open(os.path.join(fake, "aiohttp", "__init__.py"), "w").close()  # no ClientSession: AttributeError
        with open(os.path.join(fake, "asyncpg.py"), "w") as fh:
            fh.write("raise RuntimeError('broken asyncpg')\n")
        app = ("import tracemalloc, time; tracemalloc.start(); import prioby; time.sleep(1.5)\n"
               "assert tracemalloc.is_tracing(), 'app tracemalloc stopped'\nprint('app ok')")
        r = run(app, fake, PRIOBY_SERVER=" 127.0.0.1:1/", PRIOBY_MEMORY="1", PRIOBY_FLUSH="0.5s")  # as the collector's PARCA
        assert r.returncode == 0 and "app ok" in r.stdout, f"app stopped: {r.returncode} {r.stderr}"
        assert "prioby: sdk 1.2.1 on, sending to http://127.0.0.1:1; hooks: " in r.stderr and "not hooked" in r.stderr, r.stderr
        assert "; memory: on\n" in r.stderr and "PRIOBY_FLUSH" not in r.stderr, r.stderr
        r = run("import prioby", fake, PRIOBY_FLUSH="x")
        assert "PRIOBY_FLUSH=x is not seconds between 0 and 86400: using 10\n" in r.stderr and "prioby: sdk 1.2.1 on" in r.stderr, r.stderr

        # memory: tracemalloc is off while an upload waits (a server that accepts and never answers): on 0.2 s per round
        import socket
        hang = socket.socket()
        hang.bind(("127.0.0.1", 0))
        hang.listen(8)
        app = ("import time, tracemalloc, prioby\nn = on = 0\nt = time.time()\n"
               "while time.time() - t < 3: n += 1; on += tracemalloc.is_tracing(); time.sleep(0.005)\nprint(on / n)")
        r = run(app, fake, PRIOBY_SERVER=f"http://127.0.0.1:{hang.getsockname()[1]}", PRIOBY_MEMORY="1")
        hang.close()
        # on 0.2 s of each 0.5 s round is 0.4 at most; on for the whole stalled upload (the bug) was about 0.9
        assert r.returncode == 0 and float(r.stdout) < 0.6, f"tracemalloc on during the upload: {r.stdout} {r.stderr}"

        # fork: the child starts its own flush thread and sends; token header and labels on every series
        got, raw = [], []

        class H(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                for s in body["series"]:
                    got.append((self.headers.get("authorization"), {x["name"]: x["value"] for x in s["labels"]["labels"]}))
                    raw.append((got[-1][1], gzip.decompress(base64.b64decode(s["samples"][0]["rawProfile"]))))
                self.send_response(200)
                self.end_headers()

            def log_message(self, *a):
                pass

        srv = HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        app = ("import os, time, prioby\npid = os.fork()\nkeep = []\nt = time.time()\n"
               "while time.time() - t < 2: keep.append(str(time.time())); time.sleep(0.001)\n"
               "if pid == 0: os._exit(0)\nos.waitpid(pid, 0)\nprint(pid)")
        r = run(app, fake, PRIOBY_SERVER=f"127.0.0.1:{srv.server_port}/", PRIOBY_TOKEN="t0k", PRIOBY_SERVICE="check", PRIOBY_MEMORY="1")
        srv.shutdown()
        assert r.returncode == 0, r.stderr
        child = r.stdout.strip()
        assert got and all(a == "Bearer t0k" and lab["service"] == "check" and lab["sdk_version"] == "1.2.1" for a, lab in got), got[:2]
        assert child in {lab["pid"] for _, lab in got}, f"forked child {child} sent nothing: {[lab['pid'] for _, lab in got]}"
        assert any(lab["__name__"] == "prioby_memory" and b"window_inuse_space" in prof for lab, prof in raw), "no prioby_memory"

        # each hook's recording path, with fake libraries: asyncpg (operation labels), psycopg, aiomysql, motor (futures,
        # cursors), redis.asyncio, aiohttp (the body read is the same call), httpx, grpcio, grpc.aio; PRIOBY_COUNT: functions of __main__, a method, one that
        # raises. PRIOBY_FLUSH=60: everything is sent by the last upload at exit. Memory is off by default.
        with tempfile.TemporaryDirectory() as libs:
            fakes = {
                "asyncpg/__init__.py": "from .connection import Connection\nasync def connect(*a, **k): return Connection()\n",
                "asyncpg/connection.py": "import asyncio\nclass Connection:\n    async def fetch(self, query, *args): await asyncio.sleep(0.002)\n"
                                         "    fetchrow = fetchval = execute = executemany = fetch\n    async def close(self): pass\n",
                "psycopg/__init__.py": "import asyncio\nclass AsyncCursor:\n    async def execute(self, q, *a): await asyncio.sleep(0.002); return self\n"
                                       "    executemany = execute\nclass AsyncConnection:\n    @classmethod\n    async def connect(cls, *a): return cls()\n"
                                       "    async def execute(self, q, *a): return await AsyncCursor().execute(q, *a)\n",
                "redis/__init__.py": "",
                "redis/asyncio/__init__.py": "from .client import Redis\n",
                "redis/asyncio/client.py": "import asyncio\nclass Redis:\n    async def execute_command(self, *args, **options): await asyncio.sleep(0.002)\n"
                                           "    def get(self, k): return self.execute_command('GET', k)\n    def pipeline(self): return Pipeline()\n"
                                           "class Pipeline(Redis):\n    def execute_command(self, *args): return self\n"
                                           "    async def execute(self): await asyncio.sleep(0.002)\n",
                "aiohttp/__init__.py": "import asyncio\nclass ClientResponse:\n    async def read(self): await asyncio.sleep(0.002)\n"
                                       "class ClientSession:\n    async def _request(self, method, url): await asyncio.sleep(0.002); return ClientResponse()\n",
                "httpx/__init__.py": "import asyncio\nclass AsyncClient:\n    async def send(self, request): await asyncio.sleep(0.002)\n",
                "aiomysql/__init__.py": "",
                "aiomysql/cursors.py": "import asyncio\nclass Cursor:\n    async def execute(self, query, args=None): await asyncio.sleep(0.002)\n"
                                       "    async def executemany(self, query, args):\n        for a in args: await self.execute(query, a)\n",
                "motor/__init__.py": "",
                "motor/core.py": "import asyncio\ndef later():\n    f = asyncio.get_running_loop().create_future()\n"
                                 "    asyncio.get_running_loop().call_later(0.002, f.set_result, True)\n    return f\n"
                                 "class AgnosticBaseCursor:\n    n = 2\n    def _get_more(self): return later()\n"
                                 "    def to_list(self, length=None):\n        f = asyncio.get_running_loop().create_future()\n"
                                 "        self._get_more().add_done_callback(lambda _: f.set_result([]))\n        return f\n"
                                 "    def __aiter__(self): return self\n    async def __anext__(self):\n"
                                 "        if not self.n: raise StopAsyncIteration\n        self.n -= 1\n        return await self._get_more()\n",
                "motor/motor_asyncio.py": "from .core import AgnosticBaseCursor, later\nclass AsyncIOMotorCursor(AgnosticBaseCursor): pass\n"
                                          "class AsyncIOMotorCollection:\n    def __init__(self, name): self.name = name\n"
                                          "    def find_one(self, *a): return later()\n    insert_one = find_one\n"
                                          "    def find(self, *a): return AsyncIOMotorCursor()\n",
                "grpc/aio/__init__.py": "from ._channel import UnaryUnaryMultiCallable\n",
                "grpc/aio/_channel.py": "import asyncio\nclass Call:\n    def __init__(self): self.t = asyncio.get_running_loop().create_task(asyncio.sleep(0.002))\n"
                                        "    def add_done_callback(self, cb): self.t.add_done_callback(lambda _: cb(self))\n"
                                        "    def __await__(self): return self.t.__await__()\n"
                                        "class UnaryUnaryMultiCallable:\n    def __call__(self, request): return Call()\n",
                "grpc/__init__.py": "class UnaryUnaryClientInterceptor: pass\nclass Call:\n    def add_done_callback(self, cb): cb(self)\n"
                                    "class Channel:\n    def __init__(self, i): self.i = i\n"
                                    "    def call(self, req): return self.i.intercept_unary_unary(lambda d, r: Call(), '/shop.Recs/List', req)\n"
                                    "def insecure_channel(target): return None\nsecure_channel = insecure_channel\n"
                                    "def intercept_channel(channel, interceptor): return Channel(interceptor)\n",
            }
            for name, text in fakes.items():
                os.makedirs(os.path.join(libs, os.path.dirname(name)), exist_ok=True)
                with open(os.path.join(libs, name), "w") as fh:
                    fh.write(text)
            app = ("import asyncio, prioby, asyncpg, psycopg, aiohttp, httpx, grpc, grpc.aio, aiomysql.cursors, motor.motor_asyncio\n"
                   "from redis.asyncio import Redis\n"
                   "def priced(n): return n * 2\n"
                   "async def slow_total(): await asyncio.sleep(0.02)\n"
                   "def fails(): raise ValueError()\n"
                   "class Repo:\n    def save(self): return 1\n"
                   "async def list_orders(c): return await c.fetch('SELECT * FROM \"orders\" WHERE id = $1', 1)\n"
                   "async def drop_sessions():\n    c = await psycopg.AsyncConnection.connect()\n    await c.execute('DELETE FROM sessions')\n"
                   "async def cached_cart(r): await r.get('cart:1'); await r.pipeline().get('a').execute()\n"
                   "async def shipping_quote(s): resp = await s._request('GET', 'http://x'); await resp.read()\n"
                   "async def currency(c): await c.send(None)\n"
                   "def recommendations(): grpc.insecure_channel('x').call('req')\n"
                   "async def recs_aio(): await grpc.aio.UnaryUnaryMultiCallable()('req')\n"
                   "async def mysql_orders():\n    c = aiomysql.cursors.Cursor()\n"
                   "    await c.execute('SELECT * FROM mysql_orders'); await c.executemany('UPDATE stock SET n = %s', [(1,), (2,)])\n"
                   "async def mongo_orders():\n    col = motor.motor_asyncio.AsyncIOMotorCollection('orders')\n"
                   "    await col.find_one({}); await col.insert_one({}); await col.find().to_list(None)\n"
                   "    async for _ in col.find(): pass\n"
                   "async def main():\n"
                   "    c = await asyncpg.connect()\n    await list_orders(c)\n    await c.execute(b'UPDATE carts SET n = 1')\n"
                   "    await drop_sessions(); await cached_cart(Redis()); await shipping_quote(aiohttp.ClientSession())\n"
                   "    await currency(httpx.AsyncClient()); recommendations(); await recs_aio()\n"
                   "    await mysql_orders(); await mongo_orders()\n"
                   "    priced(1); priced(2); await slow_total(); Repo().save()\n"
                   "    try: fails()\n    except ValueError: pass\n"
                   "    for i in range(60): await c.fetch(f'select * from t{i}')\n"
                   "asyncio.run(main())\n")
            got.clear()
            raw.clear()
            srv = HTTPServer(("127.0.0.1", 0), H)
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            r = run(app, libs, PRIOBY_SERVER=f"http://127.0.0.1:{srv.server_port}", PRIOBY_FLUSH="60", PRIOBY_COUNT="priced, slow_total,Repo.save,fails,nothere")
            srv.shutdown()
            assert r.returncode == 0, r.stderr
            assert "hooks: asyncpg, psycopg, aiomysql, motor, aiohttp, httpx, redis, grpc, grpc.aio" in r.stderr and "; memory: off\n" in r.stderr, r.stderr
            assert not any(lab["__name__"] == "prioby_memory" for lab, _ in raw), "memory sent while off"
            sums = {}  # "name kind operation" -> [value, calls, strings]
            for lab, prof in raw:
                k = " ".join(x for x in (lab["__name__"], lab.get("kind"), lab.get("operation")) if x)
                e = sums.setdefault(k, [0, 0, set()])
                for no, b in _pb(prof):
                    if no == 6:
                        e[2].add(b.decode())
                    elif no == 2:
                        v, *n = _varints(next(x for k2, x in _pb(b) if k2 == 2))  # memory: no calls
                        e[0] += v
                        e[1] += sum(n)
            if sys.version_info >= (3, 12):
                assert "grpc.aio, count Repo.save fails nothere priced slow_total;" in r.stderr, r.stderr
                c = sums["prioby_calls"]
                assert c[1] == 5 and c[0] >= 20_000_000 and {"priced", "slow_total", "Repo.save", "fails", "main"} <= c[2], c
            assert sums["prioby_async db SELECT orders"][1] == 1 and "list_orders" in sums["prioby_async db SELECT orders"][2], sums.keys()
            assert sums["prioby_async db UPDATE carts"][1] == 1 and "prioby_async db" in sums  # connect: no operation
            for k, fn, calls in (("db DELETE sessions", "drop_sessions", 1), ("db GET", "cached_cart", 1), ("http", "shipping_quote", 2),
                                 ("http", "currency", 2), ("grpc", "recommendations", 2), ("grpc", "recs_aio", 2),
                                 ("db SELECT mysql_orders", "mysql_orders", 1), ("db UPDATE stock", "mysql_orders", 1),
                                 ("db orders.find_one", "mongo_orders", 1), ("db orders.insert_one", "mongo_orders", 1)):
                e = sums.get("prioby_async " + k)
                assert e and e[1] == calls and fn in e[2], (k, e)
            assert "cached_cart" in sums["prioby_async db"][2]  # the pipeline's execute
            assert "mongo_orders" in sums["prioby_async db"][2]  # to_list (its own batch fetch is not counted again) and 2 batches
            ops = [k for k in sums if k.startswith("prioby_async db ")]
            assert len(ops) == OPS_MAX + 1 and "prioby_async db other" in sums, ops
    print("self-check ok")


if __name__ == "__main__":
    main()
