# Prioby SDK: Python

Names the coroutine that started each `asyncpg` call and `aiohttp` request (`prioby_async`), and reports live memory by allocation stack (`prioby_memory`). Standard library only: [`sdk/python/prioby/`](../../sdk/python/prioby/). Python 3.11 or newer.

```sh
PYTHONPATH=/path/to/sdk/python PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 python -m prioby app.py
```

Or add `import prioby` to the app's `sitecustomize`.

- Async: wraps `asyncpg.connect` and the `Connection` query methods (`fetch`, `fetchrow`, `fetchval`, `execute`, `executemany`, `close`), and `aiohttp` `ClientSession._request` and `ClientResponse.read`. The stack is taken when the wrapper starts, so it holds the coroutine that awaited the call.
- Memory: `tracemalloc`, switched on for 0.2 s of every 10 s. The value is the live bytes of objects allocated in that window. `tracemalloc` records every allocation; always on, it made allocation-heavy code 10–17× slower (NOTES "P14").
- Cost in the lab: −19% to −25% requests (two runs) on an app where every seventh request allocates 10,000 strings, and the app is limited by the GIL. Async hooks alone: −5%.
- The blocking `psycopg` and `urllib` calls are not hooked: the collector names them.

Self-check: `python -m prioby` (no arguments) prints `self-check ok`.
