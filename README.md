<div align="center">

# Prioby

**See the exact function behind every slow wait: database, network, disk.**<br>
eBPF, no code changes, any language. Runs beside the stock Parca agent.

[![Release](https://img.shields.io/github/v/release/kalyanChowdary2000/prioby-profiler?color=0b7a5c)](https://github.com/kalyanChowdary2000/prioby-profiler/releases/latest)
[![CI](https://github.com/kalyanChowdary2000/prioby-profiler/actions/workflows/ci.yml/badge.svg)](https://github.com/kalyanChowdary2000/prioby-profiler/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/kalyanChowdary2000/prioby-profiler)](LICENSE)
![Linux | eBPF](https://img.shields.io/badge/Linux-eBPF-1f6feb)
![x86_64 | arm64](https://img.shields.io/badge/x86__64%20%7C%20arm64-supported-555)

[Install](#install) · [Your first hour](#your-first-hour-where-to-look) · [SDKs](#optional-sdks-for-async-calls-and-memory) · [Before vs after a deploy](#before-vs-after-a-deploy) · [Cost and privacy](#cost-safety-and-privacy) · [All docs](docs/README.md)

<img src="docs/img/readme-app.png" alt="The Prioby page for one app: its biggest wait named in one line (main.getShippingQuote, 62 ms per call), then CPU, network and disk per call, and when each peaked" width="900">

</div>

## What Prioby shows you

Prioby names the function in your app that waits on the database, the network or the disk, with the time per call and the number of calls. "The checkout page is slow" becomes "`listProducts` waits 31 ms per call on the database, 3,690 calls in 45 seconds".

It runs beside your apps, not inside them. You don't change your code or rebuild your images, and you don't restart your apps to start it. Each Linux host runs a small Prioby collector next to the stock Parca agent. Both send their data to a Parca server, and the Prioby page shows it per app and per function.

```mermaid
flowchart LR
    subgraph host["Each Linux host"]
        direction TB
        apps["Your apps<br/>code unchanged; optional SDK: async calls, memory"]
        kernel["Linux kernel<br/>sees every wait and every CPU sample"]
        agent["Parca agent (stock)<br/>CPU per function"]
        collector["Prioby collector<br/>waits per function<br/>database, network, disk"]
        apps --> kernel
        kernel -- "CPU samples" --> agent
        kernel -- "each wait, timed" --> collector
    end
    parca[("Parca server<br/>stores every profile")]
    page["Prioby page<br/>slow functions"]
    ci["CI gate<br/>build vs build"]
    agent --> parca
    collector --> parca
    parca --> page
    parca --> ci
```

The collector and the stock Parca agent read the kernel on each host; both send to one Parca server, which the Prioby page and the CI gate read.

What you get:

- **Waits per function.** Every database query, outgoing network call and disk `fsync` is timed and tied to the function that made it, with the destination port (5432 = Postgres, 6379 = Redis).
- **CPU per function.** From the stock Parca agent, on the same page.
- **Before vs after a deploy.** Two builds side by side per function, with a pass/fail gate you can run in CI.
- **Host health.** Each collector's status, and whether it kept up.

Languages: Java, .NET, Go, Python, Node.js, Ruby, Rust and C. Bun, and async calls in Node and Python, need a small optional SDK (see below).

<table>
<tr>
<td width="50%"><img src="docs/img/readme-functions.png" alt="Every function of the app with its CPU, network waits and disk flushes, as calls times the time of one"></td>
<td width="50%"><img src="docs/img/readme-function.png" alt="One function, main.listProducts: 31.4 ms per run, 99.5% of it waiting on Postgres :5432"></td>
</tr>
<tr>
<td align="center"><sub>Every function: CPU, network waits and disk flushes, as calls × time per call</sub></td>
<td align="center"><sub>One function: where its time goes, here 99.5% waiting on Postgres</sub></td>
</tr>
</table>

## What you need

A Linux server with Docker is enough for a first try. Everything is public: the code on GitHub, the images on ghcr.io and the install files on the v1.2.1 release.

| Item | What is needed |
| --- | --- |
| Kernel | Linux 5.10 or newer with BTF, x86_64 or arm64. Ubuntu 22.04 and 24.04 are tested in CI. A Mac with Docker Desktop works for the demo |
| Where it runs | Docker with Compose (tested); Kubernetes (manifests and a Helm chart, tested in kind, not yet on a production cluster); or a single binary with systemd |
| Parca | The Compose file can start a Parca server for you, or Prioby sends to one you already run (server v0.30.1 and agent v0.52.1 tested). The Parca agent is required |
| Privileges | Seven Linux capabilities (BPF, PERFMON, SYS_PTRACE, SYS_RESOURCE, SYSLOG, CHECKPOINT_RESTORE, DAC_READ_SEARCH), the host's process and cgroup view. No `--privileged` |
| Network | The collector and agent reach the Parca server on port 7070. The Prioby page listens on port 7171 |
| Resources per host | Collector: about 2.4% of one CPU and 280 MiB with the default settings. Parca agent: about 19 to 25% of one CPU and 580 to 660 MiB. Measured with v1.2.0 in our lab on arm64, on a busy host; both use less on a quieter one |

To check a host before you start, run `prioby -check`: it prints one line per requirement (`ok`, `warn` or `FAIL`).

## Install

Pick the option that matches where your apps run. Each takes about 5 minutes and pulls published images; nothing is built.

### Option 1: one server with Docker (start here)

This starts the Parca agent, the Prioby collector, the Prioby page and a Parca server on the same machine:

```sh
mkdir prioby && cd prioby
for f in compose.yml parca-agent.yaml parca.yaml; do curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.2.1/$f; done
docker compose --profile parca up -d
```

Check it: `docker compose ps` shows `prioby` and `ui` as `healthy` within a minute. Then open **http://localhost:7171**. Every container on the host is watched; you don't add anything to your apps. The page listens on the server itself only; from your laptop, open a tunnel first: `ssh -L 7171:localhost:7171 <server>`.

If `prioby` does not turn healthy, this prints what the host is missing:

```sh
docker compose run --rm prioby -check -server http://parca:7070
```

### Option 2: several servers, one Parca

Run Option 1 on one server to hold Parca. On every other server, download the same three files and point them at it. Give each host its own node name:

```sh
PARCA=10.0.0.5:7070 NODE_NAME=$(hostname) docker compose up -d
```

The Parca server started by Option 1 listens on 127.0.0.1 only. To accept other hosts, set `PARCA_BIND` and allow port 7070 only from your servers: Parca has no login of its own (see "Cost, safety and privacy" below).

### Option 3: you already run Parca and its agent

Start only the collector and the page, next to your agent:

```sh
PARCA=10.0.0.5:7070 NODE_NAME=$(hostname) docker compose up -d prioby ui
```

Use the same node name your agent uses, so a host's CPU and waits join up. `-check` warns when they differ.

### Option 4: Kubernetes

Install Parca and its agent as Parca documents, then Prioby from the release files:

```sh
kubectl apply -f https://github.com/parca-dev/parca/releases/download/v0.30.1/kubernetes-manifest.yaml
kubectl apply -f https://github.com/parca-dev/parca-agent/releases/download/v0.52.1/kubernetes-manifest.yaml
R=https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.2.1
kubectl apply -f $R/parca-agent-config.yaml
kubectl -n parca rollout restart daemonset/parca-agent
kubectl apply -f $R/prioby.yaml -f $R/ui.yaml
kubectl -n parca port-forward svc/prioby-ui 7171
```

If the first command says `namespaces "parca" not found`, run it again. With Helm, `helm install prioby $R/prioby-1.2.1.tgz -n parca` replaces the two `prioby.yaml` and `ui.yaml` files. Kubernetes has been tested in kind, not yet on a production cluster: please tell us how it goes.

### Option 5: no Docker (systemd)

A single static binary per host, sending to your Parca server:

```sh
A=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')
for f in prioby-linux-$A prioby.service SHA256SUMS; do curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.2.1/$f; done
sha256sum --ignore-missing -c SHA256SUMS
sudo install -m 0755 prioby-linux-$A /usr/local/bin/prioby
sudo install -m 0644 prioby.service /etc/systemd/system/prioby.service
echo 'PARCA_URL=http://<parca-host>:7070' | sudo tee /etc/default/prioby
sudo systemctl daemon-reload && sudo systemctl enable --now prioby
```

The Parca agent and the Prioby page still run as described in the full guides.

Full guides: [install](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/install.md), [Kubernetes](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/kubernetes.md), [existing Parca](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/existing-parca.md), [systemd](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/systemd.md).

## Your first hour: where to look

Within a few minutes of real traffic, the Prioby page answers "where does my app spend its time?" per function. Use your normal traffic, or a load test you already have.

1. **Apps page.** Every container on the host, one row each: CPU, network calls per second and time per call, disk flushes and total time waiting. Sort by **Waiting** to find the app that spends the most time waiting on others.
2. **Open that app.** The top line names the function of your own code that waited longest. The **Functions** table lists each function with its CPU, its network waits and its disk flushes, each as calls × time per call. **Peak times** shows when each was highest.
3. **Click a function.** Its panel splits its time into CPU, database and services (by destination port, so Postgres :5432 and a service on :8080 are separate) and disk. **Its steps** lists what it called, with time per call; click a step to go down, **Called by** to go up.
4. **Open its flame graph** to see every call path of that kind of wait at once.
5. **Health.** One line per host: is the agent sending CPU data, is the collector sending waits, and did it keep up. Green means you can trust the numbers.

Questions teams usually answer in the first hour:

- Which endpoint is slow because of the database, and which because of another service it calls?
- Which function makes the most database calls per request (an N+1 query shows as one function with many short calls)?
- Is a slow request waiting, or computing? CPU and waits are on the same row.
- Which function writes to disk with `fsync`, and how long each flush takes?

Want a known answer first? The demo shop has four functions that are slow on purpose. With a copy of the repository: `docker compose -f deploy/demo/compose.yml up -d --build`, then look for `demo-shop` on the Apps page (`main.listProducts` waits about 30 ms per call on the database).

The Parca server started by Option 1 keeps profiles in 512 MiB of memory: about an hour on a busy host, lost when it fills or restarts. For a trial longer than a day, turn on Parca's storage with the secure setup in the [install guide](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/install.md#protect-parca), or send to a Parca server you run with storage (Option 3).

## Optional: SDKs for async calls and memory

Start without an SDK. Add one only when an app's waits show on the Apps page but no function is named: typically Node.js, Bun and Python asyncio, where a function starts a database call and returns before the reply comes. The SDK also adds memory per function (Bun: the heap total only).

An SDK is one file or package loaded when the app starts; your code does not change. It is off unless `PRIOBY_SDK_ENABLED=1`, and it sends to the same Parca server. The Node.js and Bun SDK is on npm; the others are not on their registries yet: take them from the repository.

| Language | Get it | Load it |
| --- | --- | --- |
| Node.js | `npm install prioby` | `node --require prioby server.js` |
| Bun | `bun add prioby` | `BUN_JSC_useSamplingProfiler=1 BUN_JSC_useTailCalls=0 bun --preload prioby server.ts` |
| Python | `pip install ./sdk/python` | `prioby-run app.py`, or `python -m prioby -m uvicorn main:app` |
| Ruby | copy the folder `sdk/ruby` | `RUBYLIB=/opt/prioby/lib ruby -rprioby app.rb` |
| Java | `sh sdk/java/build.sh` (needs Docker) builds `prioby.jar` | `java -javaagent:/opt/prioby/prioby.jar -jar app.jar` |
| .NET | `sh sdk/dotnet/build.sh` (needs Docker) builds a folder | `DOTNET_STARTUP_HOOKS=/opt/prioby/Prioby.dll dotnet app.dll` |

Set these next to it:

```sh
PRIOBY_SDK_ENABLED=1
PRIOBY_SERVER=http://<parca-host>:7070   # must be reachable from the app
PRIOBY_SERVICE=checkout                  # how the app is named on the page
PRIOBY_VERSION=1.4.2                     # the build, to compare before and after
```

At start the app prints one line, for example `prioby: sdk 1.2.1 on, sending to http://parca:7070; hooks: pg, fetch, http`. No line means it did not load. If anything fails, the SDK switches itself off and the app runs on unchanged.

Cost, measured in our lab as requests served with the SDK off and on: within about 2% for Node, Java, Ruby and .NET, and about 2 µs of CPU per request for Bun (2% of a request that takes 100 µs). Python costs about 5% with its default settings; Python's memory option costs much more, which is why it is off unless `PRIOBY_MEMORY=1`. Per language: [SDK guide](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/sdk/README.md).

## Before vs after a deploy

The value grows with your second deploy: Prioby tells you which function a new build made slower, per call, before your users notice.

1. **Label your builds.** Set `org.opencontainers.image.version` on the app's container (in the image, or `docker run --label org.opencontainers.image.version=1.4.2`); on Kubernetes, `app.kubernetes.io/version` on the pod.
2. **Compare on the page.** Open the app and click **Compare builds**. The answer is one line, "2.0 is slower than 1.0" with the functions that got more than 25% slower per call, or "2.0 is not slower than 1.0". No version label? Compare two time ranges instead, such as the hour before and the hour after the deploy.
3. **Gate it in CI.** The same check runs as a script (Node 20.3 or newer, nothing to install) and fails the job when a function got slower:

```sh
node tools/compare/compare.mjs --parca http://<parca-host>:7070 --container shop \
  --a version=1.4.1 --b version=1.4.2 --since 2h --match shop --fail-over 25
```

It exits 0 when nothing got slower, 1 when a function did, and 2 when it could not compare. A ready GitHub Action posts the same tables as a pull request comment. It ignores rises that are noise: too few calls, under 1 ms more per call, or disk and CPU-queue times that follow the host. Details: [compare guide](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/compare.md).

## Cost, safety and privacy

**Cost.** With its default settings, Prioby costs your apps about what the stock Parca agent already costs. In our lab (v1.2.0, on a busy host), Go, Node.js, Python and Java apps pinned to one CPU served 2 to 6% fewer requests with the agent and Prioby than with no profiler; the agent alone cost up to 5%, and the same app with no profiler varied by 3 to 6% between runs (Node.js by 22%). Python showed the most: 6% with the defaults, about 4% more than the agent alone. The collector used 2.4% of one core and 276 MiB, the agent next to it 19 to 25% and about 600 MiB; after 20 hours on a busy host, 440 to 550 MiB, so leave room above that in a memory limit. Each wait is timed in the kernel in well under a microsecond; a stack is walked for only about 2 events per second per CPU, and the totals and call counts stay exact. The probes that cost more (locks, file reads and writes, CPU queue) are off by default: with all of them on, Python served 9% fewer requests.

**What it can access.** The collector runs without `--privileged`, with seven named capabilities and every other one dropped; [SECURITY.md](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/SECURITY.md) says what each is for. It reads the Docker socket read-only for container names; remove that mount and the names are left out. The stock Parca agent next to it runs privileged, as Parca documents it.

**What leaves the host.** Profiles only, and only to your Parca server: function names, file paths and line numbers, process and container names, destination ports (not addresses) and wait times. No SQL text, parameters, URLs, headers or request bodies. Nothing is sent to us or to any third party.

**Keep two ports private.** Parca has no login: anyone who reaches port 7070 can read and write profiles. The Prioby page has no login unless you set `UI_USER` and `UI_PASSWORD`. The Docker install binds both to 127.0.0.1; on a shared network, use a firewall, or the token-checking proxy described in the install guide.

## If something looks wrong

| What you see | What to do |
| --- | --- |
| `prioby` is not `healthy` | `docker compose logs prioby`: a line starting with `FAIL` names what the host is missing (old kernel, no BTF, a missing capability) |
| An app is listed but its waits are empty | Send it some traffic: waits appear only once it makes network calls or disk flushes, about 10 s later |
| CPU shows addresses or no names for a new app | Wait a few minutes: Parca names compiled code once the agent has uploaded the binary's debug info |
| Waits are under library functions, not yours | The app makes the call from a background thread or async code (Node.js, async Rust, Java's Netty). Add the SDK for Node, Python, Ruby or Java |
| `-check` prints `warn  agent's node label` | Give the agent and the collector the same `NODE_NAME` |
| CPU stops for a few minutes after you redeploy the collector | Restart the agent: `docker compose restart parca-agent` |
| Compare shows only one build | Your builds need a version label (see "Before vs after a deploy"), or compare two time ranges |

More cases: [troubleshooting](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/troubleshooting.md).

**Remove it.** Docker: `docker compose --profile parca down` in the folder you installed from. Kubernetes: `kubectl delete -f $R/ui.yaml -f $R/prioby.yaml` (or `helm uninstall prioby -n parca`). systemd: `sudo systemctl disable --now prioby`. Nothing is left in your apps, because nothing was added to them.

**Tell us what you found.** Open an issue on [GitHub](https://github.com/kalyanChowdary2000/prioby-profiler/issues) with:

- the output of `prioby -check`, the last 50 lines of `docker compose logs prioby`, `uname -r` and the CPU type;
- how you installed it (Docker, Kubernetes, systemd) and the languages of your apps;
- one function Prioby helped you find, or one it should have named and did not.

Report security problems privately, as [SECURITY.md](https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/SECURITY.md) says, not in a public issue.
