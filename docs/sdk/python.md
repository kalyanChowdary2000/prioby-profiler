# Prioby SDK: Python

Names the coroutine that started each async database query and HTTP request (`prioby_async`), reports live memory by allocation stack (`prioby_memory`), and, if you ask, counts calls of your own functions exactly (`prioby_calls`, Python 3.12+). Standard library only: [`sdk/python/prioby/`](../../sdk/python/prioby/). Python 3.11 or newer, Linux. Settings, memory and cost for all languages: [README](README.md).

## Turn it on

Make the `prioby` package importable: `pip install ./sdk/python` (this also installs the `prioby-run` command), or put the folder `sdk/python` on `PYTHONPATH`. Then pick one way to load it. Always also set `PRIOBY_SDK_ENABLED=1` and `PRIOBY_SERVER` (it must be reachable from the app: [README](README.md#reaching-the-parca-server)).

**1. Wrap the start command.** `python -m prioby` runs a script or a module exactly as `python` would, with the SDK loaded first. `prioby-run` is the same command after `pip install`.

| How the app starts | With the SDK |
|---|---|
| `python app.py` | `python -m prioby app.py` |
| `uvicorn main:app` (one process) | `python -m prioby -m uvicorn main:app` |
| `gunicorn -w 4 app:app` | `python -m prioby -m gunicorn -w 4 app:app` (each forked worker sends its own data) |
| `celery -A proj worker` | `python -m prioby -m celery -A proj worker` (prefork workers are forked; not tested) |

**2. `sitecustomize` (every Python process).** Use this when the app starts new Python processes instead of forking, for example `uvicorn --workers N` or `multiprocessing` with the `spawn` start method: those processes do not go through `python -m prioby`.

```sh
mkdir -p /opt/prioby-site
echo "import prioby" > /opt/prioby-site/sitecustomize.py
export PYTHONPATH=/opt/prioby-site:/opt/prioby     # /opt/prioby = the sdk/python folder; not needed after pip install
uvicorn main:app --workers 4                       # unchanged start command
```

Every Python process started with this environment loads the SDK and prints the startup line, short helper processes included. If the image already has a `sitecustomize.py`, add `import prioby` to it instead.

Dockerfile:

```dockerfile
COPY sdk/python /opt/prioby
RUN pip install --no-cache-dir /opt/prioby
ENV PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 PRIOBY_SERVICE=shop
CMD ["prioby-run", "-m", "gunicorn", "-w", "4", "-b", "0.0.0.0:8000", "app:app"]
```

Look for this line in the app's log:

```
prioby: sdk 0.1.0 on, sending to http://parca:7070; hooks: asyncpg, psycopg, aiohttp, httpx; memory: on
```

## What it hooks

| Library | Hooked | Kind | Tested |
|---|---|---|---|
| `asyncpg` | `connect`; `Connection.fetch`, `fetchrow`, `fetchval`, `execute`, `executemany`, `close` | `db` | 0.32.0 |
| `psycopg` 3, async | `AsyncConnection.connect`, `AsyncConnection.execute`; `AsyncCursor.execute`, `executemany` | `db` | 3.3.10 |
| `aiohttp` | `ClientSession._request` (until the headers), `ClientResponse.read` (the body) | `http` | 3.14.5 |
| `httpx`, async | `AsyncClient.send` (used by `get`, `post`, `request`; includes reading the body) | `http` | 0.29.0 |
| `grpcio` | `grpc.insecure_channel`, `grpc.secure_channel`: the channel gets an interceptor that times each unary call until its reply (blocking, `with_call` and `future`) | `grpc` | 1.86.0 (Online Boutique recommendation service, Python 3.14) |

- The stack is taken when the call starts, so it holds the coroutine that awaited the call.
- A call made inside another hooked call (`AsyncConnection.execute` calls `AsyncCursor.execute`) is counted once.
- `db` series have an `operation` label: `SELECT orders`, the statement's first word and the table after `FROM`, `INTO` or `UPDATE`, never values. The first 50 different operations in a process get their own label, later ones `other`. `connect`, `close` and a query given as a `psycopg.sql` object have none.
- The SDK imports these libraries at start when they are installed; one that is missing is skipped. A version whose methods changed is skipped with `prioby: … not hooked: …`; the app runs on.
- Blocking clients (`psycopg` sync, `requests`, `urllib`, `httpx.Client`) are not hooked: the waiting thread is in the calling function, so the collector names them.
- gRPC is hooked although its calls block: `grpcio` sends from its own threads, and the collector does not time HTTP/2 connections (one connection carries many calls at once). Channels made before the SDK starts, `grpc.aio` and streaming calls are not timed.
- Fork: in a forked child (gunicorn, Celery prefork, `os.fork`) the SDK starts its own upload thread, so the child's data is sent with the child's `pid`.

## Count calls of your functions

```sh
PRIOBY_COUNT=list_products,Repo.save python -m prioby app.py
```

Sends `prioby_calls` with `calls` (exact count) and `call_time` (nanoseconds from the call until it returns or raises; for a coroutine, from its first step to its end), per stack: the function is the leaf, its callers above it. The startup line shows `count Repo.save list_products` among the hooks.

- A name matches a function's qualified name (`Repo.save`) or its plain name (`save`, every function of that name). Any function is reached: in `__main__`, nested, private, or already registered as a route.
- How: `sys.monitoring` (Python 3.12+) reports the start of every function once and is switched off for each one not listed, so after that only the listed functions cost anything. Python 3.11 prints `prioby: PRIOBY_COUNT needs Python 3.12 or newer` and counts nothing.

## Memory

`tracemalloc`, switched on for 0.2 s of every 10 s. The value is the live bytes of the objects allocated in that window. `tracemalloc` records every allocation and cannot sample: always on, it made allocation-heavy code 10–17× slower in the lab, so the SDK switches it on only for that window. If the app runs `tracemalloc` itself, the SDK leaves it on and reports what it traces.

## Self-check

```sh
cd sdk/python && python -m prioby   # prints "self-check ok"
```

It also runs small apps with the SDK on: one with a library that fails on import, one whose API changed, an unreachable server and its own `tracemalloc` (the app must run to the end and keep its `tracemalloc`), and one that forks, against a local test server (the child must send, with the token header and labels). A last app uses a fake `asyncpg` and `PRIOBY_COUNT` (functions of `__main__`, a method, one that raises) and checks the callers, `operation` labels, the `other` label past 50, and the call counts and time sent.
