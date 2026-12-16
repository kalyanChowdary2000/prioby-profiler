import asyncio
import collections
import json
import math
import os
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import aiohttp
import asyncpg
import psycopg
import pyroscope

DSN = "postgresql://postgres:shop@tm-db:5432/shop"
SHIPPING_URL = "http://tm-shipping:8080/quote?items=3"
SQL = ("SELECT p.id, p.name, p.price_cents, p.stock, p.description "
       "FROM products p, (SELECT pg_sleep(0.03)) s ORDER BY p.id LIMIT 200")
CPU_N = 200_000  # calibrated to ~10 ms per call in the container
CATALOG_CACHE = collections.deque(maxlen=60)  # keeps the last 60 lists alive

# PYROSCOPE=off runs the app without Pyroscope, to test Parca and Coroot without it in the way.
if os.environ.get("PYROSCOPE") != "off":
  pyroscope.configure(
      application_name=os.environ.get("PYROSCOPE_APPLICATION_NAME", "tm-python"),
      server_address="http://tm-pyroscope:4040",
      oncpu=os.environ.get("PY_ONCPU", "true").lower() == "true",
      gil_only=False,  # otherwise threads waiting on I/O (GIL released) are never sampled
      upload_interval=10,
      mem_enabled=True,
  )


def score_orders():
    s = 0.0
    for i in range(CPU_N):
        s += math.sqrt(i * 7.3) % 3
    return s


def render_catalog_rows():
    rows = [f"{i},Product {i},variant-{i % 7},{(i * 37) % 10000 / 100:.2f},A sturdy everyday item."
            for i in range(10_000)]
    CATALOG_CACHE.append(rows)
    return len(rows)


def save_receipt_sync():
    fd = open("/tmp/receipts.log", "a")
    try:
        fd.write(f"{time.time()},receipt,42.00\n")
        fd.flush()
        os.fsync(fd.fileno())
    finally:
        fd.close()
    return 1


def list_products():
    with psycopg.connect(DSN) as conn:
        return len(conn.execute(SQL).fetchall())


def get_shipping_quote():
    with urllib.request.urlopen(SHIPPING_URL, timeout=10) as r:
        return json.load(r)


async def list_products_async():
    conn = await asyncpg.connect(DSN)
    try:
        return len(await conn.fetch(SQL))
    finally:
        await conn.close()


async def get_shipping_quote_async():
    async with aiohttp.ClientSession() as session:
        async with session.get(SHIPPING_URL) as r:
            return await r.json(content_type=None)


STATS_LOCK = threading.Lock()
STATS = {}


def timed(fn):
    t0 = time.perf_counter()
    try:
        return asyncio.run(fn()) if asyncio.iscoroutinefunction(fn) else fn()
    finally:
        ms = (time.perf_counter() - t0) * 1000
        with STATS_LOCK:
            st = STATS.setdefault(fn.__name__, {"calls": 0, "totalMs": 0.0})
            st["calls"] += 1
            st["totalMs"] += ms


def stats_snapshot():
    with STATS_LOCK:
        return {k: dict(v) for k, v in STATS.items()}


def stats_reset():
    with STATS_LOCK:
        STATS.clear()
    return "ok"


ROUTES = {
    ("GET", "/cpu"): lambda: timed(score_orders),
    ("POST", "/memory"): lambda: timed(render_catalog_rows),
    ("POST", "/disk"): lambda: timed(save_receipt_sync),
    ("GET", "/db"): lambda: timed(list_products),
    ("GET", "/net"): lambda: timed(get_shipping_quote),
    ("GET", "/db-async"): lambda: timed(list_products_async),
    ("GET", "/net-async"): lambda: timed(get_shipping_quote_async),
    ("GET", "/stats"): stats_snapshot,
    ("POST", "/stats/reset"): stats_reset,
    ("GET", "/health"): lambda: "ok",
}


class Handler(BaseHTTPRequestHandler):
    def _handle(self, method):
        if method == "POST":
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
        route = ROUTES.get((method, self.path.split("?")[0]))
        if route is None:
            return self.send_error(404)
        try:
            result = route()
            body, ctype = (result, "text/plain") if isinstance(result, str) else (json.dumps(result), "application/json")
            code = 200
        except Exception as e:
            body, ctype, code = f"error: {e!r}", "text/plain", 500
        data = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._handle("GET")

    def do_POST(self):
        self._handle("POST")

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    ThreadingHTTPServer.daemon_threads = True
    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
