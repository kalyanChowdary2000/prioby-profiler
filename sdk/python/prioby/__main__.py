"""Run an app with the SDK loaded, as `python` would run it:

    python -m prioby app.py [args]            (or: prioby-run app.py [args])
    python -m prioby -m uvicorn main:app ...  (or: prioby-run -m gunicorn -w 2 app:app)

With no arguments: a self-check.
"""
import os
import runpy
import sys

from . import OPS_MAX, _owner, _sql_op, _varint, pprof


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
        r = run(app, fake, PRIOBY_SERVER="http://127.0.0.1:1")
        assert r.returncode == 0 and "app ok" in r.stdout, f"app stopped: {r.returncode} {r.stderr}"
        assert "prioby: sdk 0.1.0 on, sending to http://127.0.0.1:1; hooks: " in r.stderr and "not hooked" in r.stderr, r.stderr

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
        r = run(app, fake, PRIOBY_SERVER=f"http://127.0.0.1:{srv.server_port}", PRIOBY_TOKEN="t0k", PRIOBY_SERVICE="check")
        srv.shutdown()
        assert r.returncode == 0, r.stderr
        child = r.stdout.strip()
        assert got and all(a == "Bearer t0k" and lab["service"] == "check" and lab["sdk_version"] == "0.1.0" for a, lab in got), got[:2]
        assert child in {lab["pid"] for _, lab in got}, f"forked child {child} sent nothing: {[lab['pid'] for _, lab in got]}"

        # operation labels (a fake asyncpg) and PRIOBY_COUNT: functions of __main__, a method, one that raises
        with tempfile.TemporaryDirectory() as libs:
            os.mkdir(os.path.join(libs, "asyncpg"))
            with open(os.path.join(libs, "asyncpg", "__init__.py"), "w") as fh:
                fh.write("from .connection import Connection\nasync def connect(*a, **k): return Connection()\n")
            with open(os.path.join(libs, "asyncpg", "connection.py"), "w") as fh:
                fh.write("import asyncio\nclass Connection:\n    async def fetch(self, query, *args): await asyncio.sleep(0.002)\n"
                         "    fetchrow = fetchval = execute = executemany = fetch\n    async def close(self): pass\n")
            app = ("import asyncio, time, prioby, asyncpg\n"
                   "def priced(n): return n * 2\n"
                   "async def slow_total(): await asyncio.sleep(0.02)\n"
                   "def fails(): raise ValueError()\n"
                   "class Repo:\n    def save(self): return 1\n"
                   "async def list_orders(c): return await c.fetch('SELECT * FROM \"orders\" WHERE id = $1', 1)\n"
                   "async def main():\n"
                   "    c = await asyncpg.connect()\n    await list_orders(c)\n    await c.execute(b'UPDATE carts SET n = 1')\n"
                   "    priced(1); priced(2); await slow_total(); Repo().save()\n"
                   "    try: fails()\n    except ValueError: pass\n"
                   "    for i in range(60): await c.fetch(f'select * from t{i}')\n"
                   "asyncio.run(main())\ntime.sleep(1.2)\n")
            got.clear()
            raw.clear()
            srv = HTTPServer(("127.0.0.1", 0), H)
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            r = run(app, libs, PRIOBY_SERVER=f"http://127.0.0.1:{srv.server_port}", PRIOBY_COUNT="priced, slow_total,Repo.save,fails,nothere")
            srv.shutdown()
            assert r.returncode == 0, r.stderr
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
                assert "hooks: asyncpg, count Repo.save fails nothere priced slow_total;" in r.stderr, r.stderr
                c = sums["prioby_calls"]
                assert c[1] == 5 and c[0] >= 20_000_000 and {"priced", "slow_total", "Repo.save", "fails", "main"} <= c[2], c
            assert sums["prioby_async db SELECT orders"][1] == 1 and "list_orders" in sums["prioby_async db SELECT orders"][2], sums.keys()
            assert sums["prioby_async db UPDATE carts"][1] == 1 and "prioby_async db" in sums  # connect: no operation
            ops = [k for k in sums if k.startswith("prioby_async db ")]
            assert len(ops) == OPS_MAX + 1 and "prioby_async db other" in sums, ops
    print("self-check ok")


if __name__ == "__main__":
    main()
