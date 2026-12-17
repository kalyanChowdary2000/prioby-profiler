# The Prioby page

The Prioby page is where you read Prioby's data. For each app it lists the functions that waited on the database, other services and the disk, with calls and time per call. Click a function to see its call paths, who called it, what it called, and how it changed over time. Explore shows any profile in Parca as a chart and a flame graph. Compare checks two builds with a pass or fail gate. Two more pages list the apps that send SDK data and show whether each host's collector is healthy.

It is one small container. It only reads: Parca's HTTP query API, and each collector's status. Parca is the store; it is not changed. Parca still serves its own page on its port, but you do not need it.

## Open it

With the [quick start](quickstart.md) or [install](install.md) Compose file it already runs: **http://localhost:7171**. On Kubernetes: [kubernetes.md](kubernetes.md#4-the-prioby-page).

Pick the time range at the top right: 15 minutes to 7 days. It applies to every page. On any chart, **drag across it** to zoom into that stretch of time. A chip then shows the range picked; its × goes back to the list.

## Apps

At the top: what Prioby does, the install commands (Docker, your own Parca, Kubernetes, with a copy button), and four numbers for the time range: apps watched, time spent waiting, calls and flushes timed, and the app waiting longest. Below them, every container the Parca agent profiles in the time range, one row per build (the `version` label), the app that waited longest first. For each: its total time waiting (network and disk), its database and service calls with the average time per call, its disk flushes (`fsync`) with the time per flush, its CPU time and the hosts it ran on. Type in the filter box to find an app; click a row to open it. Prioby's and Parca's own containers are hidden; a checkbox shows them.

![Apps page](img/ui-apps.png)

No apps? The agent is not running, or it lacks the relabel rules that add the `container` label ([existing-parca.md](existing-parca.md)).

## One app

First, one line names the function that waited longest, with its total wait, calls and time per call (the top row of the biggest wait section). Then the app's totals: time waiting on databases and services, on disk flushes, CPU, and whether it sends SDK data. Click one to jump to its section. Then one section per kind of wait, then CPU, then what the app's SDK sent:

- **Waits on the database and other services (network)**: two charts (calls per second, time per call), then each function whose calls waited on a TCP reply, with calls, total wait and **time per call**. A function counts every wait that happened below it, so a handler shows the sum of the queries it made.
- **Disk flushes (fsync)**: the same for `fsync`; the count is exact.
- **CPU per function**: a chart and the CPU time and share of the app's CPU per function (sampled by the stock agent). With the collector's `-calls` for native code, also calls and CPU per call ([install.md](install.md)).
- **From the SDK**: async database and HTTP waits, and memory per function ([SDKs](sdk/README.md)).

Each table lists the functions with the most time first. The network and disk tables leave out the kernel frames at the bottom of each stack. The page opens on your own code when it can tell which it is: Go's `main` package, or a namespace named like the container (`cartservice` in `ob-cartservice`); a note says so, with **Show all functions**. **Only code in** lists the namespaces seen in the app (Go packages, .NET and Java namespaces), one click each. Or type a name or a regular expression in **Only functions matching**.

**Flame graph** under each table opens the call paths of that kind of wait for the app.

![One app: the waits per function](img/ui-app.png)

### One function

Click a function name. A panel opens under its row:

- its total, calls and time per call, and its source file and lines when the profile has them (the Go demo shop's do: `/src/main.go`, line 88);
- two charts: its calls in each slice of the time range, and its time per call in each slice. A step in the right chart is the moment it got slower;
- **Called from**: the functions that called it, with their share, calls and time per call;
- **Calls into**: what it spent its time in;
- **Open in Explore**: the whole profile with this function searched.

![One function: its history, callers and callees](img/ui-function.png)

The charts take 20 queries to Parca for each line (Parca cannot draw one function over time in one query). Measured on the lab: about half a second for an hour.

## Explore

Any profile type in Parca, filtered and split by any label. Use it when the app page does not answer the question: a time range that the tables average away, one host or one destination port, a profile type Prioby does not summarize (for example Go or Rust heap profiles that you send to Parca yourself).

1. **Profile**: what to look at. Prioby's types and the agent's:

| You want | Profile | Value |
|---|---|---|
| Waits on the database or another service | Waits on the database and other services (`prioby_net` `net_wait`) | time from sending a request to the last reply, per function |
| How many requests a function sent | Network calls (`prioby_net` `calls`) | count |
| Waits on the disk | Disk flush waits (`prioby_fsync` `fsync_wait`), Disk flushes (`calls`) | time, count |
| How often a function was called | Function calls (`prioby_calls`) | count (only with `-calls`) |
| Async waits seen by an SDK | Async waits (`prioby_async` `async_wait`), Async calls | time from starting the call to its end, under the function that started it |
| Memory seen by an SDK | Live memory (`prioby_memory` `inuse_space`), Memory allocated (`alloc_space`) | bytes |
| CPU | CPU (Parca agent) (`parca_agent` `samples`) | CPU time |
| On-CPU and off-CPU time | Off-CPU and on-CPU time (`parca_agent` `wallclock`) | time, when the agent sends it |

2. **Filters**: label, `is` / `is not` / `matches` / `does not match`, value. The value box suggests the values in the time range, largest first. The most useful labels:

| Label | Value |
|---|---|
| `container` | the container name (Docker), or the container name inside the pod (Kubernetes) |
| `version` | the app's build: Docker image label `org.opencontainers.image.version`, or pod label `app.kubernetes.io/version` |
| `namespace`, `pod` | Kubernetes only |
| `node` | the host |
| `comm` | the process name, as the kernel shows it (`java`, `python3`, `node`) |
| `dport` | `prioby_net` only: the port the request went to. 5432 is Postgres, 3306 MySQL, 6379 Redis, 443 HTTPS, 80 HTTP; your own services use their own ports |
| `kind` | `prioby_async` only: `db` or `http` |
| `service` | SDK data only: `PRIOBY_SERVICE` |

3. **Split the chart by**: one line per value of a label, for example `dport` to see each destination, or `version` to see a deploy.

Below the chart, for Prioby's wait types, the calls per second and time per call. Then the **flame graph**.

![Explore: the waits of one app, the flame graph, and the function clicked](img/ui-explore.png)

### Reading the flame graph

The root is at the top. Each box is a function, its width is its share of the total, and the boxes under it are the functions it called. The bottom of a stack is where the time went: the kernel's `tcp_sendmsg` for a request, `vfs_fsync_range` for a disk flush. Look upward from there for the first function that is yours: that is the function that waited.

- **Hover** a box: its value, its share of the total and of its caller, the time in itself, its file and lines.
- **Click** a box: it fills the width, and the panel of that function opens below (the same as on the app page). **Reset zoom** goes back.
- **Search**: text, or `/regex/`. Matching boxes are outlined, and the share they cover is shown (of the total, or of the zoomed view).
- **Table**: the functions with their total, share and the time in themselves, names in full.

Boxes under 0.1% of the total are merged into one "more" box per caller, to keep the page fast.

## Compare

Pick an app and two of its builds (versions). Every function gets its numbers for A and B and the change. A cell turns red when a function got slower by more than the threshold, and green when it got that much faster. The box at the top is the gate: **pass**, or **fail** with the functions that got worse. These are the numbers and the gate of [`compare.mjs`](compare.md), the command to run in CI, so the page and the pipeline agree.

Rows with fewer than 10 calls on a side are not judged; neither are functions without call counts, unless their share of the app's CPU rose. Set the threshold above your normal noise: in our end-to-end test the disk flushes of unchanged code moved from 1.63 to 1.98 ms per call (+21%), so a 20% gate named them next to the function that really got slower.

**Where the shares moved** at the bottom is a flame graph of build B, colored by the change from A: red where a function's share of the total grew, green where it shrank. Pick CPU, network waits, disk flushes or an SDK type above it. Hover a box for A → B.

![Compare: build 2.0 doubled the CPU of scoreOrders](img/ui-compare.png)

Only one version listed? Your builds need a version label: `org.opencontainers.image.version` on the container, or `app.kubernetes.io/version` on the pod ([compare.md](compare.md)). Widen the time range to cover both builds.

## SDK data

Apps that run a Prioby SDK: their service name, process, SDK version, async database and HTTP calls with time per call, and the kinds of memory they send. The table below it says what "memory" means in each language: live bytes (Node.js, Python, Ruby) or bytes allocated (Java, .NET).

## Hosts

For each collector, its own report:

- **Last write to Parca**: the collector writes only when it has seen a wait, so an idle host can be quiet for a while.
- **Write errors** are retried. **Windows waiting** are held while Parca cannot be reached, up to 5 minutes. **Windows dropped** means Parca was away longer than that.
- **Checks**: the start-up checks that `prioby -check` prints (kernel, BTF, capabilities, `uprobe_multi`).

Below that, when Parca last received data from each host, from the agent and from the collector.

The page finds collectors through `PRIOBY_STATUS`. The collector must run with `-metrics :9464` (the Compose file and the Kubernetes manifest do). A collector without `-metrics` is missing here, but its data still arrives in Parca.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `PARCA` | `http://localhost:7070` | the Parca server the page reads |
| `PRIOBY_STATUS` | none | the collectors' `-metrics` addresses, `host:port`, comma-separated. A name with several addresses (a Kubernetes headless Service) means all of them |
| `PRIOBY_TOKEN` | none | sent as a bearer token to Parca, for a proxy in front of it |
| `PORT` | `7171` | the page's port |

Without Docker: `PARCA=http://my-parca:7070 node ui/server.mjs` (Node 18 or newer, no packages).

The page has no login. Keep it on the machine (the Compose file binds it to `127.0.0.1`) or on a private network, or put an authenticating proxy in front of it. The same goes for Parca's port: it has no login either.
