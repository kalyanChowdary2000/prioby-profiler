# Quick start: see your first slow function in 5 minutes

You need a Linux machine (or a Mac with Docker Desktop) with Docker Engine 25 or newer (`docker version`) and Compose, and a copy of this repository for the demo shop. Everything runs in containers and is removed at the end, except the images. On Debian, and on Ubuntu with a kernel from before February 2026, make [one setting](install.md#before-you-start) first.

## 1. Start Prioby with a Parca server

```sh
git clone https://github.com/kalyanChowdary2000/prioby-profiler
cd prioby-profiler
git checkout "$(git describe --tags --abbrev=0)"
echo COMPOSE_PROFILES=parca > deploy/.env
docker compose -f deploy/compose.yml up -d
```

`git checkout` takes the last release. The last command starts the collector, the Prioby page and a Parca server that stores the data. Then check:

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

The shop times itself: `curl localhost:9180/stats` shows how often it called each function and the milliseconds in all. Divide the two and compare with Prioby.

## 3. Open the Prioby page

Wait one minute, then open **http://localhost:7171**. The Apps page lists `demo-shop` with its database and network calls and its disk flushes. Click it. **Functions** opens on the shop's own code (the chip **your code**; **all functions** shows the rest): `main.listProducts` waits about 30 ms per call on the database, and `main.saveReceiptSync` a few milliseconds per disk flush, depending on your disk.

![The demo shop on the Prioby page](img/ui-app.png)

This picture was taken with the optional kinds of wait on, so it has more columns than your page, and the table **Requests to this app** ([turn it on](#optional-start-from-an-endpoint)).

## 4. Follow the call path

Click `main.listProducts`. Its panel opens under the row: where its time went, **Its steps** (`database/sql`, about 30 ms per call) and **Called by** (the handler of `GET /db`). Click a step to go down, a caller to go up. **open ↗** beside a function opens its own page, with the time per destination (Postgres :5432) and its slowest calls.

![main.listProducts: where its time went, its steps and who called it](img/ui-function.png)

For every call path at once, scroll down to **Flame graphs** and open the one for **Network**. The picture shows such a graph in Explore, which draws any profile with any filter: put `#/explore` at the end of the page's address ([more](ui.md#explore-explore-not-in-the-menu)).

![The network waits of one app as a flame graph](img/ui-explore.png)

Read a flame graph from the top down: each box is a function, its width is its share of the wait time, and the boxes below it are what it called. `main.listProducts` calls `database/sql` and the Postgres driver, which sends the query and waits for the answer: that is the database wait, named by your function. Click a box to zoom in. The call to the shipping service shows under `main.getShippingQuote` on kernel 6.6 and newer. On older kernels it shows under Go's own HTTP client, which waits on a goroutine of its own ([support](support.md)). More on each page: [ui.md](ui.md).

## 5. Get the numbers in a terminal

The compare script prints the same tables (the one to use in CI). It needs Node 20.3 or newer and nothing else. The demo has one build, so let it run for six minutes and compare the last three with the three before:

```sh
node tools/compare/compare.mjs --container demo-shop --a 6m/3m --b 3m/now --match '^main\.'
```

It says that `demo-shop` did not get slower. Below that are the tables: the CPU per function, then the waits on the network and the disk. Compare their time per call with the shop's own clock (`curl localhost:9180/stats`). In the [end-to-end test](../tests/e2e/README.md) of this release:

| Function | Waits on | Prioby, ms per call | The shop's own clock |
|---|---|---|---|
| `main.listProducts` | the database | 30.38 | 30.67 |
| `main.saveReceiptSync` | a disk flush | 8.39 | 8.45 |

Comparing two builds of your own app is the same command with two versions: [compare.md](compare.md).

## Optional: start from an endpoint

For "this page is slow", let Prioby list the endpoints of every app with their times. It is off by default because it adds a little work to every request:

```sh
echo PRIOBY_IN=true >> deploy/.env
docker compose -f deploy/compose.yml up -d
```

A minute later the shop's page has the table **Requests to this app**: `GET /net` takes 60 to 70 ms. The function that handles it is in **Functions** (`main.main.func5`); click it, and **Its steps** names the reason: `main.getShippingQuote`, which spends nearly all of that time waiting on the network. It works the same for your own apps, for plain HTTP/1.x ([more](how-to-use.md#7-find-the-slow-function)).

## Optional: press a button, watch Prioby catch it

The demo store has a checkout in four steps (a database query, a payment API call, an order written with `fsync`, some CPU) and a page with buttons that add load for 30 seconds: a traffic spike, a slow database, a payment burst, a disk-flush storm, a CPU burn.

```sh
docker compose -f deploy/demo-lab/compose.yml up -d --build
```

Open **http://localhost:9190**, press a button, then **Open demo-store in Prioby**. Set the time range to the last 5 or 15 minutes and turn on **Live**: the spike shows on the app's lines and peak times, and clicking `main.checkout` shows each step's time per call. With **Slow database**, a call of `queryInventory` takes 250 ms instead of about 20: the chart of its time per call shows the jump, the table only the average over the time range. Remove it with `docker compose -f deploy/demo-lab/compose.yml down -v`.

## 6. Remove everything

```sh
docker compose -f deploy/demo/compose.yml down -v
docker compose -f deploy/compose.yml down
```

## Next

- Your own apps are already being watched. Containers are on the Apps page by name; for systemd services, tick **Show services of the host** ([how apps are named](install.md#how-apps-are-named)).
- Where to look first in a slow app: [find the slow function](how-to-use.md#7-find-the-slow-function).
- Install it on your servers, without a copy of the repository: [install.md](install.md).
- Async code and memory: [SDKs](sdk/README.md).
