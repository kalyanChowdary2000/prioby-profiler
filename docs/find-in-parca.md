# Find your slow function in Parca

Prioby writes its data into your Parca server next to the stock agent's CPU profiles. You read it on Parca's own web page (tested: Parca v0.30.1). This page shows where to look.

## 1. Pick what you are looking for

The **Profile type** list at the top left of the page selects the kind of data. Prioby's types:

| You want | Profile type | Value |
|---|---|---|
| Waits on the database or another service | `prioby_net` `net_wait` | time from sending a request to the last reply, per function |
| How many requests a function sent | `prioby_net` `calls` | count |
| Waits on the disk (`fsync`) | `prioby_fsync` `fsync_wait`, or `calls` for the count | time per function |
| How often a function was called | `prioby_calls` | count (only with `-calls`) |
| Async waits seen by an SDK | `prioby_async` `async_wait`, or `calls` | time from starting the call to its end, under the function that started it |
| Memory seen by an SDK | `prioby_memory` `inuse_space` (live bytes) or `alloc_space` (allocated bytes) | bytes |
| CPU (the stock agent) | `parca_agent` `samples` (shown as On-CPU) | CPU time |

Collectors before 0.1.0 wrote `fireweave_net` and `fireweave_fsync` under these names. More on each: [numbers.md](numbers.md).

## 2. Filter to your app

Next to the profile type, the **Query** fields filter by label: pick a label, `Equals`, and a value. The most useful labels:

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

Press **Search**. A shortcut that fills both fields at once is a link with the query in it:

```
http://<parca>:7070/?expression_a=prioby_net:net_wait:nanoseconds:calls:count:delta{container="shop"}
```

(Your browser encodes the braces and quotes; if it does not, use the encoded links of the [quick start](quickstart.md).)

## 3. Pick a time range and read the flame graph

The chart shows the wait time over time. **Drag across the chart** to choose a range; the flame graph of that range appears below it. **Sum by** above the chart splits the chart into one line per label value (for example `dport`, to see each destination separately).

![Database and network waits of the demo shop](img/parca-demo-net.png)

Read the flame graph from the top: each bar is a function, its width is its share of the time, and the bars under it are the functions it called. The bottom of a stack is where the wait happened (the kernel's `tcp_sendmsg` for a request, `vfs_fsync_range` for a disk flush). Look upward from there for the first function that is yours: that is the function that waited. In the picture, `main.listProducts` waits on the database through `database/sql`.

Useful buttons above the flame graph:

- **Invert Call Stack** puts the deepest functions on top.
- **Filter** hides or keeps stacks by function name (equals, contains, starts with); keep your own package to hide runtime frames, or use a preset such as "Hide Python Internals", "Hide V8 internals" or "Hide libc".
- **Flame Graph** is a menu: **Table** lists the functions with their values, with the names in full.

## 4. Before and after a deploy

Parca's **Compare** tab puts two queries side by side (for example `version="1.4.1"` and `version="1.4.2"`) and colors what grew or shrank. For numbers per call (time per request, CPU per call), use the compare script: [compare.md](compare.md).

## What the numbers are

Prioby times every wait, so `net_wait` and `fsync_wait` are real totals, not samples: a function that waited 30 ms on each of 1,000 queries shows about 30 s. Divide by the `calls` type of the same profile for the time per call. CPU from the agent is sampled. More: [numbers.md](numbers.md).
