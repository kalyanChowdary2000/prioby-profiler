# How to use Prioby

This is the whole guide in one place: what runs where, how to install it on one Docker host or on Kubernetes, when your app needs an SDK and how to add one, how to read the results, and how to gate a deploy. Each section links to the detailed page.

**Contents**

1. [What Prioby is, in one minute](#1-what-prioby-is-in-one-minute)
2. [Pick your setup](#2-pick-your-setup)
3. [One Docker host](#3-one-docker-host)
4. [Kubernetes](#4-kubernetes)
5. [Do you need an SDK?](#5-do-you-need-an-sdk)
6. [Add an SDK to your app](#6-add-an-sdk-to-your-app)
7. [Find the slow function](#7-find-the-slow-function)
8. [Before and after a deploy](#8-before-and-after-a-deploy)
9. [Keep it healthy](#9-keep-it-healthy)
10. [Remove it](#10-remove-it)

## 1. What Prioby is, in one minute

Your app is slow, and a CPU profiler shows nothing: the time goes to **waiting**, on the database, on another service, or on the disk. Prioby times every one of those waits in the Linux kernel and names the function in your code that caused it. Your app's code does not change.

| Part | What it does | Where it runs |
|---|---|---|
| **Prioby collector** (`prioby`) | times every network call and disk flush (`fsync`), samples the CPU, and names the function behind each; on request also lock waits, file reads and writes and more ([flags](install.md#flags)) | one per host or node |
| **Parca server** (open source, v0.30.1) | stores the profiles; the Prioby page and the compare script read it | one, anywhere the hosts can reach |
| **Prioby page** | where you read the results: apps, functions, time per call, flame graphs, compare, health | one, next to the Parca server |
| **SDKs** (optional) | a small library loaded into your app, for what the kernel cannot see: async calls and memory | inside your app's process |
| **Compare script** (`tools/compare/compare.mjs`) | the answer of the Compare page in a terminal, and a pass or fail gate for CI | in your CI job, or on your laptop |

The collector sees every process on the host, in every container and outside them. You do not install anything per app, except an SDK where you want one (section 5).

## 2. Pick your setup

| You have | Do this | Time |
|---|---|---|
| A Linux machine (or a Mac with Docker Desktop) and want to try it | [Quick start](quickstart.md): Prioby, a Parca server and a demo shop with known slow functions | 5 minutes |
| Docker hosts running your apps | [Section 3](#3-one-docker-host): one Compose file per host | 5 minutes |
| A Kubernetes cluster | [Section 4](#4-kubernetes): one manifest for the collector, one for the page | 15 minutes |
| Hosts without Docker | [systemd](systemd.md): one static binary per host | 10 minutes |
| A Parca server already | [Existing Parca](existing-parca.md): point the collector at it. An agent of your own can stay | 5 minutes |

Before any of them, check the host: Linux 5.10 or newer with BTF (`ls /sys/kernel/btf/vmlinux` lists a file), arm64 or x86_64; on Debian and older Ubuntu kernels [one setting](install.md#before-you-start); for the Compose file, Docker Engine 25 or newer (`docker version`). Not supported: GKE Autopilot, AWS Fargate. Details: [support](support.md).

## 3. One Docker host

```sh
mkdir prioby && cd prioby
curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.5.0/compose.yml
echo COMPOSE_PROFILES=parca > .env && docker compose up -d
```

This starts a Parca server on this machine too. For one elsewhere, the last line is `echo PARCA=10.0.0.5:7070 > .env && docker compose up -d`. Then:

```sh
docker compose ps
```

`prioby` and `ui` turn healthy within a minute. Open **http://localhost:7171**. The page and Parca's port listen on 127.0.0.1 only: from another computer, `ssh -L 7171:localhost:7171 <server>`. Not healthy? `docker compose logs prioby` says what the host is missing ([troubleshooting](troubleshooting.md)).

**Several hosts.** One host holds the Parca server, and the others send to it. On the first, add `PARCA_BIND=<its private address>` to `.env` and run `docker compose up -d` again: until then its Parca accepts connections from that host only. Compose starts Parca anew for that, and the profiles it held in memory are gone: with several servers in mind, set it before the first start. Parca has no login, so let only your servers reach port 7070 ([protect Parca](install.md#protect-parca)). On every other host, use the same `compose.yml` with `PARCA=<that address>:7070` in `.env`. Each host's data carries its own name in the label `node`. Any host's page shows them all, because they all read the same Parca; in **Health**, a collector's own report is shown for the page's own host only.

**Settings** are lines in `.env`, where an upgrade finds them again; what there is to set: [install](install.md).

**How far back you can look.** The Parca server that this file starts keeps everything in memory: a day or two of data, then it drops all of it at once and starts again, and a restart or `docker compose down` loses it too. To keep more, [store it on a volume](install.md#parcas-memory-and-retention).

### Your apps

Nothing to change. A container shows under its name. A service outside containers shows under its systemd name (`shop.service`), and what a user started by hand as `user-1000.slice`: both are apps like any other on the page.

Give each build a version, so that Compare can tell builds apart: `docker run --label org.opencontainers.image.version=1.4.2 …`, or `LABEL org.opencontainers.image.version=1.4.2` in the image, or `labels:` in your Compose file.

## 4. Kubernetes

> **Status:** tested in small clusters (k3s, kind, k3d), **not yet in a managed one** such as EKS, GKE or AKS ([details](kubernetes.md#status)).

Everything goes in the namespace `parca`:

| Object | Kind | What it does |
|---|---|---|
| `parca` | Deployment and Service, port 7070 (Parca's own manifest) | stores everything; the only thing every other part talks to |
| `prioby` | DaemonSet: one pod per node, with a ServiceAccount and a ClusterRole | the waits and the CPU of every pod on its node |
| `prioby-status` | headless Service, port 9464 | one DNS name that resolves to every collector pod |
| `prioby-ui` | Deployment and Service, port 7171 | the Prioby page |

```mermaid
flowchart TB
    subgraph n1["Node 1"]
        a1["app pods"]
        p1["prioby pod<br/>hostPID"]
    end
    subgraph n2["Node 2"]
        a2["app pods"]
        p2["prioby pod<br/>hostPID"]
    end
    k8s["Kubernetes API"]
    parca[("Service parca:7070<br/>Parca server")]
    ui["Service prioby-ui:7171<br/>Prioby page"]
    st["headless Service<br/>prioby-status:9464"]
    p1 & p2 -- "waits and CPU, every 10 s" --> parca
    a1 & a2 -. "SDK data, optional" .-> parca
    p1 & p2 -- "pods on my node?" --> k8s
    ui -- "query API" --> parca
    ui -- "/status of each collector" --> st
    st -.-> p1 & p2
```

1. **On each node** the collector sees every process through the kernel (`hostPID: true`). It does not talk to your app pods.
2. **It asks the Kubernetes API** for the pods on its own node, matches each process to its pod by the container ID, and labels each profile with `node`, `namespace`, `workload`, `pod`, `container`, `container_id`, and `version` from the pod label `app.kubernetes.io/version`.
3. **Every 10 seconds** it sends its profiles to the Parca Service.
4. **Apps with an SDK** send their own data from inside the pod straight to the Parca Service (section 6).
5. **The page** adds up all replicas of an app: a function that ran in 6 replicas on 3 nodes shows once, with all its calls.

The commands, the Helm chart and a login for the page: [install on Kubernetes](kubernetes.md). What the collector is allowed to do: [the manifest](kubernetes.md#what-the-manifest-asks-for) and [SECURITY.md](../SECURITY.md). If your cluster has network policies, allow collectors, SDK pods and `prioby-ui` to reach `parca` on 7070, and `prioby-ui` to reach the collector pods on 9464.

Your pods need no change. For Compare, label each pod with its build:

```yaml
metadata:
  labels:
    app.kubernetes.io/version: "1.4.2"
```

## 5. Do you need an SDK?

Most apps do not. The collector names the function of every call whose thread waits for the reply. An SDK adds what the kernel cannot see:

- **Async calls**: a function starts a database or HTTP call and returns before the answer comes. In the kernel the wait then belongs to the event loop, not to your function. The SDK records it under the function that started the call.
- **Calls on shared connections**: gRPC (HTTP/2) carries many calls at once, and so do ioredis and node-redis when an app makes calls at the same time, so the collector does not time them from outside. The SDK does, where it hooks the client library.
- **Memory per function**, from the language runtime's own heap profiler.

| Language | Without an SDK | Add the SDK when you want | SDK |
|---|---|---|---|
| Go | database, network and disk named; `net/http` and gRPC client calls too (kernel 6.6+) | nothing | none: Go's memory comes from its own pprof endpoint ([how](install.md#gos-own-profiles-pprof)) |
| Rust | database, disk and blocking network named; async HTTP (tokio) per app only | nothing | none |
| .NET | database, network and disk named, blocking and async | memory, exact call counts | [.NET](sdk/dotnet.md) |
| Java | database (JDBC), disk and blocking network named | calls of the async `HttpClient`, the wait for a pool's connection, memory | [Java](sdk/java.md) |
| Python | database, network and disk named in threaded apps; in asyncio apps about one call in five has no function | every asyncio call, gRPC, memory | [Python](sdk/python.md) |
| Ruby | database, network and disk named | the query or command of each call, fibers (Falcon, `async`), memory | [Ruby](sdk/ruby.md) |
| PHP, Perl | network, disk and CPU named (tried with small scripts) | nothing | none |
| Node.js | CPU and `fsyncSync` named; database, network and other disk flushes per app | **the function behind every database, HTTP and gRPC call**, memory | [Node.js](sdk/node.md) |
| Bun | CPU and, with `await`, database, Redis and HTTP waits by function ([needs](overview.md#how-bun-is-profiled)) | callbacks, file syncs, the heap's size | [Bun](sdk/node.md#bun) |

In short: **Node.js and asyncio apps need the SDK** to see which function waits on the database or another service, and so do **gRPC clients in Python and Node.js**. What an SDK costs an app, per language: [SDK guide](sdk/README.md#cost-measured-in-the-lab).

## 6. Add an SDK to your app

Each SDK is off unless `PRIOBY_SDK_ENABLED=1`, and never stops your app: if it cannot start, it prints one line and the app runs on. The one exception is a start line that points to a file the image does not have (the runtime itself refuses to start), so copy the SDK into the image next to the line that loads it. The SDKs carry the release's version. The Node.js and Bun SDK is also on npm (`npm install prioby`, [node.md](sdk/node.md#turn-it-on)); copy the others from this repository ([docs/sdk/](sdk/README.md)).

### Three steps

**1. Put the SDK in the image and load it** with one line in how the app starts:

| Language | Copy into the image | Load it |
|---|---|---|
| Node.js | `sdk/node/index.cjs` | `NODE_OPTIONS="--require /opt/prioby/index.cjs"` |
| Bun | nothing: `bun add prioby` in the app's folder | `BUN_OPTIONS=--preload=prioby` (with `=`), `BUN_JSC_useSamplingProfiler=1` and `BUN_JSC_useTailCalls=0`; the start command stays as it is ([Bun](sdk/node.md#bun)) |
| Python | `sdk/python`, then `pip install /opt/prioby` | `prioby-run` in front of the start command: `prioby-run uvicorn main:app` |
| Ruby | `sdk/ruby/lib/prioby.rb` | `RUBYOPT=-r/opt/prioby/prioby.rb` |
| Java | `sdk/java/build/prioby.jar` (built with `sh sdk/java/build.sh`) | `JAVA_TOOL_OPTIONS="-javaagent:/opt/prioby/prioby.jar"` |
| .NET | `sdk/dotnet/build/` (built with `sh sdk/dotnet/build.sh`) | `DOTNET_STARTUP_HOOKS=/opt/prioby/Prioby.dll` |

A Dockerfile for each language, worker processes and other ways to start: the language pages linked in the table of section 5.

**2. Set the environment:**

| Variable | Set it to |
|---|---|
| `PRIOBY_SDK_ENABLED` | `1` |
| `PRIOBY_SERVER` | the Parca server, as the app reaches it (below) |
| `PRIOBY_SERVICE` | your name for the app, for example `shop` |
| `PRIOBY_VERSION` | the build, for example `1.4.2` |
| `PRIOBY_TOKEN` | only for a proxy in front of Parca that wants a bearer token |

**3. Check the app's log** for the start-up line:

```
prioby: sdk 1.5.0 on, sending to http://parca:7070; hooks: pg, fetch, http, https, fs; memory: on
```

`hooks` lists the libraries it attached to in this process. After its first upload (every 10 seconds) open the app on the page: the line **Data from** shows **Prioby SDK** with a tick. All apps that send SDK data are listed at `#/sdk` (put it at the end of the page's address).

### Where `PRIOBY_SERVER` points

The SDK sends from inside your app, so the address must work from there:

| Your app runs | `PRIOBY_SERVER` |
|---|---|
| In a container on the Docker host whose Compose file runs the Parca server | `http://parca:7070`, with the container on the network `prioby_default` (`docker run --network prioby_default …`, or `networks: [prioby_default]` with `external: true` in your Compose file) |
| Directly on that host | `http://localhost:7070`; if `PARCA_BIND` is set, that address instead of `localhost` |
| On another machine | your Parca server on your private network, for example `http://10.0.0.5:7070` |
| In a Kubernetes pod | the Parca Service: `http://parca.parca.svc.cluster.local:7070` with the install of section 4 |

A Kubernetes pod with the Node.js SDK:

```yaml
containers:
  - name: shop
    image: registry.example.com/shop:1.4.2   # its Dockerfile copies sdk/node/index.cjs to /opt/prioby/
    env:
      - { name: PRIOBY_SDK_ENABLED, value: "1" }
      - { name: PRIOBY_SERVER, value: "http://parca.parca.svc.cluster.local:7070" }
      - { name: PRIOBY_SERVICE, value: "shop" }
      - { name: PRIOBY_VERSION, value: "1.4.2" }
      - { name: NODE_OPTIONS, value: "--require /opt/prioby/index.cjs" }
```

Settings, hooks and limits of each SDK: [sdk/README.md](sdk/README.md).

## 7. Find the slow function

Open the Prioby page. The time range at the top right applies everywhere; on any chart, drag across a stretch to zoom into it.

### You know which page or endpoint is slow

If you know the function that handles it, open the app and go to step 3. If not, let Prioby list the endpoints first:

1. Add `PRIOBY_IN=true` to `.env` and run `docker compose up -d`. On Kubernetes, add `-in` to the collector's `args`, with systemd to `PRIOBY_FLAGS` ([flags](install.md#flags)). It is off by default because it adds a little work to every request ([what each probe costs](numbers.md#what-the-default-probes-cost-per-event)).
2. Open the app that answers the request. After a minute of traffic it has the table **Requests to this app**: each route (`POST /checkout`, ids shown as `:id`) with its requests, its share of 5xx answers, the average time, p50, p95 and p99.
3. Under **Functions**, type the name of the function that handles that route into the filter box (a part of it is enough; upper and lower case count) and press Enter. A function's time includes the functions it calls, so the handler shows what its requests wait for. Not sure of its name? Search your code for the route.
4. Click it. The panel shows where its time went, and **Its steps**: each function it called, with calls, time per call and its share. Click the biggest one, and go on until the step is a query, a request or your own code. **Called by** goes back up.
5. If the time goes to another service, **open ↗** beside the function opens its own page: **What its time is spent on** has a line for each destination, by port (Postgres :5432, a service on :8080). If that service is yours, open its app and start again there.

Each round trip is a call: a query in a transaction of its own, as many Python drivers send it, is three (`BEGIN`, the query, `COMMIT`), so compare a function's total time before its time per call.

The list covers plain HTTP/1.x, also behind a proxy that ends HTTPS; not HTTP/2 and gRPC servers. In Node.js and asyncio apps, the function behind a wait needs the SDK ([section 5](#5-do-you-need-an-sdk)).

### You do not know yet where the time goes

1. **Apps** has a row for every container, with its database and network calls, disk flushes and CPU; an app's builds are folded into its row. Sort by **Waiting**. Services outside containers are there too: on a host that also runs containers, tick **Show services of the host**.
2. Open the app: its **Biggest wait in your code**, its **Peak times**, then every function with its CPU and each kind of wait. It opens on your own code when it can tell which that is; the **Code** chips switch to another package or to all functions, and `&match=<regex>` in the address does the same for any pattern.
3. Click a function, and follow **Its steps** as above. The charts under **Over time** show when it got slower.
4. **Flame graphs** at the bottom of the app page show the call paths, one graph for each kind with functions. Click a box to zoom in; search by name.
5. Explore is for anything else: any profile type, any label (`dport` splits waits by destination port: 5432 Postgres, 3306 MySQL, 6379 Redis), any time range. It is not in the menu: put `#/explore` at the end of the page's address.

What each page shows: [ui.md](ui.md). What the numbers mean (exact counts versus samples, what a call is): [numbers.md](numbers.md).

## 8. Before and after a deploy

Give each build a version: the `org.opencontainers.image.version` label in Docker, `app.kubernetes.io/version` on the pod, or `PRIOBY_VERSION` for SDK data.

**On the page**: **Compare**, pick the app and what changed: two versions, one of its restarts (the page finds them by itself), or a time. The answer is at the top: slower, faster, not slower, or cannot tell, with the reason. A slower function comes with how much slower it got, where it is in the code and what to look at next. Below it, every function has its numbers before and after.

**In CI**: the same answer from a terminal. Node 20.3 or newer, no packages:

```sh
curl -fsSLO https://raw.githubusercontent.com/kalyanChowdary2000/prioby-profiler/main/tools/compare/compare.mjs
node compare.mjs --parca http://10.0.0.5:7070 --container shop \
  --a version=1.4.1 --b version=1.4.2 --since 2h --fail-over 25
```

It exits 0 when nothing got more than 25% slower for the same work, 1 when something did, and 2 when it could not compare. Keep the 25: one slow minute or a few very slow calls fail nothing, so it needs no tuning. Give each build ten minutes of traffic or more. It finds most big changes (a query that takes five times as long, an N+1 query) and lets most small ones pass, so "did not get slower" does not mean "equal": [how much traffic it needs, and what it finds](compare.md#how-much-traffic-it-needs).

**Compare while Parca still holds both builds.** With the Parca server of section 3 that is a day or two at most, unless its data is on a volume ([how](install.md#parcas-memory-and-retention)). Every option, and how it decides: [compare.md](compare.md).

## 9. Keep it healthy

- **Health** on the page: each collector's version, start-up checks, last write, write errors, and windows waiting or dropped while Parca is away, and when Parca last got data from each host.
- The collector keeps up to 5 minutes of data while Parca cannot be reached, and sends it when Parca is back.
- `prioby -check` on a host prints what it supports; the log prints `FAIL` lines at start.
- With `-metrics :9464` (on in the Compose file and the manifest) the collector also serves Prometheus metrics on `/metrics`: [install.md](install.md#flags).
- Upgrade: put the new release's `compose.yml` in place of the old one and run `docker compose up -d`; your settings stay in `.env` ([upgrade.md](upgrade.md)).
- Something missing: [troubleshooting.md](troubleshooting.md).

**Security in one paragraph**: the collector needs the host's PIDs and seven capabilities (all others dropped), not privileged mode; it sees the waits of every process on the host and sends function names, file paths and timings; no SQL text, request data, arguments or payloads (with `PRIOBY_IN=true` also the method and path of incoming requests, without the query string). Parca and its write endpoint have no login, and the Prioby page has none unless `UI_USER` or `UI_TOKEN` is set: keep them on a private network or behind an authenticating proxy. [SECURITY.md](../SECURITY.md).

## 10. Remove it

Docker, in the folder you installed from:

```sh
docker compose down
```

Kubernetes: [remove](kubernetes.md#remove). systemd: [upgrade and remove](systemd.md#upgrade-and-remove).

SDKs: remove the start-up line, or unset `PRIOBY_SDK_ENABLED`. Nothing stays on the host but the [setting for Debian or Ubuntu](upgrade.md#remove), if you made it; data already written stays in your Parca server until its retention removes it ([upgrade.md](upgrade.md)).
