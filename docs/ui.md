# The Prioby page

Parca's page shows flame graphs. The Prioby page shows what to read off them. For each app it lists the functions that waited on the database, other services and the disk, with calls and time per call. It also compares two builds with a pass or fail gate, lists the apps that send SDK data, and shows whether each host's collector is healthy. Every function links to its flame graph on Parca's page.

It is one small container next to Parca. It only reads: Parca's query API (the one Parca's own page uses) and each collector's status. Parca itself is not changed.

## Open it

With the [quick start](quickstart.md) or [install](install.md) Compose file it already runs: **http://localhost:7171**. On Kubernetes: [kubernetes.md](kubernetes.md#the-prioby-page).

Pick the time range at the top right. It applies to every page and to the links into Parca.

## Apps

Every container the Parca agent profiles in the time range, one row per build (the `version` label). For each: the hosts it ran on, its database and network calls with the average time per call, its disk flushes (`fsync`) with the time per flush, and its CPU time. Click an app to see its functions.

![Apps page](img/ui-apps.png)

No apps? The agent is not running, or it lacks the relabel rules that add the `container` label ([existing-parca.md](existing-parca.md)).

## One app

One table per kind of wait, then CPU, then what the app's SDK sent:

- **Waits on the database and other services (network)**: each function whose calls waited on a TCP reply, with calls, total wait and **ms per call**. A function counts every wait that happened below it, so a handler shows the sum of the queries it made.
- **Disk flushes (fsync)**: the same for `fsync`; the count is exact.
- **CPU per function**: CPU time and the share of the app's CPU (sampled by the stock agent). With the collector's `-calls` for native code, also calls and CPU per call ([install.md](install.md)).
- **From the SDK**: async database and HTTP waits, and memory per function ([SDKs](sdk/README.md)).

Each table lists the functions with the most time first, and that includes the language runtime and the kernel. Type a pattern in **Only functions matching** to keep only your code: `^main\.` for a Go `main` package, a package, module or class name for other languages. **flame graph ↗** on a row opens Parca's page with the profile type, the app and a filter on that function already set. Drag across Parca's chart to pick a time range, and the flame graph appears below it.

![One app: the waits per function](img/ui-app.png)

## Compare

Pick an app and two of its builds (versions). Every function gets its numbers for A and B and the change. A cell turns red when a function got slower by more than the threshold, and green when it got that much faster. The box at the top is the gate: **pass**, or **fail** with the functions that got worse. These are the numbers and the gate of [`compare.mjs`](compare.md), the command to run in CI, so the page and the pipeline agree.

Rows with fewer than 10 calls on a side are not judged; neither are functions without call counts, unless their share of the app's CPU rose. Set the threshold above your normal noise: in our end-to-end test the disk flushes of unchanged code moved from 1.63 to 1.98 ms per call (+21%), so a 20% gate named them next to the function that really got slower.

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
| `PARCA_LINK` | `PARCA` | Parca's address as your browser reaches it, for the flame-graph links |
| `PRIOBY_STATUS` | none | the collectors' `-metrics` addresses, `host:port`, comma-separated. A name with several addresses (a Kubernetes headless Service) means all of them |
| `PRIOBY_TOKEN` | none | sent as a bearer token to Parca, for a proxy in front of it |
| `PORT` | `7171` | the page's port |

Without Docker: `PARCA=http://my-parca:7070 node ui/server.mjs` (Node 18 or newer, no packages).

The page has no login, like Parca's own. Keep it on the machine (the Compose file binds it to `127.0.0.1`) or on a private network, or put an authenticating proxy in front of it.
