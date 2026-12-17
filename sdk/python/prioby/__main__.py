"""Run an app with the SDK loaded, as `python` would run it:

    python -m prioby app.py [args]            (or: prioby-run app.py [args])
    python -m prioby -m uvicorn main:app ...  (or: prioby-run -m gunicorn -w 2 app:app)

With no arguments: a self-check.
"""
import os
import runpy
import sys

from . import _owner, _varint, pprof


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


def _self_check():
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
        got = []

        class H(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["content-length"])))
                for s in body["series"]:
                    got.append((self.headers.get("authorization"), {x["name"]: x["value"] for x in s["labels"]["labels"]}))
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
    print("self-check ok")


if __name__ == "__main__":
    main()
