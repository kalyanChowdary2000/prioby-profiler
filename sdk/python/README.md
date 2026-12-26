# prioby

The [Prioby](https://github.com/kalyanChowdary2000/prioby-profiler) SDK for Python 3.11 or newer. It shows which function of an asyncio app waits for each database query, Redis command, HTTP request and gRPC call, how often and how long. It sends that to your Parca server. No dependencies, and no code changes.

You need a Parca server and the Prioby page, where you look at the data: [how to install them](https://github.com/kalyanChowdary2000/prioby-profiler#install). An app shows up there about 10 seconds after its first calls.

The package is not on PyPI yet; install it from a checkout of the repository:

```sh
pip install ./sdk/python

export PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://<parca-host>:7070 PRIOBY_SERVICE=my-app
prioby-run uvicorn main:app --workers 4
```

After `prioby-run` comes the start command that you have: gunicorn, celery, rq or `python app.py` too.

The app prints one line when the SDK is on: `prioby: sdk … on, sending to …`. Without `PRIOBY_SDK_ENABLED=1` it does nothing. If it cannot send, one line in the app's log says what to change, and the app runs on.

It times asyncpg, psycopg 3 (async), aiomysql, SQLAlchemy's async engine, redis.asyncio, Motor and PyMongo's async API, aiohttp, httpx, grpcio and grpc.aio, in worker processes too. An app that only blocks (psycopg2, requests) does not need it: Prioby's collector names those waits without an SDK.

Settings, supported versions and cost: [guide](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/sdk/python.md).
