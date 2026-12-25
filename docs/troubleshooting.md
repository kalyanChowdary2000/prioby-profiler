# Troubleshooting

Start with the host report. It names most problems in one line, with what you miss and what to do, and asks the running collector whether it writes. In the folder with `compose.yml`:

```sh
docker compose run --rm prioby -check -server http://parca:7070     # or your Parca server's address
docker compose logs --tail 50 prioby
```

Kubernetes: `kubectl -n parca exec ds/prioby -- /prioby -check -server http://parca.parca.svc.cluster.local:7070` and `kubectl -n parca logs ds/prioby`.

## prioby keeps restarting, or is not `healthy`

| Log line | Cause | Fix |
|---|---|---|
| `FAIL  kernel …` | Linux older than 5.10 | upgrade the kernel |
| `FAIL  BTF …` | the kernel has no BTF | a kernel built with `CONFIG_DEBUG_INFO_BTF=y` (most distributions since 2021) |
| `FAIL  tracefs …` | `/sys/kernel/debug` is not mounted into the container | keep the `/sys/kernel/debug` volume of `compose.yml` |
| `FAIL  host PID namespace …` | the container has its own PIDs | `pid: host` (Compose), `--pid=host` (docker run), `hostPID: true` (Kubernetes) |
| `FAIL  CAP_… `, `warn  CAP_…` | a capability is missing | the seven `cap_add` entries of `compose.yml` ([SECURITY.md](../SECURITY.md)) |
| `load tracer: …` | the part that reads stacks cannot start on this kernel, or the node's PIDs are nested in a way that was not recognised (Docker in Docker) | open an issue with the line, `uname -r` and how the node was made ([kind](kubernetes.md#kind)) |
| `flag provided but not defined: …` | the Compose file and the image are of two releases | use the `compose.yml` of the release you run |
| `-server …: want a URL`, `-cpu …`, `-flush …`, `-calls …`, `-unix needs -net` | a setting is wrong (exit code 2) | fix it; `docker compose run --rm prioby -h` lists the flags |
| `tracer stopped: unrecoverable error`, `…: starting again`, `sched monitor: …` | the collector could no longer read what the kernel sends, and ended (exit code 1) so that it starts afresh | nothing if it happens once; if it repeats, open an issue with the log |

## prioby runs, and warns

Everything else keeps running. The same lines are on the page under **Health**, until the cause is gone.

| Log line | Cause | Fix |
|---|---|---|
| `write: … connection refused` or `no such host` | Parca cannot be reached | check `PARCA`: the address must work from inside the prioby container. prioby keeps 5 minutes of data and sends it once Parca is back |
| `write: … 401`, `403`, `302 … it sends on to …`, `200 OK with "text/html", which is not Parca's answer` | a proxy in front of Parca wants a token, or another one, and answers itself | set `PRIOBY_TOKEN` in `.env` and run `docker compose up -d`. The restart loses the windows kept until then |
| `write: 400 …`, `413 …`, `422 …` with `1 dropped so far` | Parca refused the content of a window; it is dropped, because it would be refused again. 413 comes from a proxy whose size limit is under 1 MiB | 413: raise the proxy's limit to 1 MiB; else open an issue with the line |
| `write: 400 … i/o timeout` | Parca is overloaded | nothing is lost for 5 minutes, the window is sent again; give Parca more CPU and memory if it stays |
| `programs outside prioby's own security profile: …`; apps on the host itself, or in some containers, show only `[not unwound]` or kernel functions | Docker's AppArmor profile (on by default on Ubuntu and Debian) lets a container look only into programs under the same profile | run the collector without it, as `compose.yml` does (`security_opt: [apparmor=unconfined]`); `docker run`: `--security-opt apparmor=unconfined`; Kubernetes: `securityContext: {appArmorProfile: {type: Unconfined}}` on the container |
| `lock waits (-lock): not measured: …`, or another line with `not measured`, `not counted` or `are timed` | this host cannot measure it, or not all of it; the line says why: an older kernel, or no write access to tracefs | what the line says, or leave the flag out |
| `…: skipped: …`, `no probe could load (see above): running with nothing to write` | that part could not be loaded on this kernel | open an issue with the line and `uname -r` |
| `container labels: …` | the Docker socket or the Kubernetes API cannot be read | new containers show by their ID, without a name or version. Mount the socket, or apply `prioby.yaml` again for its role |
| `container labels: kubernetes: no pod runs on a node of the name "…"` | `NODE_NAME` is not the node's name in Kubernetes | set it from `spec.nodeName`, as the manifest and the chart do |
| `exact counts: 5% of the waits and calls of the last minute are missing …` | the host is so busy that events were lost, for the reasons in the line ([numbers](numbers.md#what-can-be-missing)) | the numbers are that much too low while it lasts; turn off the optional probes first (`-runq`, `-fileio`, `-lock`) |
| `no function names for shop in container shop: …` | the table of functions in this Go program cannot be read: it was removed after the build, or the program was packed (UPX) | ship the program as `go build` made it (`-ldflags="-s -w"` is fine) |
| `grpc: pid N: executable not found …` | a Go process ended before the collector read it | nothing; counted in `prioby_go_calls_dropped_total` |

## Nothing appears on the Prioby page

1. Is prioby writing? Its log shows `flushed N series` every 10 s. The page's **Health** shows the last write and its errors.
2. Did the app do anything? CPU shows when the app computes, waits show when it calls a database or service or flushes a file: send some traffic.
3. Are you looking for the right name? `container` is the name that `docker ps` shows; for a service outside containers it is its systemd name (`shop.service`), and `user-1000.slice` for what user 1000 started by hand. Kubernetes: the container's name inside the pod.
4. Is the time range right? The page shows the last hour by default (top right).

## Calls to a database or service are missing

- **The connection cannot be timed from outside.** HTTP/2 (gRPC, and many HTTPS clients), WebSocket and message queues (AMQP, NATS, MQTT) carry many calls at once. The page lists them under **Health**, "Connections that are not timed", with the program, the port and the reason: [what each reason means, and what to do](numbers.md#what-is-not-timed).
- **HTTPS connections opened before the collector** (`opened-before` in the same list): after a restart of the collector, an app's long-lived connections to port 443 or 8443 are timed only once the app opens new ones.
- **The database is reached over a Unix socket** (`/var/run/postgresql`, `mysqld.sock`): set `PRIOBY_UNIX=true`.
- **DNS, connects and failed calls** are kinds of their own: they are in the **Other** column of the app's functions.

## My function is not named

- **The wait is under runtime or library functions, not yours**: the call was sent from a background routine (Node.js without the SDK, async Rust, Java's Netty and Lettuce; Go HTTP clients on kernels before 6.6). The wait is timed per app and port, but not tied to the function. The SDKs for Node.js, Bun, Python, Ruby and Java name async calls ([support](support.md#what-you-get-per-language)).
- **Frames show as a file in brackets (`[shop]`, `[libfoo.so]`)** in Rust, C or C++: that file has neither a symbol table nor debug info. Do not strip it. The collector reads both from the program itself; it needs no server or upload for that.
- **A program that has just started** has no names in its first tenth of a second, and native code gets its names a few seconds later.
- **Java, .NET or Python frames are missing or unnamed**: check that `CAP_CHECKPOINT_RESTORE` is there (`-check`). Every 60 s the log shows `frames (type=total/unnamed …)`: a runtime whose frames are all unnamed (`total` equals `unnamed`), other than `native`, is not being read; open an issue with that line.
- **Python on Alpine**: waits keep native frames only, because musl has no unwind tables. Use a glibc image (`python:3.x-slim`).
- **A small function is missing**: compilers inline small functions into their callers. The time shows under the caller, unless the program has debug info.

## CPU is missing, or comes from another agent

- **You run a Parca agent of your own on the host.** The collector then leaves the CPU to it, so nothing is counted twice. Its log and `-check` say so:

  ```
  CPU samples: left to the stock parca-agent that runs on this host (-cpu auto)
  ```

  It looks once a minute: stop the agent, and it takes the samples itself. To keep the agent, give it the labels that join its data to Prioby's ([existing Parca](existing-parca.md)).
- **`warn  agent's node label: …`** (`-check`): your agent and the collector name this host differently, so its CPU and its waits do not meet. Give both the same name (`NODE_NAME`).
- **`CPU_HZ=0`** in `.env` turns the CPU samples off.
- **Bun**: JavaScript functions are named only with the [SDK](sdk/node.md#bun).

## It uses too much CPU or memory

`docker stats` shows what the collector uses; [overhead](numbers.md#overhead) says what is normal. The first seconds after a start are the busiest: it reads every program on the host once.

1. Turn off the optional probes: remove `PRIOBY_LOCK`, `PRIOBY_FILEIO`, `PRIOBY_RUNQ`, `PRIOBY_CHAN`, `PRIOBY_OFF_CPU` and `PRIOBY_IN` from `.env`, then `docker compose up -d`.
2. Take fewer CPU samples: `CPU_HZ=10`. Beside a Parca agent of your own leave it at `auto`, or the CPU is counted twice.
3. Still too much? Open an issue with `docker stats --no-stream`, the number of CPUs and what runs on the host.

The Parca server's memory is a setting of its own: [its memory and retention](install.md#parcas-memory-and-retention).

## `-calls` counts nothing

The log says `calls: no running program has a function "…" yet` when no executable on the host has that symbol: use the name exactly as the Prioby page shows it (Go `main.scoreOrders`, Rust `score_orders`), and check the binary keeps its symbol table (not built with `-ldflags=-s`, not stripped). A Rust release build may inline the function; `#[inline(never)]` on it should keep its symbol (not tested here). **Health** keeps the warning until a program has it. On kernels before 6.6 call counting is off: `-check -calls <name>` says `warn  call counts (-calls): not counted: needs Linux 6.6 or newer`.

## The SDK sends nothing

Each SDK prints one line on start, for example `prioby: sdk 1.2.1 on, sending to http://parca:7070; hooks: pg, fetch, http, https, fs; memory: on`.

- No line: `PRIOBY_SDK_ENABLED=1` is not set for that process, or the activation line is not in its start command ([SDKs](sdk/README.md)).
- `prioby: not started: …`, `prioby: off: …` or a line that says a library is not hooked: the SDK skipped itself or that library, and the app kept running; the message says why.
- The line is there but no data: `PRIOBY_SERVER` must be reachable from the app. `http://parca:7070` works only from containers on the `prioby_default` network ([which address](sdk/README.md#reaching-the-parca-server)). `prioby: writeraw: …` says what failed.

What each message of a language's SDK means is on its page: [Node.js and Bun](sdk/node.md), [Python](sdk/python.md), [Ruby](sdk/ruby.md), [Java](sdk/java.md), [.NET](sdk/dotnet.md).

## Compare says "could not compare"

The reason is next to it, and [compare.md](compare.md#when-it-could-not-compare) says what to do for each. The most common one is `no data for container …`: the name or version does not match a label in Parca (the message lists what does have data), the build did not run in the last `--since`, or Parca no longer has that data ([memory and retention](install.md#parcas-memory-and-retention)); the page says where Parca's data starts.

## Still stuck

Open an issue with the output of `-check`, the last 50 log lines, `uname -r`, the CPU architecture and how you installed it ([SUPPORT.md](../SUPPORT.md)). Security problems: [SECURITY.md](../SECURITY.md), not a public issue.
