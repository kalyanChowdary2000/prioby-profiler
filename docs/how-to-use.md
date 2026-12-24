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

It is made of parts that each do one job:

| Part | What it does | Where it runs |
|---|---|---|
| **Parca agent** (stock, v0.52.1) | samples what uses the CPU, per function | one per host or node |
| **Prioby collector** (`prioby`) | times every network round and disk flush (`fsync`), and names the function that waited; on request also lock waits, file reads and writes, and waits for a CPU (`-lock`, `-fileio`, `-runq`: [install.md](install.md#flags)) | one per host or node, next to the agent |
| **Parca server** (stock, v0.30.1) | stores everything the others send; the Prioby page and the compare script read it | one, anywhere the hosts can reach |
| **Prioby page** (`ui/`) | where you read the results: apps, functions, time per call, flame graphs, compare, host status | one, next to the Parca server |
| **SDKs** (optional) | a small library loaded into your app, for what the kernel cannot see: async calls and memory | inside your app's process |
| **Compare script** (`tools/compare/compare.mjs`) | the numbers of the Compare page in a terminal, and a pass or fail gate for CI | in your CI job, or on your laptop |

The collector and the agent see every process on the host, in every container. You do not install anything per app, except an SDK where you want one (section 5).

## 2. Pick your setup

| You have | Do this | Time |
|---|---|---|
| A Linux machine (or a Mac with Docker Desktop) and want to try it | [Quick start](quickstart.md): Prioby, a Parca server and a demo shop with known slow functions | 5 minutes |
| Docker hosts running your apps | [Section 3](#3-one-docker-host): one Compose command per host | 10 minutes |
| A Kubernetes cluster | [Section 4](#4-kubernetes): four `kubectl apply` steps | 15 minutes |
| A Parca server and agents already | [existing-parca.md](existing-parca.md): add the collector and three relabel rules | 10 minutes |

Before any of them, check the host: Linux 5.10 or newer with BTF (`ls /sys/kernel/btf/vmlinux` lists a file), arm64 or x86_64. Not supported: GKE Autopilot, Fargate; kind and other nodes whose PIDs are not the kernel's own only with collector v1.1.0 or later ([kubernetes.md](kubernetes.md#kind)). Details: [support.md](support.md).

Apps that run directly on the host, outside any container, are profiled too: they appear under their process name (the `comm` label) in **Explore**. The Apps list, the app page and Compare list containers only, because they group by the `container` label.

## 3. One Docker host

### What runs

```mermaid
flowchart LR
    subgraph host["Your Docker host"]
        apps["Your app containers<br/>(any Compose project)"]
        agent["parca-agent<br/>(stock)"]
        prioby["prioby<br/>collector"]
        ui["ui<br/>Prioby page :7171"]
        parca[("parca<br/>server :7070")]
    end
    apps -. "CPU samples, seen by the kernel" .-> agent
    apps -. "every wait, seen by the kernel" .-> prioby
    agent -- "profiles (gRPC)" --> parca
    prioby -- "profiles every 10 s (HTTP)" --> parca
    apps -- "SDK data, optional (HTTP)" --> parca
    parca -- "query API" --> ui
    prioby -- "/status :9464" --> ui
    you(["You, in a browser"]) --> ui
```

`deploy/compose.yml` starts the agent, the collector and the page (Compose project `prioby`). With `--profile parca` it also starts a Parca server for trying it out. That server keeps profiles in memory only (Parca's default, 512 MiB): they are lost when the container stops or restarts, and all of them are dropped at once when the memory is full (every hour or two on a busy host). For longer history, turn on its storage ([install](install.md#parcas-memory-and-retention)) or use your own Parca server ([existing Parca](existing-parca.md)).

### Install

The Compose file and its two config files, in one folder (the images are pulled from ghcr.io; nothing is built):

```sh
mkdir prioby && cd prioby
for f in compose.yml parca-agent.yaml parca.yaml; do curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.2.1/$f; done

# try it: also starts a Parca server on this machine
docker compose --profile parca up -d

# or: send to your own Parca server (one node name per host)
PARCA=10.0.0.5:7070 NODE_NAME=$(hostname) docker compose up -d

# this host already runs parca-agent: start only the collector and the page (existing-parca.md for the agent's labels)
PARCA=10.0.0.5:7070 NODE_NAME=$(hostname) docker compose up -d prioby ui
```

The commands below are written for a copy of this repository; in the folder with the three downloaded files, leave out `-f deploy/compose.yml`. Then:

```sh
docker compose -f deploy/compose.yml ps                 # prioby and ui turn healthy within a minute
docker compose -f deploy/compose.yml run --rm prioby -check -server http://parca:7070
```

`-check` prints one line per requirement, `ok`, `warn` or `FAIL`. A `FAIL` says what the host is missing ([troubleshooting](troubleshooting.md)). With your own Parca server, use its address after `-server`.

Open **http://localhost:7171**. The page and Parca's port listen on 127.0.0.1 only: from another computer, `ssh -L 7171:localhost:7171 <server>`.

### Several hosts

Run the same command on every host, with the same `PARCA` and its own `NODE_NAME`:

```sh
PARCA=10.0.0.5:7070 NODE_NAME=web-1 docker compose -f deploy/compose.yml up -d
```

Each host's collector and agent write to the one Parca server, with `node=web-1` on everything. Every host also runs its own page; open any one of them, since they all read the same Parca. On that page, **Hosts** shows the collector of its own host only, because the others' status ports are not published; the table of when Parca last received data, below it, lists every host.

### Your apps

Nothing to change. The collector reads each container's name from the Docker socket and labels its data `container=<name>`. Give each build a version, so that Compare can tell builds apart:

```sh
docker run --label org.opencontainers.image.version=1.4.2 …
```

or `LABEL org.opencontainers.image.version=1.4.2` in the image, or `labels:` in your Compose file.

All settings (`NODE_NAME`, `UI_PORT`, `PARCA_BIND`, `OFF_CPU`, `CPU_HZ`, `PRIOBY_CALLS`, `PRIOBY_TOKEN`) and the install without Compose: [install.md](install.md).

## 4. Kubernetes

> **Status:** tested end to end in a one-node kind cluster (2026-12-18) with collector v1.1.0 (before its release); **not yet on a real node**; a Helm chart renders the same objects. [kubernetes.md](kubernetes.md#status).

### What runs where

Everything goes in the namespace `parca`:

| Object | Kind | From | What it does |
|---|---|---|---|
| `parca` | Deployment and Service, port 7070 | Parca's manifest | stores everything; the only thing every other part talks to |
| `parca-agent` | DaemonSet: one pod per node | Parca's manifest, ConfigMap from `deploy/kubernetes/parca-agent-config.yaml` | CPU per function for every pod on its node |
| `prioby` | DaemonSet: one pod per node, with a ServiceAccount, ClusterRole and binding | `deploy/kubernetes/prioby.yaml` | the waits of every pod on its node |
| `prioby-status` | headless Service, port 9464 | `deploy/kubernetes/ui.yaml` | one DNS name that resolves to every collector pod |
| `prioby-ui` | Deployment and Service, port 7171 | `deploy/kubernetes/ui.yaml` | the Prioby page |

### How data moves between pods

```mermaid
flowchart TB
    subgraph n1["Node 1"]
        a1["app pods"]
        ag1["parca-agent pod"]
        p1["prioby pod<br/>hostPID"]
    end
    subgraph n2["Node 2"]
        a2["app pods"]
        ag2["parca-agent pod"]
        p2["prioby pod<br/>hostPID"]
    end
    k8s["Kubernetes API"]
    parca[("Service parca:7070<br/>Parca server")]
    ui["Service prioby-ui:7171<br/>Prioby page"]
    st["headless Service<br/>prioby-status:9464"]
    ag1 & ag2 -- "CPU profiles" --> parca
    p1 & p2 -- "waits, every 10 s" --> parca
    a1 & a2 -. "SDK data, optional" .-> parca
    p1 & p2 -- "pods on my node?" --> k8s
    ui -- "query API" --> parca
    ui -- "/status of each collector" --> st
    st -.-> p1 & p2
```

1. **On each node**, the agent and the collector see every process on that node through the kernel (`hostPID: true`). Neither one talks to your app pods.
2. **The collector asks the Kubernetes API** for the pods on its own node (`spec.nodeName`; it may only `get` and `list` pods). It matches each process to its pod by the container ID in the process's cgroup, and labels each profile with `node`, `namespace`, `pod`, `container`, `container_id`, and `version` from the pod label `app.kubernetes.io/version`.
3. **Every 10 seconds** each collector sends its waits to the Parca Service (`http://parca.parca.svc.cluster.local:7070`). The agent sends CPU profiles to the same Service, labelled by its relabel rules with the same `container`, `container_id` and `version`.
4. **Apps with an SDK** send their own data from inside the pod straight to the Parca Service (section 6). Each SDK reads its own container ID from `/proc/self/cgroup`.
5. **The Prioby page** reads Parca's query API, and asks every collector for its `/status`: the name `prioby-status` resolves to one address per collector pod, so the Hosts page has a row per node.

**How it becomes one answer.** Parca holds separate series from each node and each sender. The page puts them together at query time:

- You pick an app: a `container` name, and a `version` if you want one build.
- The page asks Parca which `container_id`s the agent saw for it in the time range: every replica, on every node.
- It selects the collector's waits and the SDK's data by those `container_id`s, so replicas on different nodes add up into one row per function.
- Time per call is the wait type divided by its `calls` type over the same selection: for example `prioby_net` `net_wait` ÷ `prioby_net` `calls`.

So a function that ran in 6 replicas on 3 nodes shows once, with all its calls.

### Install

```sh
# 1. Parca server and agent, as Parca documents them
kubectl apply -f https://github.com/parca-dev/parca/releases/download/v0.30.1/kubernetes-manifest.yaml
kubectl apply -f https://github.com/parca-dev/parca-agent/releases/download/v0.52.1/kubernetes-manifest.yaml

# 2. the agent's labels that join its profiles to Prioby's
kubectl apply -f deploy/kubernetes/parca-agent-config.yaml
kubectl -n parca rollout restart daemonset/parca-agent

# 3. the collector on every node
kubectl apply -f deploy/kubernetes/prioby.yaml
kubectl -n parca rollout status daemonset/prioby

# 4. the Prioby page
kubectl apply -f deploy/kubernetes/ui.yaml
kubectl -n parca port-forward svc/prioby-ui 7171 &
```

If the first command says `namespaces "parca" not found`, run it again (Parca's manifest creates the namespace after the objects in it). Then open http://localhost:7171.

Check a node:

```sh
kubectl -n parca exec ds/prioby -- /prioby -check -server http://parca.parca.svc.cluster.local:7070
kubectl -n parca logs ds/prioby        # probe fsync_wait attached, probe net_wait attached
```

### Your pods

Nothing to change for the waits and the CPU. For Compare, label each pod with its build:

```yaml
metadata:
  labels:
    app.kubernetes.io/version: "1.4.2"
```

What the collector is allowed to do (`hostPID`, seven capabilities with all others dropped, not privileged, read-only cgroup mount): [kubernetes.md](kubernetes.md#what-the-manifest-asks-for) and [SECURITY.md](../SECURITY.md). If your cluster has network policies, allow: collectors, agents and SDK pods to the `parca` Service on 7070; the `prioby-ui` pod to `parca` on 7070 and to the collector pods on 9464.

## 5. Do you need an SDK?

Most apps do not. The collector names waits from the kernel, and that covers blocking calls in every language. An SDK adds two things the kernel cannot see:

- **Async waits**: a function starts a database or HTTP call and returns before the answer comes. In the kernel the wait then belongs to the event loop, not to your function. The SDK records it under the function that started the call.
- **Memory per function**, from the language runtime's own heap profiler.

What you get without and with an SDK, measured in this repository's lab ([support.md](support.md#what-you-get-per-language)):

| Language | Without an SDK | Add the SDK when you want | SDK |
|---|---|---|---|
| Go | database, disk, gRPC and `net/http` client calls named (gRPC and HTTP: kernel 6.6+) | — | none: Go's memory comes from its own pprof endpoint |
| Rust | database, disk and blocking network named | — | none |
| .NET | database, network and disk named, blocking and async | memory (bytes allocated, with `PRIOBY_MEMORY=1`) | [.NET](sdk/dotnet.md) |
| Java | database and disk named; HTTP timed per app (the stock agent's off-CPU data names it) | async `HttpClient` calls named, memory (bytes allocated) | [Java](sdk/java.md) |
| Python | database, network and disk named, blocking and asyncio | named `asyncpg`, `psycopg`, `redis.asyncio`, `aiohttp`, `httpx` and gRPC (`grpcio`) calls; memory with `PRIOBY_MEMORY=1` (bytes allocated in a short window and still alive) | [Python](sdk/python.md) |
| Ruby | database, network and disk named | `pg`, `mysql2`, `trilogy`, `redis-client` and `Net::HTTP` from the SDK too, with the query or command as `operation`; memory with `PRIOBY_MEMORY=1` (bytes allocated in a short window and still alive) | [Ruby](sdk/ruby.md) |
| Node.js | disk named; database and network timed per app and port, not per function | **database (`pg`, `mysql2`, `ioredis`, node-redis, `mongodb`, Prisma, drizzle-orm), HTTP (`fetch`, `undici`, `http`, `https`) and gRPC (`@grpc/grpc-js`) calls named**, memory (live bytes) | [Node.js](sdk/node.md) |
| Bun | disk counted; database and network per app; CPU not named | **CPU per JavaScript function**, the same calls as Node.js plus `Bun.sql`, postgres.js and `Bun.redis` named (memory: heap total only) | [Bun](sdk/node.md#bun) |

In short: **Node.js and Bun apps need the SDK** to see which function waits on the database or another service. **gRPC clients in Python and Node.js need it too**: the collector does not time HTTP/2 connections, because one connection carries many calls at once; Go gRPC clients are timed without an SDK. Other languages need it only for memory, or for the async calls listed.

The cost, measured with the same load with the SDK off and on: within ±2.3% of requests served for Node.js, Bun, Ruby, Java and .NET (.NET also used 55 MiB more memory); Python lost 19% to 28% in a worst case built to allocate a lot (async hooks alone, without memory: 5%). The full table: [sdk/README.md](sdk/README.md#cost-measured-in-the-lab).

## 6. Add an SDK to your app

Each SDK is off unless `PRIOBY_SDK_ENABLED=1`, and never stops your app: if it cannot start, it prints one line and the app runs on. The one exception is a start line that points to a file the image does not have (the runtime itself refuses to start), so copy the SDK into the image next to the line that loads it. The SDKs carry the release's version. The Node.js and Bun SDK is also on npm (`npm install prioby`, [node.md](sdk/node.md#turn-it-on)); copy the others from this repository ([docs/sdk/](sdk/README.md)).

### Three steps

**1. Put the SDK in the image and load it** with one line in how the app starts:

| Language | Copy into the image | Load it |
|---|---|---|
| Node.js | `sdk/node/index.cjs` | `NODE_OPTIONS="--require /opt/prioby/index.cjs"` |
| Bun | `sdk/node/index.cjs` | `BUN_OPTIONS=--preload=/opt/prioby/index.cjs` (with `=`), `BUN_JSC_useSamplingProfiler=1` and `BUN_JSC_useTailCalls=0`; the start command stays as it is ([Bun](sdk/node.md#bun)) |
| Python | `sdk/python`, then `pip install /opt/prioby` | `prioby-run app.py` (or `python -m prioby -m gunicorn …`) |
| Ruby | `sdk/ruby` | `RUBYLIB=/opt/prioby/lib RUBYOPT=-rprioby` |
| Java | `sdk/java/build/prioby.jar` (built with `sh sdk/java/build.sh`) | `JAVA_TOOL_OPTIONS="-javaagent:/opt/prioby/prioby.jar"` |
| .NET | `sdk/dotnet/build/` (built with `sh sdk/dotnet/build.sh`) | `DOTNET_STARTUP_HOOKS=/opt/prioby/Prioby.dll` |

Forking servers (gunicorn, Puma, Unicorn, PM2 cluster mode), `sitecustomize` for Python processes that are spawned rather than forked, and a Dockerfile for each language: the language pages linked in the table of section 5.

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
prioby: sdk 1.2.1 on, sending to http://parca:7070; hooks: pg, fetch, http, https, fs; memory: on
```

`hooks` lists the libraries it attached to in this process. After its first upload (every 10 seconds) the app is on the page's **SDK data** list.

### Where `PRIOBY_SERVER` points

The SDK sends from inside your app, so the address must work from there:

| Your app runs | `PRIOBY_SERVER` |
|---|---|
| In a container on the same Docker host as the `--profile parca` server | `http://parca:7070`, with the container on the network `prioby_default` (`docker run --network prioby_default …`, or `networks: [prioby_default]` with `external: true` in your Compose file) |
| Directly on that host | `http://localhost:7070` |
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

1. **Apps**: every container with its database and network calls, disk flushes and CPU, one row per build. Pick the slow one.
2. **The app**: what it spends its time on, its peak times, then every function with its CPU and each kind of wait. It opens on your own code when it can tell (Go's `main`, a namespace named like the container); the **Code** chips switch to another package or to all functions, and `&match=<regex>` in the address does the same for any pattern.
3. **Click a function**: its calls and time per call over time (a step in the chart is when it got slower), **Called from** and **Calls into**, its file and lines.
4. **Flame graphs** at the bottom of the app page (one per kind with functions), or **Explore**: the call paths. Click a box to zoom in and open that function's panel; search by name.
5. **Explore** for anything else: any profile type, any label (`dport` splits waits by destination port: 5432 Postgres, 3306 MySQL, 6379 Redis), any time range.

What each page shows: [ui.md](ui.md). What the numbers mean (exact counts versus samples, what a call is): [numbers.md](numbers.md).

## 8. Before and after a deploy

Give each build a version: the `org.opencontainers.image.version` label in Docker, `app.kubernetes.io/version` on the pod, or `PRIOBY_VERSION` for SDK data.

**On the page**: **Compare**, pick the app and the two versions. Every function gets its time per call for A and B and the change. The gate at the top says pass or fail at your threshold. At the bottom, a flame graph of build B colored by what grew (red) and shrank (green).

**In CI**: the same numbers and the same gate, from a terminal. Node 20.3 or newer, no packages:

```sh
node tools/compare/compare.mjs --parca http://10.0.0.5:7070 --container shop \
  --a version=1.4.1 --b version=1.4.2 --since 2h --match 'shop' --fail-over 25
```

It exits 1 and names the functions when one got more than 25% worse per call, 2 when it cannot run. Set the threshold above your noise: disk flushes of unchanged code moved by about 20% between runs in the lab. Every option: [compare.md](compare.md).

## 9. Keep it healthy

- **Hosts** on the page: each collector's version, start-up checks, last write, write errors, and windows waiting or dropped while Parca is away. Then when Parca last received data from each host's agent and collector.
- The collector keeps up to 5 minutes of data while Parca cannot be reached, and sends it when Parca is back. In the end-to-end test, Parca was stopped for 40 seconds: the collector held its windows, sent them afterwards and dropped none.
- `prioby -check` on a host prints what it supports; the log prints `FAIL` lines at start.
- With `-metrics :9464` (on in the Compose file and the manifest) the collector also serves Prometheus metrics on `/metrics`: [install.md](install.md#flags).
- Upgrade: take the new release's `compose.yml` and run `up -d` ([upgrade.md](upgrade.md)).
- Something missing: [troubleshooting.md](troubleshooting.md).

**Security in one paragraph**: the collector needs `hostPID` and seven capabilities (all others dropped), not privileged mode; it reads the waits of every process on the host and sends function names, file paths and timings; no SQL text, request data, arguments or payloads. Parca and its write endpoint have no login, and the Prioby page has none unless `UI_USER` or `UI_TOKEN` is set: keep them on a private network or behind an authenticating proxy. [SECURITY.md](../SECURITY.md).

## 10. Remove it

Docker:

```sh
docker compose -f deploy/compose.yml --profile parca down
```

Kubernetes:

```sh
kubectl delete -f deploy/kubernetes/ui.yaml -f deploy/kubernetes/prioby.yaml
```

SDKs: remove the start-up line, or unset `PRIOBY_SDK_ENABLED`. Nothing stays on the host; data already written stays in your Parca server until its retention removes it ([upgrade.md](upgrade.md)).
