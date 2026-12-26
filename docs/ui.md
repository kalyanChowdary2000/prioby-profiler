# The Prioby page

The Prioby page is where you read Prioby's data. For each app it lists the functions that waited on the database, other services and the disk, with calls and time per call. Click a function to see its call paths, who called it, what it called, and how it changed over time. The menu has three pages: Apps, Compare (is the new build slower?) and Health (is Prioby working?).

It is one small container. It only reads: Parca's HTTP query API, and each collector's status. Parca is the store; it is not changed. Parca still serves its own page on its port, but you do not need it.

## Open it

With the [quick start](quickstart.md) or [install](install.md) Compose file it already runs: **http://localhost:7171**. On Kubernetes: [kubernetes.md](kubernetes.md#4-the-prioby-page).

Pick the time range at the top right: 5 minutes to 7 days. It applies to every page. On any chart, **drag across it** to zoom into that stretch of time, or type dates and times in **From – to** (no mouse needed). A chip then shows the range picked, with the date and your time zone; its × goes back to the list. **Live** refreshes the page 10 seconds after the last refresh finished, so never two at once and less often when Parca is slow (not while a function panel or flame graph is open, nor on a picked range or a hidden tab). Readers of the same page share the server's answers, so a second screen in Live mode costs Parca little. ◐ switches between light and dark.

The range is in the address (`since=1h`, or `from=` and `to=` in Unix milliseconds), so a reload keeps it and Back goes to the range before; an address without one uses the last range you picked. A `since=` link moves with time: "last hour" is another hour tomorrow. **Copy link** copies a link to the page with the exact range pinned, for a bug report or a teammate.

Next to the menu, the **health strip** says in one line whether Prioby is working: how many hosts, from how many CPU samples and waits came in the last 5 minutes, collectors that do not answer, and when the last data came. Its dot is green, amber (a collector not answering, a host that sends no CPU samples any more, or **node names differ**, only beside a Parca agent of your own: the collector and the agent name one host differently, so its CPU and its waits do not meet; Health says which names) or red (Parca unreachable, or no CPU samples from any host). It refreshes every 30 seconds over the last 5 minutes, whatever the page's range; a click opens Health. A page you open keeps the one before on screen, dimmed under the progress bar, until it is ready; its slower parts (load lines, routes, slowest calls, charts) draw as they arrive. Every chart has **Show as table** under it: its values per time, for a screen reader or to copy.

Times are in your browser's time zone, which the chip, chart hovers and the slowest-call tables name (`GMT+5:30`); from 24-hour ranges they carry the date. When Parca holds less than the range (the Parca of the install file keeps its data in memory: one to two days of a busy host, and nothing from before a restart), a line under the title says where the data starts: "Data in this range starts at 13:51 (its last 1.2 h)". Before it the charts are empty because there is no data, not because nothing ran.

## Apps

At the top: what Prioby does, the install commands (Docker, your own Parca, Kubernetes, with a copy button), and the headline numbers for the time range, each with its activity over the range: apps watched and how many are live, CPU in use, calls and flushes timed, time spent waiting, and the busiest app. **Hide intro** folds the top away.

Below, the **activity monitor**: every container and service that used CPU in the time range, one row per app. A **service of the host** is a program outside containers, under the systemd unit that runs it (`shop.service`; what a person starts is under `user-1000.slice`). With containers on the hosts the services are folded away: tick **Show services of the host** for them. A host without containers shows them at once. **Group versions** (on by default) folds an app's builds (the `version` label) into its row: the newest version, then "+2" when there are more (hover for all), with the numbers of every build added up; the row opens the app with all its builds. Untick it for one row per build. The table shows 100 rows, then **Show all**. Each app carries its layers: **L1** (the kernel: Prioby's collector, no code change) and **L3** when it also sends SDK data (async calls or memory). L2, a faster CPU sampling rate (`CPU_HZ`), is a setting the data does not show, so it has no badge. Sort by **CPU**, **Memory**, **Network**, **Disk** or **Waiting** with the buttons, or click any column. For each: % CPU (100% is one core, on average over the range), memory as the app's SDK reports it (Node.js: live heap, sampled; Python and Ruby: a sampled window, only with `PRIOBY_MEMORY=1`; Java, and .NET with `PRIOBY_MEMORY=1`: bytes allocated per second; Bun: its JS heap's total size, not per function; "—" without an SDK) or, for Go, its live heap (`inuse_space`, latest) when Parca scrapes the app's `net/http/pprof` with a `container` label ([install.md](install.md#gos-own-profiles-pprof)), network calls per second and time per call, disk flushes per second and time per flush, total time waiting, a line of its activity over the range, and when its last data came. A green dot means data in the last 2 minutes. Type in the filter box to find an app; click a row to open it. Prioby's and Parca's own containers are hidden; a checkbox shows them. In Kubernetes, apps are listed per namespace, by their workload and container (`orders/app`; `shop` when both have that name). "—" in a wait column means no Prioby collector wrote any call of the app's or from its host, not zero waits. Ranges are at most 7 days.

![Apps page](img/ui-apps.png)

No apps? The page shows **Getting started** in their place: one line per step, ok, waiting or a problem, each with its fix. The page reaches Parca; a collector answers (`PRIOBY_STATUS`); its start-up warnings; it writes to Parca; CPU samples arrive; apps are labelled (a Parca agent of your own needs the relabel rules that add the `container` label, [existing-parca.md](existing-parca.md)); your apps show up. The install commands follow.

## One app

One page with everything Prioby knows about the app, from every source at once. The header says whether it is live, its host and its builds (**Did it get slower?** compares its two latest builds, or the time before and after its latest restart). **Data from** shows what arrives for it: **CPU** (per function), **Waits** (network and disk, per function) and the **Prioby SDK** (async calls and memory per function, optional). Two senders replace the sampled CPU per function, and the CPU column says which: **JS CPU (Bun SDK)** from the Bun SDK, and **CPU (Prioby collector)** of Ruby and Bun from the collector's `-ruby-cpu` (both send `prioby_cpu`; the page tells them apart by the SDK's `sdk_version` label).

Then: the function of your own code that waited longest; CPU, network calls, disk flushes and memory (average, now, and a line over the range); **Peak times**, the slice of the range when each was highest, against the average; and **Functions**: each function once, with columns for CPU, Network and Disk flushes, and an **Other** column that lists the function's other kinds (connecting, DNS, failed calls, lock waits, file I/O, CPU queue, the SDK's calls), each with its time; hover one for its calls × the time of one call. Under each time: its calls × the time of one call. **Time measured** adds them up (the SDK's database and HTTP calls are not added again when the network already timed them), with a bar split by kind, and a **load line**: its time in each slice of the range. A function's time includes the functions it calls, so a loop or handler that runs others (the demo store's `main.loop.func1`, the goroutine behind its load buttons) is near the top. A kind button keeps the functions with that kind of time, most first. A kind that was timed but none of it in the functions shown (Go resolves DNS in a goroutine of its own, outside your code) says how much on its greyed button, and still has its flame graph. With SDK memory, memory per function follows (not for Bun, whose SDK sends only the heap's total: its tile shows it). **Off-CPU time per function** shows with the collector's `-off-cpu` (timed, with the number of waits), or with a Parca agent of your own that samples it: its samples scaled by 1/`OFF_CPU` (the agent keeps that share of off-CPU events, 10% by default), an estimate. At the bottom, a flame graph for each kind that has functions (CPU, network, disk, the SDK's async database, HTTP and gRPC calls, connects, DNS, locks…).

### Kinds of wait

The collector times each network call and sorts it into one kind: **Network** (a TCP round trip, a Go gRPC call or a Go HTTP request that got its reply; network data written by v1.0.0 has no `proto` label and shows only in Explore), **Connecting** (a TCP connect), **DNS** (a lookup over UDP), **Failed calls** (no reply before the socket closed, closed by the other side, reset, refused, connect timed out) and **gRPC streams** (a Go stream waiting for its next message; this includes the time the stream sat idle, so it is shown but not added into a function's time measured). With the collector's `-lock`, `-fileio` and `-runq` flags (off by default) it also times **Lock waits** (a thread blocked on a futex: pthread mutexes, Java and Ruby locks; and, on kernel 6.6+, a goroutine asleep in Go's `sync.Mutex` or `RWMutex`), **File I/O** (file reads and writes, split by `op`) and **CPU queue** (a thread ready to run but waiting for a CPU). Totals are exact; stacks are sampled on a busy host, and the time of calls whose stack was not walked is shared over the functions that were ([numbers](numbers.md#exact-totals-sampled-stacks)). The SDK adds **DB call**, **HTTP call**, **gRPC call** and **File sync** (Node and Bun `fsync`/`fdatasync`; under Node the collector's **Disk flushes** has the same syncs). **Its own** is the part of a function's time not in another function shown: where to look first. With `-chan`, **Channel waits** shows Go goroutines blocked on a channel or `select`; like gRPC streams it includes idle time (workers waiting for jobs), so it is shown but not added. With `-gc`, a line under the peak times gives the app's Go GC pauses (every goroutine stops, so they belong to no function). With `-in` (`PRIOBY_IN=true` in `.env`), **Requests to this app** lists each route (`GET /orders/:id`; numbers, UUIDs and generated ids become `:id`) with its requests, share of 5xx answers, average and p50/p95/p99. **Slowest calls** lists the single slowest calls of the range (the collector keeps the slowest of each program in a container every 10 seconds, 1 by default; its `-slow` flag sets how many), with their start time, kind, destination and function.

### One function's page

**open ↗** next to a function (or **open its own page** in its trace) opens a page for that function alone. On top, one line: its runs, its time per run, and what that time went to. **Runs** is exact when the collector counts calls (`-calls`, native code); otherwise it is **≈ estimated from its steps**: the call count that most of its direct steps share (a checkout that queries Postgres once and calls the payment service once per run). Connects and DNS lookups are left out, because an open connection serves many runs. Without either, it says "not counted". **Time per run** is all its CPU and waits ÷ runs. **Share of the app** is its share of the app's network and disk waits and of its CPU. **Now vs normal** compares the time per call in its latest slice with the median over the range. **What its time is spent on** splits its network waits by destination port (Postgres :5432, a service on :8080, gRPC with no port), then disk flushes, SDK calls and CPU, each with calls, time per call and time per run; the SDK's async database and HTTP calls are not added when the network already shows those waits. **How long one call takes** gives p50, p95 and p99 of each network kind, with a bar per latency bucket: the collector counts every call in a bucket (a power of two: 8 µs, 16 µs … 69 s), so p99 is "99 of 100 calls took at most this", within a factor of 2. **Its slowest calls** lists its single slowest calls with their start times. The SDK's database calls are split by query (`DB: SELECT orders`), and failed calls by what happened. With the SDK's `PRIOBY_COUNT`, time per run is each run timed from start to end. Then its charts (time in each slice by kind, time per call, calls), its steps (one row per function it calls, a column per kind, each a link to its page), **Called from** (a caller with a slower time per call is marked), the lines that wait (from wait profiles; Go CPU line numbers are not shown, Parca's Go CPU lines are not reliable), **When it ran** (the slices it ran in: Prioby adds calls up in 10-second windows, so one run's own start and end are not stored), and a flame graph of every path through it. File I/O is split into reads and writes. The last line says what the page does not see: sleeps, io_uring, and calls without a function name, such as those of a process that lived only a few milliseconds.

### Trace a function

Click a function on the app page. Its panel shows **where its time went**: a bar split by CPU, network (databases and services), disk and the SDK's calls, with the time, calls and time per call of each. Then **its steps**: the functions it called, each with what it spent the time on, calls, time per call and its share of the function's time (for a checkout: the inventory query 20 ms, the payment call 60 ms, the order flush 2 ms…). Click a step to follow it down; the trail at the top goes back. **Called by** goes up. At the bottom, its calls and time per call over the range. A link with `&fn=<function>` opens the app with that function traced.

![One function's trace: where its time went, its steps and who called it](img/ui-function.png)

The Functions table lists the functions with the most time measured first. It leaves out the kernel's functions; the flame graphs have them. A flame graph's `[runc]` is Docker starting the container, a health check or a `docker exec` in it. The page opens on your own code (the **your code** chip), by the same rule as [Compare](compare.md): functions in your source files, not in the packages your app installed, the language's runtime or its standard library; in Java, by the class name. C, C++ and Rust count when the app has nothing else. A Rust program without line tables has no files: there it is the crate with the most time that is not `std`, `core`, `tokio`, `hyper` or another common crate, e.g. `restate_worker`. In JavaScript, TypeScript, Python and Ruby one function of your own is enough, however little time it took. When nothing fits, every function is listed; for a Bun app these are then only Bun's and Linux's own, folded away behind a line that says so. Functions with a generic name (`<anonymous>`, `<lambda>`, `execute`) carry the end of their file's path: `<anonymous> (src/http/request-id.ts)`. In a Bun app a function without a name shows the one around it: `inside withRequestId (src/http/request-id.ts)`. `[not unwound]` and `[counted elsewhere]` are not functions and are not listed, nor are libc's and the C runtime's frames (`getaddrinfo`, `__res_context_send`, `epoll_wait`, `pthread_*`, `__libc_*`, with no line information); a note under the table gives, per kind, the share of time in stacks with no named function, named only by libc, of `runc`, or not unwound (on a busy host the collector walks only some stacks). The **Code** chips above the table list the namespaces seen in the app (Go packages, .NET and Java namespaces), one click each, and **all functions** adds those of libraries and of the runtime. Any other pattern: type a regular expression in the match box, or add `&match=<regular expression>` to the address (`&match=` alone: all functions).

**Flame graph: <kind>** at the bottom of the page opens the call paths of that kind for the app.

![One app: the waits per function](img/ui-app.png)

### One function's panel

In Explore's table and the memory table, click a function name. A panel opens under its row:

- its total, calls and time per call, and its source file and lines when the profile has them (the Go demo shop's do: `/src/main.go`, line 88);
- two charts: its calls in each slice of the time range, and its time per call in each slice. A step in the right chart is the moment it got slower;
- **Called from**: the functions that called it, with their share, calls and time per call;
- **Calls into**: what it spent its time in;
- **Open its flame graph**: Explore, with the whole profile and this function searched.

The charts take 20 queries to Parca for each line (Parca cannot draw one function over time in one query). Measured on the lab: about half a second for an hour.

## Explore (`#/explore`, not in the menu)

Opened from a function's panel (**Open its flame graph**), or at `#/explore`.


Any profile type in Parca, filtered and split by any label. Use it when the app page does not answer the question: a time range that the tables average away, one host or one destination port, a profile type Prioby does not summarize (for example Go or Rust heap profiles that you send to Parca yourself).

1. **Profile**: what to look at. Prioby's types and those of a Parca agent of your own:

| You want | Profile | Value |
|---|---|---|
| Waits on the database or another service | Waits on the database and other services (`prioby_net` `net_wait`) | time from sending a request to the last reply, per function |
| How many requests a function sent | Network calls (`prioby_net` `calls`) | count |
| Waits on the disk | Disk flush waits (`prioby_fsync` `fsync_wait`), Disk flushes (`calls`) | time, count |
| How often a function was called | Function calls (`prioby_calls`) | count (only with `-calls`) |
| Incoming requests, by route or status | Incoming requests: time (`prioby_in` `request_time`), Incoming requests (`requests`) | time, count (only with `-in`), under the code that sent the answer. In Go that is often `net/http` itself: it sends a small answer after the handler has returned |
| Async waits seen by an SDK | Async waits (`prioby_async` `async_wait`), Async calls | time from starting the call to its end, under the function that started it |
| Memory seen by an SDK | Live memory (`prioby_memory` `inuse_space`, Node.js; under Bun the JS heap's total, one `[JS heap]` frame), Memory in a sampled window (`window_inuse_space`, Python and Ruby with `PRIOBY_MEMORY=1`: objects allocated in 0.2 s of every 10 s still alive, not the process's memory), Memory allocated (`alloc_space`, Java, and .NET with `PRIOBY_MEMORY=1`) | bytes |
| CPU | CPU time (`parca_agent` `samples`: the name is Parca's, the collector writes it too) | CPU time |
| On-CPU and off-CPU time | Off-CPU and on-CPU time (`parca_agent` `wallclock`) | time, when a Parca agent of your own sends it |

2. **Filters**: label, `is` / `is not` / `matches` / `does not match`, value. The value box suggests the values in the time range, largest first. The most useful labels:

| Label | Value |
|---|---|
| `container` | the container name (Docker), or the container name inside the pod (Kubernetes) |
| `version` | the app's build: Docker image label `org.opencontainers.image.version`, or pod label `app.kubernetes.io/version` |
| `namespace`, `workload`, `pod` | Kubernetes only; `workload`: the pod's Deployment, StatefulSet, DaemonSet or Job |
| `node` | the host |
| `comm` | the process name, as the kernel shows it (`java`, `python3`, `node`) |
| `dport` | `prioby_net` only: the port the request went to. 5432 is Postgres, 3306 MySQL, 6379 Redis, 443 HTTPS, 80 HTTP; your own services use their own ports |
| `route`, `status`, `port` | `prioby_in` only: the method and path (`GET /orders/:id`), the answer's class (`2xx` … `5xx`), the port the app listens on |
| `kind` | `prioby_async` only: `db`, `http`, `grpc` or `fs` |
| `service` | SDK data only: `PRIOBY_SERVICE` |

3. **Split the chart by**: one line per value of a label, for example `dport` to see each destination, or `version` to see a deploy.

Below the chart, for Prioby's wait types, the calls per second and time per call. Then the **flame graph**.

![Explore: the waits of one app, the flame graph, and the function clicked](img/ui-explore.png)

### Reading the flame graph

The root is at the top. Each box is a function, its width is its share of the total, and the boxes under it are the functions it called. The bottom of a stack is where the time went: the kernel's `tcp_sendmsg` for a request, `vfs_fsync_range` for a disk flush. Look upward from there for the first function that is yours: that is the function that waited.

- **Hover** a box: its value, its share of the total and of its caller, the time in itself, its file and lines.
- **Click** a box: it fills the width. In Explore, the [panel](#one-functions-panel) of that function opens below. **Reset zoom** goes back.
- **Search**: text, or `/regex/`. Matching boxes are outlined, and the share they cover is shown (of the total, or of the zoomed view). In Explore the search goes into the address, so a copied link keeps it.
- **Keyboard**: Tab moves through the named boxes (a screen reader reads each name, time and share), Enter or Space zooms into one, Escape zooms back out.
- **Table**: the functions with their total, share and the time in themselves, names in full.

Boxes under 0.1% of the total are merged into one "more" box per caller, to keep the page fast.

A profile that would not fit in the page's memory is refused, and the page says so: pick a shorter time range, filter it to one app, or give the page more memory. With the 512 MiB of the Kubernetes files, a profile can have about 50,000 different stacks of 40 functions; with 1 GiB, twice that.

Above each flame graph: **Top-down** starts at the thread's start; **Bottom-up** starts at where the time is spent and goes up to its callers, so many small paths into one slow call add up into one box. **Hide frames** takes a regular expression (`^runtime\.`, a library's prefix): those frames are left out and their time goes to the frame above.

## Compare

You deployed, restarted or changed something. Did the app get slower or faster, and which function? Pick the **App** and, under **What changed?**, one of:

- **New build**, when the app ran with two version labels in the page's time range. Pick the build **Before** and the build **After**. It is what the page starts with when there are two.
- **Restart at …**: the collector (v1.5.0 or newer) records when an app starts, so each deploy, restart and reload of `bun --watch` is in the list by itself, for the last 24 hours or the page's range if that is longer. Starts less than two minutes apart are one entry. No version label is needed. Without two builds the page opens on the latest restart.
- **Something else, at a time I pick**: a config change, a database migration, more traffic. Type in when, or click **5 min ago**, **15 min ago**…
- **Compare two time ranges**: for full control, From and To of each side.

For a restart or a time, the page compares up to an hour before with up to an hour after, and no further than the restarts next to it. The first 30 seconds after it are left out: an app that starts is busier than it will be.

The answer is at the top:

- **shop got slower after the restart at 16:15** (or **2.0 is slower than 1.0**), with each function that got worse: what changed and by how much, where it is in the code, what calls it, and what to look at next. Its name opens the function's page.
- **shop got faster**, with the functions that did and by how much. Faster is judged as strictly as slower.
- **shop did not get slower**, and how many functions were judged.
- **Prioby cannot tell yet**, and why: too little traffic, a side without data, two sides measured by two versions of Prioby ([what to do](compare.md#when-it-could-not-compare)). A minute of traffic on each side is the least, ten are better.

It is the verdict of [`compare.mjs`](compare.md) `--fail-over 25`, from the same code that CI runs ([how it decides](compare.md#5-how-it-decides)); A there is Before here, and B is After. **About this comparison** says how the traffic of the two sides compares, which functions are new, and what other traffic may explain.

Below it, one row per function and kind (CPU, network, disk, the SDK's calls, connects, DNS, failed calls, locks, incoming requests…): the time per call and how often it was called, before and after (or the share of the app's CPU, when calls are not counted) and the change for the same work, with what got slower first, then what got faster. A row that is not judged says why. The table lists your own code, and incoming requests per route; **all** lists every function.

**Compare two time ranges** has links that take **the period just before** or **the same time yesterday** as Before, or compare **the first half of After against its second half**: a check that an app is steady enough to be compared. Each window holds every build that ran in it. The choice is in the address, to share: `a=&b=` (builds), `mode=at&at=` (Unix ms) or `mode=time&aFrom=&aTo=&bFrom=&bTo=`.

An app that runs in several Kubernetes namespaces is compared in one of them at a time: pick it next to the app. **Reproduce in CI** prints the `compare.mjs` command for the same view. Live refreshes this page once a minute.

## SDK data (`#/sdk`, not in the menu)

Apps that run a Prioby SDK: their service name, process, SDK version, async database and HTTP calls with time per call, and the kinds of memory they send. The table below it says what "memory" means in each language: live bytes (Node.js), the JS heap's total size (Bun), live bytes of a sampled window (Python, Ruby, with `PRIOBY_MEMORY=1`) or bytes allocated (Java, and .NET with `PRIOBY_MEMORY=1`). It also has gRPC calls and, for Bun, JS CPU.

## Health

Is Prioby working? One line per part, green or red, with what to do when red: Parca (the store) reachable; per host, when the last CPU samples and the last waits came (waits come only when apps make network calls or disk flushes); and each collector's own report: whether it samples the CPU or leaves that to a Parca agent of the host's own, whether its writes to Parca are held or dropped, and what it cannot do on this host, each with what to do about it. **Connections that are not timed** lists the programs whose calls are missing in the numbers, with the port and the reason (HTTP/2, message queues, encrypted connections older than the collector). Beside a Parca agent that names the host differently, a red **Node names differ** line comes first, with both names: give both the same name.

The page finds collectors through `PRIOBY_STATUS`. The collector must run with `-metrics :9464` (the Compose file and the Kubernetes manifest do). A collector without `-metrics` is missing here, but its data still arrives in Parca.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `PARCA` | `http://localhost:7070` | the Parca server the page reads |
| `PRIOBY_STATUS` | none | the collectors' `-metrics` addresses, `host:port`, comma-separated. A name with several addresses (a Kubernetes headless Service) means all of them |
| `PRIOBY_TOKEN` | none | sent as a bearer token to Parca, for a proxy in front of it |
| `PORT` | `7171` | the page's port |
| `UI_USER`, `UI_PASSWORD` | none | a login for the page (HTTP basic auth: the browser asks once). Set both or neither |
| `UI_USERS` | none | more logins, one per person: `user:password` pairs, comma-separated (`ana:pw1,bo:pw2`); remove a pair to take a login away |
| `UI_TOKEN` | none | a token for scripts and Prometheus: `Authorization: Bearer <token>` |
| `SOURCE_URL` | none | a link to a source line, with `{file}` and `{line}`, and for a repository per app `{container}` (the container's name) or `{workload}` (on Kubernetes the Deployment, StatefulSet, DaemonSet or Job, elsewhere the container), e.g. `https://github.com/acme/shop/blob/main/{file}#L{line}`. File names and lines on the page then link to your code |
| `SOURCE_STRIP` | none | a regular expression cut from the start of a file path first, e.g. `^/src/` (the build directory) |
| `TRACE_URL` | none | a search in your tracing tool for the traces around one slow call, with `{service}` (the container's name) or `{workload}` (as above), `{start}` and `{end}` (Unix ms, a second either side of the call) or `{start_us}` and `{end_us}` (µs). Jaeger: `http://jaeger:16686/search?service={service}&start={start_us}&end={end_us}`. Each slowest call then has a **traces ↗** link |

With Compose, write them into `.env` ([which names it takes](install.md#settings)). On Kubernetes the login and the token are secrets ([Login](#login)); set the others on the Deployment, where a later `kubectl apply` or `helm upgrade` leaves them: `kubectl -n parca set env deploy/prioby-ui SOURCE_URL='https://github.com/acme/shop/blob/main/{file}#L{line}'`.

Without Docker: `PARCA=http://my-parca:7070 node ui/server.mjs` (Node 20.3 or newer, no packages).

Every endpoint is listed in [api.md](api.md): scripts can read the same numbers, download a profile as a pprof file (`/api/pprof`), and Prometheus can alert on slow functions (`/metrics`).

## Login

Without `UI_USER`, `UI_USERS` and `UI_TOKEN` the page has no login, and says so when it starts (`no login (...): open to anyone who can reach this port`). Then keep it on the machine (the Compose file binds it to `127.0.0.1`) or on a private network.

With them, every path needs the login (the page, its scripts, `/api/*`, `/metrics`), except `/healthz` for readiness probes. All can be set: people use a user and password (`UI_USER` or one of `UI_USERS`), scripts the token. Passwords and tokens are compared in constant time. Every login sees every app: there is no access per namespace or app, and no single sign-on; for those, put an SSO proxy in front (oauth2-proxy). The server logs each request that fails (4xx/5xx, with the error) or takes over 5 s. The login is sent with every request, so put the page behind HTTPS (a reverse proxy) when it leaves a private network: basic auth over plain HTTP can be read on the way.

```sh
UI_USER=ops UI_PASSWORD='<a long password>' UI_TOKEN='<a long random token>' docker compose up -d
```

Better: write the three as lines in the `.env` file beside `compose.yml`, with the values in the same single quotes, so that the next `docker compose up` keeps them. Parca's own port has no login either: [install.md](install.md#protect-parca).

Click a column title in any table to sort by it, again to reverse; times sort by their size (5.97 s above 604 ms). From the keyboard: Tab to the title, then Enter or Space. A screen reader hears "<page> loaded" when a page has drawn.
