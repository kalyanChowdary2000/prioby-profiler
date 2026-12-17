# Quick start: see your first slow function in 5 minutes

You need a Linux machine (or a Mac with Docker Desktop) with Docker and Compose, and a copy of this repository. Everything runs in containers and is removed at the end.

## 1. Start Prioby with a Parca server

```sh
git clone https://github.com/kalyanChowdary2000/prioby-profiler
cd prioby-profiler
docker compose -f deploy/compose.yml --profile parca up -d
```

The first run builds the collector image (a few minutes). Then check:

```sh
docker compose -f deploy/compose.yml ps
```

`prioby` and `ui` show `healthy` within a minute. If it does not, run `docker compose -f deploy/compose.yml logs prioby`: a line starting with `FAIL` says what the host is missing ([troubleshooting](troubleshooting.md)).

## 2. Start the demo shop

A small Go web shop with four known slow spots, plus a database, a slow shipping service and a load generator:

```sh
docker compose -f deploy/demo/compose.yml up -d --build
```

| Request | Function | What makes it slow |
|---|---|---|
| `GET /db` | `main.listProducts` | a database query that waits 30 ms |
| `GET /net` | `main.getShippingQuote` | a shipping service that answers after 60 ms |
| `POST /disk` | `main.saveReceiptSync` | writing a file and flushing it to disk (`fsync`) |
| `GET /cpu` | `main.scoreOrders` | about 10 ms of computing |

The shop times itself: `curl localhost:9180/stats` shows its own call counts and milliseconds. Use them to check what Parca shows.

## 3. Open the Prioby page

Wait one minute, then open **http://localhost:7171**. The Apps page lists `demo-shop` with its database and network calls and its disk flushes. Click it. Type `^main\.` in **Only functions matching** to keep only the shop's own functions: `main.listProducts` waits about 30 ms per call on the database, and `main.saveReceiptSync` waits about 2 ms per disk flush. More on each page: [ui.md](ui.md).

![The demo shop on the Prioby page](img/ui-app.png)

## 4. Look in Parca

**flame graph ↗** on a row opens the function's flame graph in Parca. Or open these links. Each one opens the Parca page with the profile type and the filter `container = demo-shop` already set; drag across the chart to pick a time range, and the flame graph of that range appears below it.

- **Database and network waits**: http://localhost:7070/?expression_a=prioby_net%3Anet_wait%3Ananoseconds%3Acalls%3Acount%3Adelta%7Bcontainer%3D%22demo-shop%22%7D
- **Disk flushes**: http://localhost:7070/?expression_a=prioby_fsync%3Afsync_wait%3Ananoseconds%3Acalls%3Acount%3Adelta%7Bcontainer%3D%22demo-shop%22%7D
- **CPU**: http://localhost:7070/?expression_a=parca_agent%3Asamples%3Acount%3Acpu%3Ananoseconds%3Adelta%7Bcontainer%3D%22demo-shop%22%7D

![Network waits of the demo shop in Parca: main.listProducts under the database call](img/parca-demo-net.png)

Read the flame graph from the top down: each bar is a function, its width is its share of the wait time, and the bars below it are what it called. On the right, `main.listProducts` calls `database/sql` and the Postgres driver, which sends the query and waits for the answer: that is the database wait, named by your function. On the left, the call to the shipping service waits inside Go's HTTP client, which runs on its own goroutine: Prioby times it but cannot tie it to `getShippingQuote` (a known limit for Go, see [support](support.md)).

## 5. Get the numbers in a terminal

The compare script prints the same tables (the one to use in CI). It needs Node 18 or newer and nothing else:

```sh
node tools/compare/compare.mjs --container demo-shop --a version=1.0 --b version=1.0 --since 10m --match '^main\.'
```

Measured with the demo (the app's own timings in brackets):

| function | waits | ms per call |
|---|---|---|
| `main.listProducts` | database, 1,157 calls | 31.17 (31.4) |
| `main.saveReceiptSync` | disk flush, 1,153 calls | 2.01 (2.06) |

The same table also lists CPU per function (`main.scoreOrders` first). Comparing two builds of your own app is the same command with two versions: [compare.md](compare.md).

## 6. Remove everything

```sh
docker compose -f deploy/demo/compose.yml down
docker compose -f deploy/compose.yml --profile parca down
```

## Next

- Your own apps: they are already being watched; filter on their container name. Label their builds with `org.opencontainers.image.version` to compare versions ([install](install.md)).
- Send to a Parca server you keep: [install.md](install.md).
- Async code and memory: [SDKs](sdk/README.md).
