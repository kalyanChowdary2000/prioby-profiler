"""Prioby SDK for Python (docs/sdk/spec.md).

Load with `python -m prioby app.py` (or `python -m prioby -m uvicorn ...`), or `import prioby` in sitecustomize.
Does nothing unless PRIOBY_SDK_ENABLED=1. Never stops the app: every failure of the SDK is caught and logged.
Reports to Parca's WriteRaw, like the collector:
- prioby_async: for each asyncpg, psycopg (async) query or aiohttp, httpx (async) request, the stack of the coroutine
  that STARTED it and the time until it completed; for each unary gRPC call (grpcio), the stack of the caller and the
  time until the reply (the gRPC library sends from its own thread, so the collector cannot name the caller).
- prioby_memory: live bytes by allocation stack, from tracemalloc (standard library), traced for TRACE_S of every
  flush interval: tracemalloc records every allocation (10-17x slower allocation-heavy code, NOTES "P14"), so it runs
  duty-cycled. Value: bytes of objects allocated in that window and still alive at its end.
shortcut: hooks asyncpg, psycopg async, aiohttp, httpx async and grpcio unary calls on channels made after start
(not grpc.aio, not streams); sync clients: the collector names those; no call counts yet.
"""
import base64
import contextvars
import gzip
import json
import os
import re
import sys
import threading
import time
import tracemalloc
import urllib.request

__all__ = ["pprof"]
__version__ = "0.1.0"

_inside = contextvars.ContextVar("prioby_inside", default=False)  # set while a recorded call runs: inner calls skipped
_lock = threading.Lock()
_agg = {}  # (kind, frames) -> [ns, calls]
_since = time.time()
_warned = 0.0
_HERE = os.path.dirname(os.path.abspath(__file__))
_own_tracing = False  # tracemalloc is on because of the SDK (not the app)
TRACE_S = 0.2  # tracemalloc on for this long per flush interval
FRAMES = 16  # stack depth per allocation; the function is usually within the first few


def _stack(f):
    out = []
    while f is not None and len(out) < 64:
        co = f.f_code
        if not co.co_filename.startswith(_HERE):
            out.append((co.co_qualname, co.co_filename, f.f_lineno))
        f = f.f_back
    return tuple(out)  # leaf first, like pprof


def _add(kind, frames, t0):
    ns = time.perf_counter_ns() - t0
    with _lock:
        e = _agg.setdefault((kind, frames), [0, 0])
        e[0] += ns
        e[1] += 1


def _wrap(kind, fn):
    async def prioby(*args, **kwargs):
        try:
            frames = None if _inside.get() else _stack(sys._getframe(1))  # frame 1: the coroutine that awaited this call
        except Exception as e:
            frames = None
            _warn(f"stack: {e}")
        if frames is None:
            return await fn(*args, **kwargs)
        t0 = time.perf_counter_ns()
        token = _inside.set(True)
        try:
            return await fn(*args, **kwargs)
        finally:
            _inside.reset(token)
            _add(kind, frames, t0)
    prioby.__wrapped__ = fn
    return prioby


def _hook_asyncpg():
    from asyncpg.connection import Connection
    import asyncpg
    for m in ("fetch", "fetchrow", "fetchval", "execute", "executemany", "close"):
        setattr(Connection, m, _wrap("db", getattr(Connection, m)))
    asyncpg.connect = _wrap("db", asyncpg.connect)  # connection setup is part of the DB wait


def _hook_psycopg():
    from psycopg import AsyncConnection, AsyncCursor
    AsyncConnection.connect = classmethod(_wrap("db", AsyncConnection.connect.__func__))  # setup is part of the wait
    AsyncConnection.execute = _wrap("db", AsyncConnection.execute)  # calls AsyncCursor.execute: counted once
    for m in ("execute", "executemany"):
        setattr(AsyncCursor, m, _wrap("db", getattr(AsyncCursor, m)))


def _hook_aiohttp():
    import aiohttp
    aiohttp.ClientSession._request = _wrap("http", aiohttp.ClientSession._request)  # until the headers
    aiohttp.ClientResponse.read = _wrap("http", aiohttp.ClientResponse.read)  # the body (json()/text() call read())


def _hook_httpx():
    import httpx
    httpx.AsyncClient.send = _wrap("http", httpx.AsyncClient.send)  # get/post/request call send; reads the body too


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


def _hook():
    hooked = []
    for name, fn in (("asyncpg", _hook_asyncpg), ("psycopg", _hook_psycopg), ("aiohttp", _hook_aiohttp), ("httpx", _hook_httpx),
                     ("grpc", _hook_grpc)):
        try:
            fn()
            hooked.append(name)
        except ImportError:
            pass  # the app does not use it
        except Exception as e:  # a library version we do not know: skip it, never stop the app
            _warn(f"{name} not hooked: {e!r}")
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


def _memory_cells():
    if not tracemalloc.is_tracing():
        return []
    snap = tracemalloc.take_snapshot().filter_traces([tracemalloc.Filter(False, tracemalloc.__file__), tracemalloc.Filter(False, _HERE + "/*")])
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


def _flush(server):
    global _agg, _since
    with _lock:
        data, start, _agg, _since = _agg, _since, {}, time.time()
    now = time.time()
    by_kind = {}
    for (kind, frames), (ns, n) in data.items():
        by_kind.setdefault(kind, []).append((frames, [ns, n]))
    out = [_series(_labels("prioby_async", kind=k), dict(types=[("async_wait", "nanoseconds"), ("calls", "count")], period=("calls", "count"),
                                                       cells=c, start=start, dur=now - start)) for k, c in by_kind.items()]
    mem = _memory_cells()
    if mem:  # duration 0: Parca stores it as a snapshot (gauge), not a delta
        out.append(_series(_labels("prioby_memory"), dict(types=[("inuse_space", "bytes")], period=("space", "bytes"), cells=mem, start=now, dur=0)))
    if not out:
        return
    headers = {"content-type": "application/json"}
    if os.environ.get("PRIOBY_TOKEN"):
        headers["authorization"] = "Bearer " + os.environ["PRIOBY_TOKEN"]
    req = urllib.request.Request(server + "/api/profiles/writeraw", json.dumps({"series": out}).encode(), headers)
    urllib.request.urlopen(req, timeout=10).read()  # an error drops the batch (caller logs it); never blocks the app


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


def _loop(server, every):
    global _own_tracing
    while True:
        try:
            time.sleep(max(0.0, every - TRACE_S))
            # the app's own tracemalloc is left as it is. shortcut: an app that starts tracemalloc inside this 0.2 s
            # window has it stopped with ours; a per-app opt-out would fix it if anyone hits it
            _own_tracing = not tracemalloc.is_tracing()
            if _own_tracing:
                tracemalloc.start(FRAMES)
            time.sleep(TRACE_S)
            _flush(server)
        except Exception as e:  # drop the batch; never stop the app
            _warn(f"writeraw: {e}")
        finally:
            if _own_tracing:
                tracemalloc.stop()  # also frees its traces
                _own_tracing = False


def _thread(server, every):
    threading.Thread(target=_loop, args=(server, every), name="prioby-flush", daemon=True).start()


def start():
    try:
        server = os.environ.get("PRIOBY_SERVER", "http://parca:7070")
        every = float(os.environ.get("PRIOBY_FLUSH", "10"))
        hooked = _hook()
        _thread(server, every)
        os.register_at_fork(after_in_child=lambda: _after_fork(server, every))
        print(f"prioby: sdk {__version__} on, sending to {server}; hooks: {', '.join(hooked) or 'none'}; memory: on", file=sys.stderr)
    except Exception as e:
        print(f"prioby: not started: {e!r}", file=sys.stderr)


def _after_fork(server, every):
    """A forked child (gunicorn, Celery prefork, multiprocessing fork) has no flush thread: start its own."""
    global _lock, _agg, _since, _own_tracing
    try:
        _lock, _agg, _since = threading.Lock(), {}, time.time()  # the parent sends what it collected
        if _own_tracing:  # forked inside the parent's tracing window: do not keep tracing in the child
            tracemalloc.stop()
            _own_tracing = False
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
