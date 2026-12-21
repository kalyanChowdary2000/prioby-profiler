# Prioby SDK: Python

Names the coroutine that started each async database query, Redis command and HTTP request (`prioby_async`), reports memory by allocation stack if you switch it on (`prioby_memory`), and, if you ask, counts calls of your own functions exactly (`prioby_calls`, Python 3.12+). Standard library only: [`sdk/python/prioby/`](../../sdk/python/prioby/). Python 3.11 or newer, Linux. Settings, memory and cost for all languages: [README](README.md).

## Turn it on

Make the `prioby` package importable: `pip install prioby` from PyPI once the release is published there, `pip install ./sdk/python` from this repository (both also install the `prioby-run` command), or put the folder `sdk/python` on `PYTHONPATH`. Then pick one way to load it. Always also set `PRIOBY_SDK_ENABLED=1` and `PRIOBY_SERVER` (it must be reachable from the app: [README](README.md#reaching-the-parca-server)).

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

- The activation line needs the file in the image: `python -m prioby` stops with `No module named prioby` when the package is not installed. Set it in the Dockerfile, next to the `COPY` of the SDK (as below), not in deployment settings shared with images that lack the file. `PRIOBY_SDK_ENABLED` switches the SDK off only when the file is there.

Dockerfile:

```dockerfile
COPY sdk/python /opt/prioby
RUN pip install --no-cache-dir /opt/prioby
ENV PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 PRIOBY_SERVICE=shop
CMD ["prioby-run", "-m", "gunicorn", "-w", "4", "-b", "0.0.0.0:8000", "app:app"]
```

Look for this line in the app's log:

```
prioby: sdk 1.1.0 on, sending to http://parca:7070; hooks: asyncpg, psycopg, aiohttp, httpx, redis; memory: off
```

## What it hooks

| Library | Hooked | Kind | Tested |
|---|---|---|---|
| `asyncpg` | `connect`; `Connection.fetch`, `fetchrow`, `fetchval`, `execute`, `executemany`, `close` | `db` | 0.32.0 |
| `psycopg` 3, async | `AsyncConnection.connect`, `AsyncConnection.execute`; `AsyncCursor.execute`, `executemany` | `db` | 3.3.10 |
| `aiomysql` | `Cursor.execute`, `executemany` (every cursor class inherits them; an `executemany` that loops over `execute` is counted once) | `db` | 0.3.2 against MariaDB 11; a fake of its shape in the self-check |
| `motor` (MongoDB) | `AsyncIOMotorCollection` `find_one`, `find_one_and_*`, `insert_*`, `update_*`, `replace_one`, `delete_*`, `count_documents`, `estimated_document_count`, `distinct`, `bulk_write`, index and `drop`/`rename` calls (each returns a future: timed until it is done, `operation` `orders.find_one`); a cursor's `to_list` and each batch an `async for` fetches (no `operation`) | `db` | 3.7.1 against MongoDB 7; a fake of its shape in the self-check |
| `aiohttp` | `ClientSession._request` (until the headers) is the call; `ClientResponse.read` (the body) adds its time to it without counting another call | `http` | 3.14.5 |
| `httpx`, async | `AsyncClient.send` (used by `get`, `post`, `request`; includes reading the body) | `http` | 0.29.0 |
| `redis` (redis-py), `redis.asyncio` | `Redis.execute_command` (every command method, and the connect it may do), `Pipeline.execute` | `db` | 8.2.1 |
| `grpcio` | `grpc.insecure_channel`, `grpc.secure_channel`: the channel gets an interceptor that times each unary call until its reply (blocking, `with_call` and `future`) | `grpc` | 1.86.0 (Online Boutique recommendation service, Python 3.14) |
| `grpc.aio` | every unary call (`UnaryUnaryMultiCallable.__call__`, on any channel, made before the SDK started too): the stack is taken at the call, the time runs until the call is done. Not an interceptor: `grpc.aio` runs those in another task, where the caller's stack is gone | `grpc` | grpcio 1.86.1 with an in-process `grpc.aio` server (Python 3.12); a fake of its shape in the self-check |

- The stack is taken when the call starts, so it holds the coroutine that awaited the call.
- A call made inside another hooked call (`AsyncConnection.execute` calls `AsyncCursor.execute`) is counted once.
- `db` series have an `operation` label: `SELECT orders`, the statement's first word and the table after `FROM`, `INTO` or `UPDATE`, never values; for Redis the command, `GET`, never keys or values. The first 50 different operations in a process get their own label, later ones `other`. `connect`, `close`, a Redis pipeline and a query given as a `psycopg.sql` object have none.
- The SDK imports these libraries at start when they are installed; one that is missing is skipped. A version whose methods changed is skipped with `prioby: … not hooked: …`; the app runs on.
- Blocking clients (`psycopg` sync, `redis.Redis` sync, `requests`, `urllib`, `httpx.Client`) are not hooked: the waiting thread is in the calling function, so the collector names them. SQLAlchemy's async engine runs on `asyncpg` or `psycopg` async, so its queries are timed there.
- Not hooked: `redis.asyncio.RedisCluster`, PyMongo's own async API (`pymongo.AsyncMongoClient`), `asyncmy` (its classes are compiled with Cython and cannot be changed; wrapping each connection in a proxy object would change what the app gets back).
- gRPC is hooked although its calls block: `grpcio` sends from its own threads, and the collector does not time HTTP/2 connections (one connection carries many calls at once). Channels made before the SDK starts and streaming calls are not timed; `grpc.aio` unary calls are, on every channel.
- Fork: in a forked child (gunicorn, Celery prefork, `os.fork`) the SDK starts its own upload thread, so the child's data is sent with the child's `pid`.
- Exit: when Python exits normally (the end of the script, `sys.exit`, a gunicorn worker stopping), the SDK sends what it collected since the last upload, waiting at most 2 s. A process killed by a signal it does not handle, or ended with `os._exit`, loses that last part (up to `PRIOBY_FLUSH` seconds).

## Count calls of your functions

```sh
PRIOBY_COUNT=list_products,Repo.save python -m prioby app.py
```

Sends `prioby_calls` with `calls` (exact count) and `call_time` (nanoseconds from the call until it returns or raises; for a coroutine, from its first step to its end), per stack: the function is the leaf, its callers above it. The startup line shows `count Repo.save list_products` among the hooks.

- A name matches a function's qualified name (`Repo.save`) or its plain name (`save`, every function of that name). Any function is reached: in `__main__`, nested, private, or already registered as a route.
- How: `sys.monitoring` (Python 3.12+) reports the start of every function once and is switched off for each one not listed, so after that only the listed functions cost anything. Python 3.11 prints `prioby: PRIOBY_COUNT needs Python 3.12 or newer` and counts nothing.

## Memory

Off unless `PRIOBY_MEMORY=1`: it cost 19–28% of requests in the lab ([README](README.md#cost-measured-in-the-lab)); the async hooks alone cost about 5%. The startup line ends with `memory: on` or `memory: off`.

`tracemalloc`, switched on for 0.2 s of every 10 s. The value is the bytes of the objects allocated in that window that are still alive at its end, by allocation stack: which functions allocate memory that stays, not how much memory the process holds (a service using 500 MB can show a few KB). It is sent as the sample type `window_inuse_space` (not `inuse_space`), so it is not mistaken for memory in use. `tracemalloc` records every allocation and cannot sample: always on, it made allocation-heavy code 10–17× slower in the lab, so the SDK switches it on only for that window. If the app runs `tracemalloc` itself, the SDK leaves it on and reports what it traces. The SDK takes its snapshot at the end of the window and switches `tracemalloc` off before it uploads, so a slow or unreachable server does not keep it on.

## HTTPS with a private CA

With `PRIOBY_SERVER=https://…` the SDK checks the server's certificate against the system's CA certificates (OpenSSL, through `ssl`). If a private CA signed it (the secure Parca setup's own CA, for example), point `SSL_CERT_FILE` at a PEM file holding that CA:

```dockerfile
COPY ca.pem /opt/prioby/ca.pem
RUN cat /etc/ssl/certs/ca-certificates.crt /opt/prioby/ca.pem > /opt/prioby/ca-bundle.pem
ENV SSL_CERT_FILE=/opt/prioby/ca-bundle.pem
```

`SSL_CERT_FILE` replaces the system list for the whole process, so the bundle above keeps the public CAs for the app's own HTTPS calls. An untrusted certificate shows as `prioby: writeraw: <urlopen error [SSL: CERTIFICATE_VERIFY_FAILED] certificate verify failed: self-signed certificate …>`.

## Self-check

```sh
cd sdk/python && python -m prioby   # prints "self-check ok"
```

It also runs small apps with the SDK on: one with a library that fails on import, one whose API changed, an unreachable server given as `host:port/` and its own `tracemalloc` (the app must run to the end and keep its `tracemalloc`), one with `PRIOBY_FLUSH=x` (a warning, then 10 s), one whose server accepts and never answers with `PRIOBY_MEMORY=1` (`tracemalloc` must be off while the upload waits), and one that forks with `PRIOBY_MEMORY=1`, against a local test server (the child must send, with the token header and labels, and `window_inuse_space` must arrive). A last app uses fake `asyncpg`, `psycopg`, `aiomysql`, `motor` (futures, `to_list`, `async for`), `redis.asyncio`, `aiohttp`, `httpx`, `grpcio` and `grpc.aio` and `PRIOBY_COUNT` (functions of `__main__`, a method, one that raises), with uploads every 60 s, so everything comes from the last upload at exit; it checks each hook's caller and call count (one call for an `aiohttp` request and its body), the `operation` labels, the `other` label past 50, the call counts and time sent, and that no memory is sent by default.
