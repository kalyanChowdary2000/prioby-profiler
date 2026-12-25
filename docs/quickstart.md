# Quick start: see your first slow function in 5 minutes

You need a Linux machine (or a Mac with Docker Desktop) with Docker and Compose, and a copy of this repository for the demo shop. Everything runs in containers and is removed at the end.

## 1. Start Prioby with a Parca server

```sh
git clone https://github.com/kalyanChowdary2000/prioby-profiler
cd prioby-profiler
git checkout "$(git describe --tags --abbrev=0)"     # the last release
echo COMPOSE_PROFILES=parca > deploy/.env
docker compose -f deploy/compose.yml up -d
```

This starts the collector, the Prioby page and a Parca server that stores the data. Then check:

```sh
docker compose -f deploy/compose.yml ps
```

`prioby` and `ui` show `healthy` within a minute. If `prioby` does not, run `docker compose -f deploy/compose.yml logs prioby`: a line starting with `FAIL` says what the host is missing ([troubleshooting](troubleshooting.md)).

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

The shop times itself: `curl localhost:9180/stats` shows its own call counts and milliseconds. Use them to check what Prioby shows.

## 3. Open the Prioby page

Wait one minute, then open **http://localhost:7171**. The Apps page lists `demo-shop` with its database and network calls and its disk flushes. Click it. The page opens on the shop's own code (Go's package `main`; the **Code** chips above the Functions table switch to another package or to all functions): `main.listProducts` waits about 30 ms per call on the database, and `main.saveReceiptSync` waits about 2 ms per disk flush.

![The demo shop on the Prioby page](img/ui-app.png)

## 4. Follow the call path

Click `main.listProducts`. Its panel opens: its calls and time per call over time, **Called from** (the handler) and **Calls into** (`database/sql`).

![main.listProducts: its history, callers and callees](img/ui-function.png)

For the whole picture, open **Flame graph** under the table, or **Explore** at the top with the profile **Waits on the database and other services** and the filter `container` is `demo-shop`.

![The network waits of one app as a flame graph](img/ui-explore.png)

Read the flame graph from the top down: each box is a function, its width is its share of the wait time, and the boxes below it are what it called. `main.listProducts` calls `database/sql` and the Postgres driver, which sends the query and waits for the answer: that is the database wait, named by your function. Click a box to zoom in and open its panel. The call to the shipping service shows under `main.getShippingQuote` on kernel 6.6 and newer. On older kernels it shows under Go's own HTTP client, which waits on a goroutine of its own ([support](support.md)). More on each page: [ui.md](ui.md).

## 5. Get the numbers in a terminal

The compare script prints the same tables (the one to use in CI). It needs Node 20.3 or newer and nothing else. The demo has one build, so let it run for six minutes and compare the last three with the three before:

```sh
node tools/compare/compare.mjs --container demo-shop --a 6m/3m --b 3m/now --match '^main\.'
```

It says that `demo-shop` did not get slower. Below that are the tables. Measured with the demo over ten minutes (the app's own timings in brackets):

| function | waits | ms per call |
|---|---|---|
| `main.listProducts` | database, 1,157 calls | 31.17 (31.4) |
| `main.saveReceiptSync` | disk flush, 1,153 calls | 2.01 (2.06) |

The same table also lists CPU per function (`main.scoreOrders` first). Comparing two builds of your own app is the same command with two versions: [compare.md](compare.md).

## Optional: press a button, watch Prioby catch it

The demo store has a checkout in four steps (a database query, a payment API call, an order written with `fsync`, some CPU) and a page with buttons that add load for 30 seconds: a traffic spike, a slow database, a payment burst, a disk-flush storm, a CPU burn.

```sh
docker compose -f deploy/demo-lab/compose.yml up -d --build
```

Open **http://localhost:9190**, press a button, then **Open demo-store in Prioby**. Set the time range to the last 5 or 15 minutes and turn on **Live**: the spike shows on the app's lines and peak times, and clicking `main.checkout` shows each step's time per call (with **Slow database**, `queryInventory` goes from about 20 ms to 250 ms). Remove it with `docker compose -f deploy/demo-lab/compose.yml down`.

## 6. Remove everything

```sh
docker compose -f deploy/demo/compose.yml down
docker compose -f deploy/compose.yml down
```

## Next

- Your own apps: they are already being watched, in containers and as systemd services. Look for them on the Apps page by name ([how apps are named](install.md#how-apps-are-named)).
- Install it on your servers, without a copy of the repository: [install.md](install.md).
- Async code and memory: [SDKs](sdk/README.md).
