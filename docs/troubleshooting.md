# Troubleshooting

Start with the host report. It names most problems in one line:

```sh
docker compose -f deploy/compose.yml exec prioby /prioby -check -server http://${PARCA:-parca:7070}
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
| `FAIL  CAP_… ` | a capability is missing | the six `cap_add` entries of `deploy/compose.yml` ([SECURITY.md](../SECURITY.md)) |
| `load tracer: … system analysis request was not handled` | the node's PIDs are nested (kind, k3d, minikube with Docker, Docker in Docker) | run on a real host or VM; the stock Parca agent fails there too |
| `write: … connection refused` or `no such host` | Parca cannot be reached | check `PARCA`; from the prioby container, the server must be reachable at that address. prioby keeps 5 minutes of data and sends it once Parca is back |
| `write: … 401` / `403` | a proxy in front of Parca wants a token | set `PRIOBY_TOKEN` |
| `-server …: want a URL`, `-flush …`, `-calls …` | a flag is wrong (exit code 2) | fix the flag; `prioby -h` lists them |
| `tracer stopped: unrecoverable error` | the eBPF tracer failed while running (exit code 1) | the container restarts; if it repeats, open an issue with the log |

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
- **The wait is under runtime or library functions, not yours**: some runtimes send requests from a background routine (Go HTTP clients, Node.js without the SDK, async Rust). The wait is timed per app and port, but not tied to the function ([support](support.md)). Node, Python, Ruby and Java SDKs name async calls.
- **A small function is missing**: compilers inline small functions into their callers; the wait or CPU shows under the caller.

## `-calls` counts nothing

The log says `calls: no running program has a function "…" yet` when no executable on the host has that symbol: use the name exactly as the Prioby page shows it (Go `main.scoreOrders`, Rust `score_orders`), and check the binary keeps its symbol table (not built with `-ldflags=-s`, not stripped). A Rust release build may inline the function; `#[inline(never)]` on it should keep its symbol (not tested here). On kernels before 6.6 `-check` shows `warn  uprobe_multi` and call counting is off.

## The SDK sends nothing

Each SDK prints one line on start, for example `prioby: sdk 0.1.0 on, sending to http://parca:7070; hooks: pg, fetch, http, https; memory: on`.

- No line: `PRIOBY_SDK_ENABLED=1` is not set for that process, or the activation line is not in its start command ([docs/sdk/](sdk/README.md)).
- `prioby: not started: …` or `prioby: <library> not hooked: …`: the SDK skipped itself or a library and the app kept running; the message says why.
- The line is there but no data: `PRIOBY_SERVER` must be reachable from the app. `http://parca:7070` works only from containers on the `prioby_default` network.

## Compare says "no CPU profiles for container …"

The name or version does not match a label in Parca, or the build had no traffic in the last `--since`. Look the labels up on the Prioby page (**Explore**: the filter's value box lists the values of a label), and check that the agent has the relabel rules (`container`, `container_id`, `version`).

## Still stuck

Open an issue with the output of `-check`, the last 50 log lines, `uname -r`, the CPU architecture and how you installed it ([SUPPORT.md](../SUPPORT.md)). Security problems: [SECURITY.md](../SECURITY.md), not a public issue.
