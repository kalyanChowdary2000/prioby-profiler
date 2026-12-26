# Prioby: overview

**Prioby names the function behind every database, network and disk wait of the apps on a Linux host, and the functions that use the CPU.** It is one eBPF collector per host, a [Parca](https://www.parca.dev/) server, open source and unchanged, that stores the profiles, and a page that shows them. No app code changes, no other agent on the host, nothing privileged.

> v1.4.0 is the published release: images on ghcr.io, binaries and install files on the GitHub release, the Node.js and Bun SDK on npm. The other SDKs are not on their registries yet: install them from this repository. Install it: [install guide](install.md). Use it: [how to use Prioby](how-to-use.md). All documentation: [docs](README.md).

## How it works

```mermaid
flowchart LR
    subgraph server["Each Linux host"]
        direction TB
        app["Your app<br/>(code unchanged)"]
        kernel["Linux kernel<br/>sees everything the app does"]
        prioby["Prioby collector, one per host<br/>what is waiting, and for how long?<br/>what is using the CPU?"]
        app --> kernel
        kernel -- "every wait, timed,<br/>with the function that caused it" --> prioby
        kernel -- "19 CPU samples a second<br/>on each CPU" --> prioby
    end

    parca[("Parca server<br/>(open source)<br/>stores all the profiles")]
    page["Prioby page<br/>slow functions, time per call,<br/>flame graphs, compare builds, host status"]
    compare["Compare script<br/>before vs after a deploy, in CI"]

    prioby --> parca
    app -. "optional SDK:<br/>async calls, memory" .-> parca
    parca --> page
    parca --> compare
```

1. **Your app runs as usual.** Nothing in its code changes. Every time it reads from the database, calls another service or writes to disk, it waits, and the Linux kernel sees that.
2. **The collector watches from the side.** Small programs in the kernel (eBPF) time every wait and note which function caused it. They also note what runs on each CPU, 19 times a second. The collector names the functions, adds the container and its version, and sends the result to Parca every 10 seconds.
3. **Optional: an SDK inside the app.** Some callers are invisible from outside, for example a Node.js function that starts a database call and moves on. For those, and for memory, the app can load a small Prioby SDK with one line. It sends straight to Parca.
4. **Everything lands in one place.** The Prioby page reads Parca and lists, per app and per function, where the time went and how long each call waited, with each function's call paths, callers and history.
5. **Before vs after.** After a deploy, the page (or the compare script, in CI) puts the two builds side by side: "this function now uses twice the CPU per call".

**For example,** "the checkout page is slow" becomes "`listProducts` spent 31 ms per call waiting on the database, 3,690 calls in 45 seconds".

| Question | Who answers it |
|---|---|
| Which function waits on the database, the network or the disk, and for how long? | the collector |
| Which function uses the CPU? | the collector |
| How many times was a function called? | the collector with `-calls` (compiled languages), or an SDK with `PRIOBY_COUNT` |
| Which async function waits, and which function uses memory? | the SDK (optional) |
| Did the last deploy make a function slower? | the page (Compare builds), and the compare script for CI |
| Is the collector on each host healthy? | the page (Health) |

**What is exact.** Every wait is counted and timed, so totals are exact. On a busy host only some stacks are read: the split between functions that send the same request is an estimate. How close, and what a call is: [understanding the numbers](numbers.md).

**What it cannot do from outside:**

- HTTP/2, WebSocket, message queues, and clients whose calls overlap on one shared connection (Lettuce, ioredis, Cassandra, Kafka) carry many calls at once and are not timed; Prioby [lists them](numbers.md#what-is-not-timed). Go's gRPC and HTTP/2 calls are timed inside the program, those of other languages by the SDK where it hooks the client library.
- A function that has returned before the reply comes is not on the stack: async calls need the SDK ([per language](support.md#what-you-get-per-language)).
- Prioby reads a new program about 20 milliseconds after its start, and a process that a running program forks when it takes the first stack of it. What happens before is counted, much of it without a function name. A process that is over within about 50 milliseconds may have no names at all, and so may any new one on a host that starts more than 50 programs a second.

**What it measures.** On in every install: network calls (`-net`), disk flushes (`-fsync`) and CPU samples (`-cpu`). Off until you turn them on, because they cost more: lock waits, file reads and writes, waits for a CPU, all waits off the CPU, Go channel waits and GC pauses, incoming HTTP requests, calls over Unix sockets, and exact call counts of functions you name ([flags](install.md#flags), [profile types](numbers.md#profile-types)).

What it costs the host and your apps: [overhead](numbers.md#overhead).

## Quick start

On a Linux server with Docker Engine 25 or newer (Debian and older Ubuntu kernels need [one setting](install.md#before-you-start) first):

```sh
mkdir prioby && cd prioby
curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.0/compose.yml
echo COMPOSE_PROFILES=parca > .env && docker compose up -d
```

This starts the collector, the page (http://localhost:7171) and a Parca server on that machine. With a Parca server of your own, write `PARCA=10.0.0.5:7070` into `.env` instead. A demo app with known slow functions and a walk-through: [quick start](quickstart.md). Everything else: [install](install.md), [Kubernetes](kubernetes.md), [systemd](systemd.md), [a Parca you already run](existing-parca.md). Something wrong: `prioby -check` and [troubleshooting](troubleshooting.md).

## Compared with other tools

Most profilers show where the CPU goes. The function that waits is where they differ.

**The test.** We wrote one small shop app in 8 languages. Every copy has the same slow functions: a database query, a call to another service, a disk write, heavy CPU and much memory. We ran each copy under load for 45 seconds and asked each tool which function was slow. A tool scored only when it put a tenth or more of the app's own measured wait time on the right function (for CPU a tenth of the CPU profile, for memory 30% of the memory profile); "the app is slow" does not count. Where an app does the query and the call in blocking and in async code (.NET, Python, Rust), a tool had to name both.

**What we saw** on 2026-12-14, once, with the versions of that day:

- **Pyroscope 2.5** (a library in each app) named the CPU function in 7 of 8 languages, the memory in 6 and the disk write in 4. It named the function that waited on the database in 1, on the other service in 2 (in 3 and 4, if one of the two kinds of code is enough).
- **Parca** (server v0.30, agent v0.52, with every off-CPU event recorded) named the CPU and the disk write in 6 of 8, the memory in 2, and the database and the other service in 2 each (in 4 each, if one of the two kinds of code is enough).
- **Coroot's node agent** named CPU and disk in 3 of 8, the memory in 2, and no function that waited on the network. It shows an app's queries and calls with counts and times instead.
- **OBI** 1.0.1 (OpenTelemetry eBPF Instrumentation) records traces, not functions. It links a database query to the URL that caused it.

Prioby's own result of that time is not repeated here: it rested partly on the Parca agent, which the install no longer has. What Prioby names today is listed per language in [support](support.md#what-you-get-per-language).

**Which one to use.** For a request's way through several services, use tracing (OpenTelemetry, Coroot): Prioby has no traces. For the function behind the waits of the apps on a host, without touching them, use Prioby. The two answer different questions and run side by side. If you run Parca already, [Prioby writes into it](existing-parca.md).

Raw data and the scripts that scored it: [lab/tool-matrix/results/](../lab/tool-matrix/results/README.md). Pyroscope, Parca, Coroot and OBI are the names of their owners' projects.

## How Bun is profiled

From outside, with nothing in the app: no package, no preload, no setting, no restart. It is on when the collector is.

Bun's program does not say how to read its call stack, and it compiles your functions while it runs, so an ordinary profiler shows a Bun app as one block. Prioby's collector reads the rest from the running program itself:

- **CPU.** At each CPU sample it also follows the JavaScript part of the stack and looks up in the app's memory which function each step is. The line numbers are those of your source file, also of TypeScript, which Bun strips before it runs it. The names show after the first seconds of work: the collector has to see a few functions of the program run before it can read the rest. For that it samples the main thread of a Bun process it does not know yet 499 times a second instead of 19, only while that thread runs, and stops once it knows the functions. An app that does next to nothing has its names after about half a minute (v1.4.0 could leave it without any). A function without a name in your code shows the one around it: `inside withRequestId`.
- **Waits.** Bun sends every query and request from its own event loop, where none of your functions is on the stack. But when the reply is there, Bun goes on with the `async` function that waited for it. All of Bun's JavaScript is entered at one place; the collector watches it for the moment after a reply and notes which function comes.

| | Needs |
| --- | --- |
| CPU per function | Bun 1.2.23 or newer; the collector takes the CPU samples itself (the default; beside [a Parca agent of your own](existing-parca.md) with `PRIOBY_RUBY_CPU=true`) |
| Database, Redis and HTTP waits per function | Bun 1.3.6 or newer; Linux 6.6 or newer |

How right it is, checked on arm64 with apps that count and time themselves:

- **CPU:** 92 to 98% of the samples had exactly the right stack, on Bun 1.2.23 to 1.5.0, Debian and Alpine images. Most of the others show under the function's caller. In a second test the CPU time of two functions was within 1% of the app's own clock.
- **Waits:** an app with eleven functions, each with its own query or request (`pg`, `postgres`, drizzle, `Bun.sql`, ioredis, `Bun.redis`, `fetch`, `node:http`; 750 to 1,300 requests a second, about 7 calls in each). The page showed 98 to 100% of the calls of every function, and 88 to 92% for the two Redis clients: their commands sometimes overlap on one connection, and then count as one. With the app at its limit, on Bun 1.3.14, it was 78 to 99%.
- **x86-64:** a small app with two functions that work and two that wait, on GitHub's servers with Linux 6.8 and 7.0: the CPU time of each within 15% of the app's own clock, the waits within 15% below and 2% above. The stacks were compared one by one in an emulator only: 87 to 89% were exactly right.

What it does not name:

- **Callbacks.** Only an `async` function that waits gets the wait. A call whose reply goes to a plain callback stays under Bun's own code, and so does the `BEGIN` that `Bun.sql` sends for a transaction.
- **`Promise.all`:** the wait of each call shows under the function that made the call if that is `async` and awaits it. Promises that are handed to `Promise.all` directly (`Promise.all([fetch(a), fetch(b)])`) show under the function around it.
- **`return other()`** without `await`: the function has ended, so its caller gets the wait.
- **Disk flushes and memory:** per app only, without the SDK.
- **A busy app** goes on with JavaScript many thousand times a second. To keep the cost low, the collector then watches the waits only part of the time, and gives the calls in between to the function that the same query or request belonged to.

The [SDK](sdk/node.md#bun) still works under Bun, and names callbacks, each call of a `Promise.all`, disk flushes and the heap's size. While it sends data, the page takes the CPU per function from it.

## Support

- **Host:** Linux 5.10 or newer with BTF, x86_64 or arm64; on Debian and older Ubuntu kernels with [one setting](install.md#before-you-start). `prioby -check` says what a host supports.
- **Install:** Docker (Engine 25 or newer) with Compose, Kubernetes (manifests or Helm chart), or a static binary with systemd. Apps outside containers are measured too.
- **Parca:** server v0.30.1 is tested. No Parca agent is needed; one that you run already can stay.
- **Languages:** Go, Java, .NET, Python, Ruby, PHP, Perl, Rust, Node.js and Bun: [what you get for each, and what is missing](support.md).

## Opt-in SDKs

For async calls and memory an app can load a Prioby SDK with one line: Node.js (also Bun), Python, Ruby, Java, .NET. It is off unless `PRIOBY_SDK_ENABLED=1`. How to add one, and what it costs: [SDKs](sdk/README.md).

## Ours and reused

- **Ours:** the eBPF probes (`collector/bpf/`), the collector (`collector/`), the page, the compare script, the SDKs, the lab and its judge (`lab/`).
- **Reused, run unmodified, not shipped:** the Parca server.
- **Reused, linked into the binary:** Parca's fork of the OpenTelemetry eBPF profiler, vendored in [`third_party/`](../third_party/opentelemetry-ebpf-profiler) with our patches as separate commits. It walks and names the stacks of every language, and keeps its own licenses.

## Repository

| Path | What |
|---|---|
| `collector/` | The `prioby` collector (Go) and its eBPF probes (`bpf/`) |
| `ui/` | The Prioby page (a Node server and one HTML page, no packages) |
| `tools/compare/` | `compare.mjs`: two builds per function, in a terminal or as a CI gate |
| `sdk/` | Opt-in SDKs: `node/` (also Bun), `python/`, `ruby/`, `java/`, `dotnet/` |
| `deploy/` | Install: `compose.yml` (collector, page, optional Parca server), `kubernetes/`, `helm/`, `systemd/`, `demo/` (a shop with known slow functions) |
| `docs/` | Guides ([index](README.md)), SDK pages and spec (`sdk/`); `project/`: [open gaps](project/gaps.md), and records that are not kept up to date |
| `tests/e2e/` | The end-to-end test on one Docker host ([scenarios](../tests/e2e/README.md)) |
| `lab/` | The accuracy lab: test apps in 8 languages, load, judge and results (`tool-matrix/`) |
| `scripts/` | `check.sh` (what CI runs), `check-links.mjs`, `bump-version.sh`, `fetch-upstream.sh` (reference checkouts at the pins), `third-party.sh` (regenerates `licenses/`) |
| `third_party/opentelemetry-ebpf-profiler/` | Vendored profiler library with our patches |
| `licenses/` | Licenses of the Go modules in the collector image |

## License

Apache-2.0 ([LICENSE](../LICENSE)), except the eBPF C in `collector/bpf/`, which is GPL-2.0 ([collector/bpf/LICENSE](../collector/bpf/LICENSE); the kernel requires a GPL-compatible license). The vendored profiler keeps its licenses. Licenses of the modules linked into the binary: [licenses/](../licenses/README.md). GPL source: [GPL-SOURCE.md](../GPL-SOURCE.md). The SDKs are Apache-2.0; the .NET SDK uses three MIT libraries (two from Microsoft, and Harmony), fetched at build time and not committed.
