# Prioby SDK: Python

Shows which function of your app waits for each async database query, Redis command, HTTP request and gRPC call, how often and how long (`prioby_async`). If you ask for it, it also counts the calls of your own functions (`prioby_calls`) and shows which functions allocate memory (`prioby_memory`). No change to your code and no dependencies: [`sdk/python/prioby/`](../../sdk/python/prioby/). Python 3.11 or newer.

**Do you need it?** Yes if the app is asynchronous: FastAPI, Starlette, aiohttp, Tornado, SQLAlchemy's async engine, `async` views in Django or Flask, any `asyncio` program. Also yes for gRPC clients. No if the app only blocks (`psycopg2`, `requests`, `redis.Redis`, Django's ORM): the collector names those waits without an SDK.

## Turn it on

Three things go into the app's image: the package, `prioby-run` in front of the start command, and three variables.

```dockerfile
COPY prioby-sdk /opt/prioby
RUN pip install /opt/prioby
ENV PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 PRIOBY_SERVICE=shop
CMD ["prioby-run", "uvicorn", "main:app", "--host", "0.0.0.0", "--workers", "4"]
```

1. `prioby-sdk` is the folder `sdk/python` of this repository. Copy it next to your Dockerfile: `mkdir -p prioby-sdk && cp -R prioby-profiler/sdk/python/. prioby-sdk`. The package is not on PyPI yet, so `pip install prioby` does not find it.
2. `prioby-run` goes in front of the start command that you have. The command itself stays as it is.
3. `PRIOBY_SERVER` is the address of your Parca server as the app's container reaches it: [which one](README.md#reaching-the-parca-server). `PRIOBY_SERVICE` is your own name for the app.

Start the app and look for this line in its log:

```
prioby: sdk 1.5.0 on, sending to http://parca:7070; hooks: asyncpg, httpx, redis; memory: off
```

`hooks` lists the installed libraries that it can time. The line comes once, however many worker processes there are.

With Compose or Kubernetes, `prioby-run` goes in front of the command there, and the three variables can be in `environment:` or [`env:`](README.md#kubernetes) instead of the image.

Use the app a little. After 10 seconds its waits are on the Prioby page: open the app on **Apps**, or add `#/sdk` to the page's address for a list of all apps that send SDK data.

**Every other start command** works the same way: `prioby-run gunicorn …`, `prioby-run celery …`, `prioby-run rq worker`, `prioby-run python -m shop.worker`, `prioby-run python app.py`, `prioby-run ./start.sh`. Worker processes load the SDK too. Tested with several workers each: uvicorn, gunicorn (also `--preload`), hypercorn, granian, Celery (prefork, threads, solo), RQ and `multiprocessing`. With `opentelemetry-instrument`, `ddtrace-run` or `newrelic-admin run-program`, put `prioby-run` before or after it.

**If you cannot change the start command,** set this instead. Every Python process with this environment then loads the SDK, and `pip install` is not needed:

```dockerfile
ENV PYTHONPATH=/opt/prioby/prioby/autoload
```

If there is a `PYTHONPATH` already, put this folder first: `/opt/prioby/prioby/autoload:/app/src`.

**Inside the app,** `import prioby` as its first line does the same for that process and the processes that it forks. The startup line then comes from each process that runs this line.

### If something is wrong

The app runs on, whatever happens to the SDK. One line in its log, starting with `prioby:`, says what to change. For the server's address it comes 10 to 20 seconds after the start, also when the app has made no call yet, and again once a minute.

| The log says | Meaning |
|---|---|
| no `prioby:` line at all | The SDK was not loaded: `prioby-run` is not in front of the command that runs |
| `off: PRIOBY_SDK_ENABLED is not set to 1` | Set the variable where the app starts |
| `… Name or service not known (set PRIOBY_SERVER to an address that this process can reach)` | The name `parca` exists only in the Compose network of Prioby: [which address](README.md#reaching-the-parca-server) |
| `… Connection refused (in a container this is the container itself, not its host)` | `PRIOBY_SERVER` is `localhost`: the same |
| `… timed out`, or `… no answer in 2 s at exit, …` | Nothing answers at this address: a firewall, or another host's address |
| `… (PRIOBY_SERVER must be the address of Parca itself, not of a login or the Prioby page)` | Port 7171 is the page; Parca's is 7070 |
| `… HTTP Error 401: Unauthorized (is PRIOBY_TOKEN right?)` | The proxy in front of Parca wants the token of the [secure setup](../install.md#protect-parca) |
| `… CERTIFICATE_VERIFY_FAILED … (a private CA goes into SSL_CERT_FILE)` | [HTTPS with a private CA](#https-with-a-private-ca) |
| `… WRONG_VERSION_NUMBER … (does this port speak https?)` | `https://` in `PRIOBY_SERVER`, and a server that speaks `http://` |
| `… has no …: not timed`, or `… not hooked, its calls are not timed: …` | The SDK does not know this version of the library. The rest is timed |

The SDK sends from a thread of its own, and a process that has a thread forks under two rules:

- **Tests that turn warnings into errors** (`python -W error`, pytest's `filterwarnings = error`): Python 3.12 and newer warn at such a fork, so `os.fork()` raises there. Leave `PRIOBY_SDK_ENABLED` unset for these runs.
- **On a Mac,** macOS kills a forked process that asks the system for something, for its proxies for example, as `httpx` does. Start gunicorn or a job queue with `OBJC_DISABLE_INITIALIZE_FORK_SAFETY=YES` there. Linux has no such rule.

## What it times

| Library | What | `operation` | Tested versions |
|---|---|---|---|
| `asyncpg` | connect, close, every query method, prepared statements, cursors, `COPY`, the wait for a free connection of its pool | `SELECT orders`, `BEGIN`, `COPY`, `pool wait` | 0.29.0, 0.32.0 |
| `psycopg` 3, async | connect, queries, transactions, server-side cursors, `COPY`, pipelines, the wait for a free connection of `psycopg_pool` | the same | 3.1.18, 3.3.11 |
| `aiomysql` | connect, queries, `callproc`, transactions, `ping`, the rows of an `SSCursor`, the wait for a free connection of its pool | the same, `CALL` | 0.2.0, 0.3.2 (MariaDB 11) |
| SQLAlchemy's async engine, `databases` | every call, through the driver above, and the wait for a free connection of its pool | the same | 2.0.25, 2.1.10; 0.9.0 |
| `redis.asyncio` | every command, pipelines, `RedisCluster` | `GET`; none for a pipeline | 4.6.0, 8.2.1 |
| `motor`, PyMongo's async API | the methods of a collection, each batch of a cursor | `orders.find_one` | 3.3.2, 3.7.1; 4.20.3 (MongoDB 7) |
| `aiohttp` client | the request until its headers, then `read()`, `json()` or `text()` | – | 3.9.5, 3.14.5 |
| `httpx.AsyncClient` | the request and its body | – | 0.25.2, 0.29.0 |
| `grpcio`, `grpc.aio` | unary calls, until the reply | – | 1.60.1, 1.86.1 |

`operation` is the first word of the statement and its table, never a value ([the rule](spec.md#5-labels)). The first 50 different ones in a process get their own label, later ones are `other`. Connects and closes have none.

**Not timed:**

- Blocking clients: the collector names those. An app may use both.
- Bodies that you read in pieces (`httpx` `stream()`, `aiohttp` `content`) and gRPC streams. Their first part, until the headers, is timed for HTTP.
- Waits for news, on purpose: `LISTEN`, `notifies()`, Redis pub/sub.
- `asyncio.sleep`, and the app's own locks, semaphores and queues.
- `asyncmy` (its classes are compiled) and code in sub-interpreters (`InterpreterPoolExecutor`): the log says so. MongoDB's `db.command`, and other drivers, for example for Kafka or RabbitMQ.
- gRPC channels of `grpcio` that were made before the SDK was loaded. `prioby-run` loads it first.

## How to read the numbers

- **The function** is the innermost one of your own code that waited for the call. If it ran in a task (`create_task`, `gather`, `TaskGroup`), the function that started the task comes above it, then the callers of that one, up to the endpoint. In the same way it shows sync code that has a call made by an event loop in another thread and waits for it: `asyncio.run_coroutine_threadsafe`, `async_to_sync` (Django), `anyio.from_thread.run`.
- **The time** runs from the call until your function can go on. While a calculation blocks the event loop, no function can go on, so all waits of that moment get longer. The CPU view shows the function that blocks.
- **`pool wait`:** all connections of the pool were in use. Make the pool larger, or give connections back sooner.
- **Calls and time of an operation are exact.** Their split between functions is exact up to 100 calls a second in a process. Above that the SDK takes about 100 stacks a second and shares out the rest, so the split is an estimate, and closer for a longer time range. In a simulation with 1,000 calls a second, a function with 4% of the time was within 35% of its true time for a range of 10 seconds, 14% for a minute and 6% for 5 minutes (9 of 10 ranges).
- **asyncpg's pool** sends a statement of its own (`SELECT`) each time a connection comes back to it, so a function that calls `pool.fetch` once shows two calls. Per operation they are apart.
- **Slow calls count for themselves.** They are the likeliest to get a stack: 6 calls of 0.4 s among 3,000 fast ones a second showed as 6 calls and 2.4 s in 10 of 10 runs.
- **`[not unwound]`** is the time of calls that no stack stands for, and of calls that the app threw away while they waited.
- **What is sent when:** every 10 seconds, and at exit the rest (2 seconds at most). Once a server has let 2 seconds pass without an answer, a process and those forked from it end without sending their last calls until it answers again, which they notice within about a second: a queue that forks a process for each job (RQ, Celery with `--max-tasks-per-child=1`) is held up once, not with every job, and so is gunicorn when `--max-requests` replaces its workers. Processes that are started anew for each job (`multiprocessing` with `spawn`, cron) do not know of each other: each waits its 2 seconds. A process that is ended by a signal which it does not handle loses its last 10 seconds: a script that `docker stop` ends, or an idle Celery child when its worker stops.

## Count calls of your functions

```sh
PRIOBY_COUNT=list_products,Repo.save prioby-run python app.py
```

Sends `prioby_calls`: how often each function ran and how long it took, exact, with its callers. For a coroutine the time runs from its first step to its end. A name is a function's plain name (`save`: every function of that name) or its qualified name (`Repo.save`). Any function is found, nested and private ones too. The startup line shows `count Repo.save list_products` among the hooks.

Needs Python 3.12 or newer (`sys.monitoring`). Only the functions that you list cost anything.

## Memory

```sh
PRIOBY_MEMORY=1 prioby-run python app.py
```

Shows which functions allocate memory that stays: Python's `tracemalloc` runs for 0.2 s of every 10 s, and the bytes that were allocated in that time and are still there at its end are sent with their stacks (`prioby_memory`, `window_inuse_space`). It is not the memory that the process holds: a service that uses 500 MB can show a few KB.

It is off by default because `tracemalloc` slows down every allocation while it runs ([cost](#cost)). If the app uses `tracemalloc` itself, the SDK leaves it on.

## HTTPS with a private CA

With `PRIOBY_SERVER=https://…` the SDK checks the certificate against the system's CA list. If a private CA signed it (the secure Parca setup's own CA, for example), add that CA to the list:

```dockerfile
COPY ca.pem /opt/prioby/ca.pem
RUN cat /etc/ssl/certs/ca-certificates.crt /opt/prioby/ca.pem > /opt/prioby/ca-bundle.pem
ENV SSL_CERT_FILE=/opt/prioby/ca-bundle.pem
```

`SSL_CERT_FILE` replaces the list for the whole process, so the bundle keeps the public CAs for the app's own calls.

## Cost

Measured with Python 3.12 and 3.14 on a Mac (Apple M5 Pro), as CPU time:

| What | Cost |
|---|---|
| A timed call | 0.6 to 0.7 µs. 12 µs when the SDK sees the text of its statement for the first time (it remembers 1,000 texts) |
| A stack, at most 100 a second | 5 to 9 µs in a small test, 33 µs in the FastAPI app below |
| A task that your code starts | 0.5 to 0.9 µs |
| An upload, every 10 seconds, in a thread of its own | 1 ms with 30 different stacks, 50 ms with 1,000 |
| A function in `PRIOBY_COUNT` | 0.6 µs a call; functions that you do not list cost nothing |
| The start | 10 ms and 3 MB of memory; `prioby-run` starts Python twice, 30 ms more. The first upload loads TLS: 30 ms and 7 MB |

**A whole app:** a FastAPI endpoint with two SQLAlchemy queries on asyncpg (6 timed calls and 4 tasks a request, a real Postgres) took 6% more CPU instructions a request at 400 requests a second and 10% more at 100 (medians of 5 and 3 runs, SDK off and on in turns). Its CPU time and latency did not differ more than two runs without the SDK do. Memory stays flat: 232,000 requests in 70 seconds, each with new statement texts and cancelled calls, left the process at 26 MB.

**With `PRIOBY_MEMORY=1`,** an asyncio app that runs flat out lost 1 to 2.5% of its requests: in the 0.2 s it did 6 to 52% of the usual number. Code that allocates 30,000 objects in one go held the event loop for 0.2 s then.

## Self-check

```sh
cd sdk/python && python -m prioby
```

It prints `self-check ok`, and needs no packages and no network. It checks the labels and the encoder, then starts small apps with stand-ins for all libraries above and a stand-in for Parca: every call must arrive once, under the function that made it, from forked and spawned processes too, and the app must run to its end when the server is wrong, slow or not there.
