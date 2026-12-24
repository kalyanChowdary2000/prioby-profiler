# Troubleshooting

Start with the host report. It names most problems in one line:

```sh
docker compose -f deploy/compose.yml run --rm prioby -check -server http://${PARCA:-parca:7070}
docker compose -f deploy/compose.yml logs --tail 50 prioby
```

(Kubernetes: `kubectl -n parca exec ds/prioby -- /prioby -check -server http://parca.parca.svc.cluster.local:7070` and `kubectl -n parca logs ds/prioby`.)

## prioby keeps restarting, or is not `healthy`

| Log line | Cause | Fix |
|---|---|---|
| `FAIL  kernel …` | Linux older than 5.10 | upgrade the kernel |
| `FAIL  BTF …` | the kernel has no BTF | a kernel built with `CONFIG_DEBUG_INFO_BTF=y` (most distributions since 2021) |
| `FAIL  tracefs …` | `/sys/kernel/debug` is not mounted into the container | keep the `/sys/kernel/debug` volume of `deploy/compose.yml` |
| `FAIL  host PID namespace …` | the container has its own PIDs | `pid: host` (Compose), `--pid=host` (docker run), `hostPID: true` (Kubernetes) |
| `FAIL  CAP_… ` | a capability is missing | the seven `cap_add` entries of `deploy/compose.yml` ([SECURITY.md](../SECURITY.md)) |
| `load tracer: … system analysis request was not handled` | the node's PIDs are nested (kind, k3d, minikube with Docker, Docker in Docker) and the collector is v1.0.0 | collector v1.1.0 or later translates them; the stock agent needs `--pid-namespace-translation-mode=auto` ([kubernetes.md](kubernetes.md#kind)) |
| `flag provided but not defined: -lock` (or `-fileio`, `-runq`, `-in`, `-chan`, `-gc`) | the Compose file is newer than the image it runs (v1.0.0 has none of these flags) | use the Compose file of the same release as the image (`deploy/compose.yml` pins it), or `docker compose pull` |
| `write: … connection refused` or `no such host` | Parca cannot be reached | check `PARCA`; from the prioby container, the server must be reachable at that address. prioby keeps 5 minutes of data and sends it once Parca is back |
| `write: … 401` / `403` | a proxy in front of Parca wants a token (or another one) | set `PRIOBY_TOKEN`. Windows rejected with 401 or 403 are kept and sent again (up to 30), so fixing the token loses nothing; another 4xx (not 408, 429) drops the window and counts it |
| `probe lock_wait: skipped: …`, `probe runq_wait: skipped: …` (any `skipped`) | that probe cannot load on this host; the others run | `-check`: `warn  kernel 5.15+ (for -lock)`, `warn  kernel 6.4+ (for -runq)` or `warn  tracefs kprobe_events writable` names the cause. The last one: an AppArmor or SELinux profile, or a read-only `/sys/kernel/debug`, blocks the return probes of `-lock`, `-fileio` and `-in`; run the collector with `security_opt: [apparmor=unconfined]` (Compose) on that host, or turn the flag off (untested hosts: [support](support.md)) |
| `no probe could load (see above): running with nothing to write` | every probe asked for failed; prioby stays up (a restart would fail the same way) | the `skipped` lines above it say why |
| `warn  agent's node label: …` (`-check`) | the agent and the collector write different `node` labels | set the same `NODE_NAME` for both (`deploy/compose.yml` does) |
| `-server …: want a URL`, `-flush …`, `-calls …`, `-unix needs -net` | a flag is wrong (exit code 2) | fix the flag; `prioby -h` lists them |
| `tracer stopped: unrecoverable error`, `sched monitor: …` | the eBPF tracer, or its process-exit tracepoint, failed (exit code 1) | the container restarts; if it repeats, open an issue with the log |
| `write: … (window dropped: sending it again would fail the same way)` | Parca or a proxy rejected the window with a 4xx, often a proxy's body-size limit (413) | raise the proxy's request size limit; the alert `PriobyWindowsDropped` fires on these too |
| `container labels: …`, repeated (at most every 15 s) | the Docker socket or the Kubernetes API cannot be read (Kubernetes: the ClusterRole) | profiles still arrive, with `container_id` but no `container` or `version`; mount the socket, or re-apply `prioby.yaml` for its role |
| `grpc: pid N: executable not found …` | a Go process exited, or its binary was replaced, before the collector read it | nothing to do: short-lived processes; counted in `prioby_go_calls_dropped_total` |

## CPU stops for a few minutes after the collector is redeployed

Seen in the lab (Docker Desktop, parca-agent v0.52.1, 2026-12-18): after each collector redeploy, the agent sent no CPU data for 4 to 10 minutes, and the page showed apps as "Idle · last data N min ago". Waits from the collector kept arriving. Restarting the agent ended it at once:

```sh
docker compose -f deploy/compose.yml restart parca-agent     # Kubernetes: kubectl -n parca rollout restart ds/parca-agent
```

The cause is not known; it was not reproduced on a host of its own. Read from the code (2026-12-20), nothing the collector does at start reaches the agent's CPU path:

- **eBPF maps and buffers:** prioby loads its own copy of the profiler with no BPF filesystem root, so it pins nothing and shares no map, ring or perf buffer with the agent (the profiler pins one map only when given a root and OBI context, `tracer.go`).
- **tracefs:** the stale-probe cleanup reads `kprobe_events` and appends `-:prioby_<id>/<event>` for each event in a `prioby_` group only. It opens the file for appending, never truncating (a truncating open would clear every kprobe on the host), so the agent's own probes are never touched; it runs once, before prioby attaches its probes.
- **perf events:** without `-ruby-cpu` prioby opens none for sampling; with it, 19 Hz software `cpu-clock` events of its own on each CPU, which do not take hardware counters from the agent or multiplex with its events.
- **Go uprobes** (`-net`, `-lock`, `-chan`, `-gc`, kernel 6.6+): prioby probes every Go executable, the agent's own included (its gRPC client, HTTP client, mutexes, channel parks). Each hit costs microseconds, and the probes are on the file, so a restarted agent is probed again within one flush: that does not fit a stall that a restart ends at once.

What is left is the agent's side: a new prioby build is a new executable with a new build ID (tens of MB, debug info not stripped), and the agent reads it and uploads its debug info to Parca. In the profiler library the agent is built on, the upload hook is called synchronously from the code that learns a new process (`processmanager/processinfo.go`, `ReportExecutable`); if the agent's hook waits on that upload, new processes are not learned meanwhile. A restarted agent would find the debug info already in Parca. Unconfirmed: look for debuginfo upload lines in the agent's log for those minutes. If you see this, attach the agent's log from those minutes (`docker compose logs parca-agent --since 10m`) to an issue.

## Nothing appears on the Prioby page

1. Is prioby writing? The log shows `flushed N series` every 10 s. `N` is 0 when no app on the host made network rounds or disk flushes in that time: send some traffic.
2. Is the profile type there? On the Prioby page, **Explore**, the **Profile** list shows "Waits on the database and other services (Prioby)" and "Disk flush waits (Prioby)". They appear after the first write with data. **Hosts** shows each collector's last write and its errors.
3. Is your filter right? Try without a filter first, then `container="<name>"` with the name `docker ps` shows. Kubernetes `container` is the name inside the pod; use `pod` or `namespace` to narrow.
4. Is the time range right? The page shows the last hour by default (top right).

## My function is not named

- **CPU of a new app shows no function names for its first minute or two**: the Parca server names compiled code once the agent has uploaded the binary's debug info. It names the earlier samples too, as soon as it has it: wait and reload. In one end-to-end run, the Go demo shop's CPU was not yet named 2 minutes after the app started, and was a few minutes later.
- **Frames show as addresses (`0x7f…`)** in Rust, C or C++: the Parca server needs the binary's symbols, which the stock agent uploads. Keep the agent running, and do not strip the binary (or upload its debug info).
- **Java, .NET or Python frames are missing or unnamed**: check that `CAP_CHECKPOINT_RESTORE` is there (`-check`). Every 60 s the log shows `frames (type=total/unnamed …)`: a runtime whose frames are all unnamed (`total` equals `unnamed`), other than `native`, is not being read; open an issue with that line.
- **Java CPU drops to no Java frames (0% under your methods) after the CPU agent restarted**, while the JVM kept running (an agent upgrade, a DaemonSet rollout, `docker compose up -d` recreating the agent): seen in the lab after several restarts of the stock Parca agent against the same running JVM; the agent stopped naming that JVM's frames until the JVM restarted, at any sampling rate ([NOTES P11](project/NOTES.md)). The cause is in the stock agent's Java unwinder and is not known yet; Prioby's own collector is not involved. Fix: restart the Java app (a rolling restart of its pods); after it restarts, its CPU is named again. When you upgrade or restart the agent, restart long-running JVMs after it, and check one Java app's CPU before trusting a comparison.
- **The wait is under runtime or library functions, not yours**: some runtimes send requests from a background routine (Node.js without the SDK, async Rust, Java's Netty and Lettuce; Go HTTP clients on kernels before 6.6, which are named per caller on 6.6+). The wait is timed per app and port, but not tied to the function ([support](support.md)). Node, Python, Ruby and Java SDKs name async calls.
- **`?` frames** (for example under Redis's `aeMain`): native code with neither symbols nor unwind tables the server could use. Install the binary's debug symbols where Parca can reach them (the agent uploads what it finds), or build with frame pointers ([support](support.md#runtimes-and-images)).
- **A small function is missing**: compilers inline small functions into their callers; the wait or CPU shows under the caller.

## `-calls` counts nothing

The log says `calls: no running program has a function "…" yet` when no executable on the host has that symbol: use the name exactly as the Prioby page shows it (Go `main.scoreOrders`, Rust `score_orders`), and check the binary keeps its symbol table (not built with `-ldflags=-s`, not stripped). A Rust release build may inline the function; `#[inline(never)]` on it should keep its symbol (not tested here). On kernels before 6.6 `-check` shows `warn  uprobe_multi` and call counting is off.

## The SDK sends nothing

Each SDK prints one line on start, for example `prioby: sdk 1.2.1 on, sending to http://parca:7070; hooks: pg, fetch, http, https, fs; memory: on`.

- No line: `PRIOBY_SDK_ENABLED=1` is not set for that process, or the activation line is not in its start command ([docs/sdk/](sdk/README.md)).
- `prioby: not started: …` or `prioby: <library> not hooked: …`: the SDK skipped itself or a library and the app kept running; the message says why.
- The line is there but no data: `PRIOBY_SERVER` must be reachable from the app. `http://parca:7070` works only from containers on the `prioby_default` network.

## Compare says "no CPU profiles for container …"

The name or version does not match a label in Parca, the build had no traffic in the last `--since`, or Parca no longer has that data: without persistence it drops all its profiles at once when its memory is full ([install](install.md#parcas-memory-and-retention)); the Prioby page says where Parca's data starts. Look the labels up on the Prioby page (**Explore**: the filter's value box lists the values of a label), and check that the agent has the relabel rules (`container`, `container_id`, `version`).

## Still stuck

Open an issue with the output of `-check`, the last 50 log lines, `uname -r`, the CPU architecture and how you installed it ([SUPPORT.md](../SUPPORT.md)). Security problems: [SECURITY.md](../SECURITY.md), not a public issue.
