<div align="center">

# Prioby

**See the exact function behind every slow wait: database, network, disk.**<br>
eBPF, no code changes, any language. One small collector per Linux host, nothing privileged.

[![Release](https://img.shields.io/github/v/release/kalyanChowdary2000/prioby-profiler?color=0b7a5c)](https://github.com/kalyanChowdary2000/prioby-profiler/releases/latest)
[![CI](https://github.com/kalyanChowdary2000/prioby-profiler/actions/workflows/ci.yml/badge.svg)](https://github.com/kalyanChowdary2000/prioby-profiler/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/kalyanChowdary2000/prioby-profiler)](LICENSE)
![Linux | eBPF](https://img.shields.io/badge/Linux-eBPF-1f6feb)
![x86_64 | arm64](https://img.shields.io/badge/x86__64%20%7C%20arm64-supported-555)

[Install](#install) · [Your first hour](#your-first-hour-where-to-look) · [SDKs](#optional-sdks-for-async-calls-and-memory) · [Before vs after a deploy](#before-vs-after-a-deploy) · [Cost and privacy](#cost-safety-and-privacy) · [All docs](docs/README.md)

<img src="docs/img/readme-app.png" alt="The Prioby page for one app: its biggest wait named in one line (main.chargePayment, 64 ms per call), then CPU, network and disk per call, and when each peaked" width="900">

</div>

## What Prioby shows you

Prioby is for teams who run services on Linux and need to know why one of them is slow. It names the function in your app that waits on the database, the network or the disk, with the time per call and the number of calls, and the function that uses the CPU. "The checkout page is slow" becomes "`listProducts` waits 31 ms per call on the database, 3,690 calls in 45 seconds".

You install one small collector on each host. No other agent runs beside it, you change no code, rebuild no image and restart no app, and nothing runs privileged. The collector sends what it measures to a Parca server, an open-source store for profiles that the install can start for you. The Prioby page shows it per app and per function.

```mermaid
flowchart LR
    subgraph host["Each Linux host"]
        direction TB
        apps["Your apps<br/>code unchanged"]
        kernel["Linux kernel<br/>sees every wait and what runs on each CPU"]
        collector["Prioby collector, one per host<br/>waits per function: database, network, disk<br/>CPU per function"]
        apps --> kernel
        kernel -- "each wait, timed<br/>CPU samples" --> collector
    end
    parca[("Parca server<br/>stores every profile")]
    page["Prioby page<br/>slow functions"]
    ci["CI gate<br/>build vs build"]
    collector --> parca
    apps -. "optional SDK:<br/>async calls, memory" .-> parca
    parca --> page
    parca --> ci
```

The collector uses eBPF: small programs that the Linux kernel checks first and then runs at each wait of an app. [How it works](docs/overview.md#how-it-works).

What you get:

- **Waits per function.** Every database query, call to another service and disk flush (`fsync`) is timed and counted, HTTPS calls too, and shown under the function that made it, with the destination port (5432 = Postgres, 6379 = Redis).
- **CPU per function.** Sampled by the same collector, on the same page.
- **Before vs after a deploy.** Two builds side by side per function, with a pass/fail gate you can run in CI.
- **Host health.** Each collector's status, and whether it kept up.

**How exact it is.** Every call is counted and timed, so an app's totals are exact. In our [end-to-end test of this release](tests/e2e/README.md) the demo shop times itself: 30.7 ms per database query by its own clock, 30.4 ms in Prioby, and all 787 of its disk flushes counted. The function of a call comes from its stack, and of calls that look alike only some stacks are read: when two functions send the same query, the split between them is an estimate ([understanding the numbers](docs/numbers.md)).

**Languages.** Go, Java, .NET, Python, Ruby, Rust and Bun work without an SDK. Where a function goes on before the reply comes (Node.js, Python's asyncio, Java's async HTTP client), a small [optional SDK](#optional-sdks-for-async-calls-and-memory) names it. PHP and Perl scripts are named too, and C and C++ programs from their symbols; we tried those with small programs, not in our lab. [What you get per language](docs/support.md#what-you-get-per-language).

**What it does not time from outside.** HTTP/2, WebSocket and message queues (AMQP, NATS, MQTT) carry many calls at once on one connection, and so does a Redis, Cassandra or Kafka client that the whole app shares (Lettuce, ioredis) once its calls overlap. Prioby lists those connections instead of showing wrong times. A WebSocket inside TLS (`wss://`) cannot be told from a slow reply and shows as long calls. Go's gRPC and HTTP/2 calls are timed inside the program without a change to it (kernel 6.6 or newer), those of other languages by the SDK where it hooks the client library.

<table>
<tr>
<td width="50%"><img src="docs/img/readme-functions.png" alt="Every function of the app with its CPU, network waits and disk flushes, as calls times the time of one"></td>
<td width="50%"><img src="docs/img/readme-function.png" alt="One function, main.chargePayment: 65 ms per run, 98.8% of it waiting on the service on port 8080"></td>
</tr>
<tr>
<td align="center"><sub>Every function: CPU, network waits and disk flushes, as calls × time per call</sub></td>
<td align="center"><sub>One function: where its time goes, here 98.8% waiting on another service</sub></td>
</tr>
</table>

## What you need

A Linux server with Docker is enough for a first try. Everything is public: the code on GitHub, the images on ghcr.io and the install files on the v1.5.0 release.

| Item | What is needed |
| --- | --- |
| Kernel | Linux 5.10 or newer, built with BTF like most distributions since 2021 (`ls /sys/kernel/btf/vmlinux` lists a file), x86_64 or arm64. Debian, and Ubuntu with a kernel from before February 2026, need [one setting](docs/install.md#before-you-start) first. A Mac with Docker Desktop works for the demo |
| Where it runs | Docker Engine 25 or newer with Compose (`docker version` shows yours); Kubernetes (manifests or a Helm chart, tested in small clusters, not yet in a managed one such as EKS); or a single binary with systemd |
| Parca | The open-source server that stores the profiles. The Compose file starts one for you, or Prioby sends to one you already run (tested: v0.30.1) |
| Privileges | Seven Linux capabilities (BPF, PERFMON, SYS_PTRACE, SYS_RESOURCE, SYSLOG, CHECKPOINT_RESTORE, DAC_READ_SEARCH), a view of all processes on the host, and no AppArmor profile. No `--privileged` |
| Network | The collector reaches the Parca server on port 7070. The Prioby page listens on port 7171 |
| Resources per host | About 4% of one CPU core and 130 MiB of memory (74 MiB for the process, the rest for its tables in the kernel), measured with four busy apps on a host with 6 CPUs; more CPUs take more of both. That was v1.3.1; next to it v1.4.0 took no more (2.3% of a core, v1.3.1 2.6%). v1.3.0, which costs the same, took 9% of a core when the computer had other work too. The Parca server beside it: 1 to 2% of a core; leave it a few GiB of memory ([why](docs/install.md#parcas-memory-and-retention)) |

To check a host before you start, run `prioby -check` (the command is under Option 1): it prints one line per requirement (`ok`, `warn` or `FAIL`).

## Install

Pick the option that matches where your apps run. Docker takes about 5 minutes, Kubernetes about 15. Nothing is built: all images are published. One collector per host does the whole job: CPU, database, network and disk, for every app on the host.

### Option 1: one server with Docker (start here)

This starts the Prioby collector, the Prioby page and a Parca server on the same machine:

```sh
mkdir prioby && cd prioby
curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.5.0/compose.yml
echo COMPOSE_PROFILES=parca > .env
docker compose up -d
```

Check it: `docker compose ps` shows `prioby` and `ui` as `healthy` within a minute. Then open **http://localhost:7171**. Every container and every systemd service on the host is watched; you don't add anything to your apps. The page listens on the server itself only; from your laptop, open a tunnel first: `ssh -L 7171:localhost:7171 <server>`.

If `prioby` does not turn healthy, this prints what the host is missing:

```sh
docker compose run --rm prioby -check -server http://parca:7070
```

Settings are lines in the file `.env` beside `compose.yml`, such as `PRIOBY_LOCK=true` for lock waits; `docker compose up -d` applies them. The top of `compose.yml` lists them all.

### Option 2: several servers, one Parca

Run Option 1 on one server to hold Parca, and open its Parca to the others: add `PARCA_BIND=<its private address>` to its `.env` and run `docker compose up -d` again (this starts Parca anew: what it held in memory is gone). Parca has no login of its own, so allow port 7070 only from your servers ([protect Parca](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/install.md#protect-parca)).

On every other server, use the same file with the address of that Parca:

```sh
mkdir prioby && cd prioby
curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.5.0/compose.yml
echo PARCA=10.0.0.5:7070 > .env
docker compose up -d
```

Each server shows under its own host name.

### Option 3: you already run Parca

Use the block of Option 2 with your Parca server's address. If a Parca agent runs on the host, keep it: the collector leaves the CPU samples to it while it runs, so nothing is counted twice. Give the agent [these labels](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/existing-parca.md), so that an app's CPU and waits join up.

### Option 4: Kubernetes

Install the Parca server as Parca documents it, then Prioby from the release files:

```sh
kubectl apply -f https://github.com/parca-dev/parca/releases/download/v0.30.1/kubernetes-manifest.yaml
R=https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.5.0
kubectl apply -f $R/prioby.yaml -f $R/ui.yaml
kubectl -n parca rollout status deploy/prioby-ui
kubectl -n parca port-forward svc/prioby-ui 7171
```

The last command keeps running: open **http://localhost:7171**. If the first command says `namespaces "parca" not found`, run it again. With Helm, `helm install prioby $R/prioby-1.5.0.tgz -n parca` replaces the two `prioby.yaml` and `ui.yaml` files. Kubernetes has been tested in small clusters, [not yet in a managed one](docs/kubernetes.md#status): please tell us how it goes.

### Option 5: no Docker (systemd)

A single static binary per host, sending to your Parca server:

```sh
A=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')
for f in prioby-linux-$A prioby.service SHA256SUMS; do curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.5.0/$f; done
sha256sum --ignore-missing -c SHA256SUMS
sudo install -m 0755 prioby-linux-$A /usr/local/bin/prioby
sudo install -m 0644 prioby.service /etc/systemd/system/prioby.service
sudo install -m 0600 /dev/null /etc/default/prioby
echo 'PARCA_URL=http://<parca-host>:7070' | sudo tee /etc/default/prioby
sudo systemctl daemon-reload && sudo systemctl enable --now prioby
```

Each systemd service shows as an app under its unit's name, such as `shop.service`. The Prioby page runs on any machine that reaches Parca: see the [systemd guide](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/systemd.md#the-prioby-page).

Full guides: [install](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/install.md), [Kubernetes](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/kubernetes.md), [existing Parca](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/existing-parca.md), [systemd](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/systemd.md), [upgrade](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/upgrade.md).

## Your first hour: where to look

Within a few minutes of real traffic, the Prioby page answers "where does my app spend its time?" per function. Use your normal traffic, or a load test you already have. The time range is at the top right of the page.

### You know which page or endpoint is slow

1. Turn on the list of endpoints: put the line `PRIOBY_IN=true` into `.env` and run `docker compose up -d` (Kubernetes and systemd: [the flag `-in`](docs/install.md#flags)). It is off by default because it adds a little work to every request.
2. Open the app that answers the request. After a minute of traffic, **Requests to this app** lists each route (`POST /checkout`) with its requests, its average time, p95 and p99, and its share of 5xx answers.
3. Under **Functions**, type the name of the function that handles that route into the filter box, press Enter, and click it (not sure of its name? Search your code for the route). Its panel shows where its time went and **Its steps**: each function it called, with the time per call. The step with the biggest share is the one to look at; click it to go deeper.
4. The time goes to another service? **open ↗** beside a function opens its own page, which names each destination by its port: Postgres :5432, a service on :8080. If that service is yours, open its app and start again there.

If you know the function already, start at step 3: that needs no setting. The list of endpoints covers plain HTTP/1.x, also behind a proxy that ends HTTPS, but not HTTP/2 or gRPC. In Node.js and Python's asyncio, the function behind a wait needs the [SDK](#optional-sdks-for-async-calls-and-memory).

### You do not know yet where the time goes

1. The Apps page has every container on the host, one row each, with its CPU, network calls, disk flushes and time waiting. Sort by **Waiting** to find the app that spends the most time waiting on others. Services outside containers (`shop.service`) are there too; on a host that also runs containers, tick **Show services of the host** to see them.
2. Open that app. The line at the top names the **Biggest wait in your code**. **Functions** lists each function with its CPU, its network waits and its disk flushes, each as calls × time per call. **Peak times** shows when each was highest.
3. Click a function to see where its time went. A click on one of **Its steps** goes down to what it called; **Called by** goes up.
4. **Flame graphs**, at the bottom of the app page, show every call path, one graph for each kind of wait.
5. **Health** says for each host when its last CPU samples and its last waits arrived, and whether the collector kept up. Green means you can trust the numbers.

Questions teams usually answer in the first hour:

- Which endpoint is slow because of the database, and which because of another service it calls?
- Which function makes the most database calls per request (an N+1 query shows as one function with many short calls)?
- Is a slow request waiting, or computing? CPU and waits are on the same row.
- Which function writes to disk with `fsync`, and how long each flush takes?

Want a known answer first? The demo shop has four functions that are slow on purpose. With a copy of the repository: `docker compose -f deploy/demo/compose.yml up -d --build`, then look for `demo-shop` on the Apps page (`main.listProducts` waits about 30 ms per call on the database).

How far back you can look depends on the Parca server. The one that the install starts keeps everything in memory: a day or two of data, then it drops all of it at once and starts again, and a restart or `docker compose down` loses it too. To keep more, [store it on a volume](docs/install.md#parcas-memory-and-retention).

## Optional: SDKs for async calls and memory

Start without an SDK. Add one only when an app's waits show on the Apps page but no function is named: typically Node.js and Python's asyncio, where a function starts a database call and returns before the reply comes. It also times gRPC calls in Node.js and Python, and adds memory per function (Bun: the heap total only). **Bun apps need none:** the collector names their functions from outside ([how, and what is missing](docs/overview.md#how-bun-is-profiled)).

An SDK is one file or package loaded when the app starts; your code does not change. It is off unless `PRIOBY_SDK_ENABLED=1`, and it sends straight to the same Parca server. The Node.js and Bun SDK is on npm; the others are not on their registries yet: take them from the repository.

| Language | Get it | Load it |
| --- | --- | --- |
| Node.js | `npm install prioby` | `node --require prioby server.js` |
| Bun | `bun add prioby` | `BUN_JSC_useSamplingProfiler=1 BUN_JSC_useTailCalls=0 bun --preload prioby server.ts` |
| Python | `pip install ./sdk/python` | `prioby-run` in front of the start command: `prioby-run uvicorn main:app` |
| Ruby | copy the file `sdk/ruby/lib/prioby.rb` | `RUBYOPT=-r/opt/prioby/prioby.rb` in the app's environment |
| Java | `sh sdk/java/build.sh` (needs Docker) builds `prioby.jar` | `java -javaagent:/opt/prioby/prioby.jar -jar app.jar` |
| .NET | `sh sdk/dotnet/build.sh` (needs Docker) builds a folder | `DOTNET_STARTUP_HOOKS=/opt/prioby/Prioby.dll dotnet app.dll` |

Set these next to it:

```ini
PRIOBY_SDK_ENABLED=1
PRIOBY_SERVER=http://<parca-host>:7070
PRIOBY_SERVICE=checkout
PRIOBY_VERSION=1.4.2
```

The app must be able to reach `PRIOBY_SERVER`: with the Parca of Option 1, an app in a container joins the Docker network `prioby_default` and uses `http://parca:7070` ([which address](docs/sdk/README.md#reaching-the-parca-server)). `PRIOBY_SERVICE` is your name for the app, `PRIOBY_VERSION` its build, to compare before and after. At start the app prints one line, for example `prioby: sdk 1.5.0 on, sending to http://parca:7070; hooks: pg, fetch, http, https, fs; memory: on`. No line means it did not load. If anything fails, the SDK switches itself off and the app runs on unchanged.

A timed call costs the app about 0.1 to 3 µs of CPU, depending on the language. Memory costs more in Python, Ruby and .NET, so it is off there unless `PRIOBY_MEMORY=1`. Steps, settings and measured cost per language: [SDK guide](docs/sdk/README.md).

## Before vs after a deploy

The value grows with your second deploy: Prioby compares two builds and names the functions that got slower. It is built to raise few false alarms, so it finds most big changes (a query that takes five times as long, an N+1 query) and lets most small ones pass: [what it finds, and with how much traffic](docs/compare.md#how-much-traffic-it-needs).

1. **Label your builds** (optional on the page, needed to compare by version in CI). Set `org.opencontainers.image.version` on the app's container (in the image, or `docker run --label org.opencontainers.image.version=1.4.2`); on Kubernetes, `app.kubernetes.io/version` on the pod.
2. **Compare on the page.** Open the app and click **Did it get slower?**. Prioby compares the two latest builds or, with no version label, the time before and after the latest restart, which it finds by itself. The answer is one line: "2.0 is slower than 1.0" or "shop got slower after the restart at 16:15", with the functions that got more than 25% slower for the same work and what to look at next, or "2.0 is not slower than 1.0", or that it cannot tell, and why. Something else changed? Pick the time, and it compares before and after.

   Give each build ten minutes of traffic or more, and compare on the same day: the Parca server of the install does not hold last week's build unless you [store its data on a volume](docs/install.md#parcas-memory-and-retention).
3. **Gate it in CI.** The same check runs as a script (Node 20.3 or newer, nothing to install) and fails the job when a function got slower:

```sh
curl -fsSLO https://raw.githubusercontent.com/kalyanChowdary2000/prioby-profiler/main/tools/compare/compare.mjs
node compare.mjs --parca http://<parca-host>:7070 --container shop \
  --a version=1.4.1 --b version=1.4.2 --since 2h --fail-over 25
```

It exits 0 when nothing got slower, 1 when a function did, and 2 when it could not compare. A ready GitHub Action writes the answer as a pull request comment. One slow minute, a few very slow calls, other traffic, and disk and CPU-queue times that follow the host fail nothing. Details: [compare guide](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/compare.md).

## Cost, safety and privacy

**Cost.** On a host with 6 CPUs and four busy apps, v1.4.0 used about 2.3% of one CPU core in all: 1.3% in the collector and 1.0% in the kernel. v1.3.1 took 2.6% next to it, and 3.5% in a test earlier that day. The apps, each held to 0.75 CPU, served at most 1.3% fewer requests, no more than they vary by themselves. On the same computer with other work beside it, the same test took 9% of one core with v1.3.0, which costs the same, and the apps served 0 to 5% fewer requests. The last version that needed a Parca agent (v1.2.1) used 20% and 52%. How it was measured, and what to expect on your host: [overhead](docs/numbers.md#overhead). The collector times every wait in the kernel but reads the stack of only a few of them, about 2 a second on each CPU for each kind, so a busier app does not make it much more expensive. The probes that cost more (locks, file reads and writes, CPU queue) are off by default; with six of them on, Prioby used 11% of one core and the apps served 0 to 3% fewer requests (v1.3.0 with other work on the computer: 31%, and 6 to 20% fewer).

**What it can access.** The collector runs without `--privileged`, with seven named capabilities, every other one dropped, and a read-only file system; [SECURITY.md](SECURITY.md) says what each is for. It sees every process on the host. It reads the Docker socket read-only for container names; remove that mount and containers show under the first 12 digits of their ID.

**What leaves the host.** Profiles only, and only to your Parca server: function names, file paths and line numbers, process and container names (on Kubernetes also the pod's labels), destination ports (not addresses) and wait times. No SQL text, parameters, URLs, headers or request bodies: to tell requests apart, the kernel probe looks at the first bytes of each one, and only a number made from them leaves the kernel. With the list of endpoints on (`PRIOBY_IN=true`), the method and path of incoming requests are sent too, without the query string and with numbers and long IDs replaced (`GET /orders/:id`); a name in a path (`/users/anna`) is sent as it is. The optional SDKs add the kind of statement (`SELECT orders`). Nothing is sent to us or to any third party.

**Keep two ports private.** Parca has no login: anyone who reaches port 7070 can read and write profiles. The Prioby page has no login unless you set `UI_USER` and `UI_PASSWORD`. The Docker install binds both to 127.0.0.1; on a shared network, use a firewall, or the token-checking proxy of the [install guide](docs/install.md#protect-parca).

## If something looks wrong

| What you see | What to do |
| --- | --- |
| `prioby` is not `healthy` | `docker compose logs prioby`: a line starting with `FAIL` names what the host is missing (old kernel, no BTF, a missing capability, the [setting that Debian needs](docs/install.md#before-you-start)) |
| An app is listed but its waits are empty | Send it some traffic: waits appear only once it makes network calls or disk flushes, about 10 s later |
| Calls to one service are missing | HTTP/2 (gRPC), WebSocket and message queues are not timed from outside. **Health** lists such connections, with the program, the port and the reason |
| Waits are under library functions, not yours | The app makes the call from a background thread or async code (Node.js, async Rust, Java's Netty). Add the SDK for Node.js, Python, Ruby or Java |
| Functions show as a file in brackets (`[shop]`) | That C, C++ or Rust program was stripped of its symbols. Ship it with its symbol table |
| Compare shows only one build | Your builds need a version label (see "Before vs after a deploy"), or compare two time ranges |

More cases: [troubleshooting](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/troubleshooting.md).

**Remove it.** Docker: `docker compose down` in the folder you installed from. Kubernetes: `kubectl delete -f $R/ui.yaml -f $R/prioby.yaml` after the line `R=…` of Option 4 (or `helm uninstall prioby -n parca`). systemd: `sudo systemctl disable --now prioby`. Nothing is left in your apps, because nothing was added to them.

**Tell us what you found.** Open an issue on [GitHub](https://github.com/kalyanChowdary2000/prioby-profiler/issues) with:

- the output of `prioby -check`, the last 50 lines of `docker compose logs prioby`, `uname -r` and the CPU type;
- how you installed it (Docker, Kubernetes, systemd) and the languages of your apps;
- one function Prioby helped you find, or one it should have named and did not.

Report security problems privately, as [SECURITY.md](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/SECURITY.md) says, not in a public issue.
