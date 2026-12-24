# Security

## What the collector can access

`prioby` loads eBPF programs and reads other processes' memory to name their functions. It needs host-level access. It does not need `--privileged`.

| Access | Why |
|---|---|
| `CAP_BPF`, `CAP_PERFMON` | Load the eBPF programs and attach kprobes |
| `CAP_SYS_PTRACE` | Read process memory, to walk interpreter and JIT stacks (Java, .NET, Python, Node, Ruby) |
| `CAP_SYS_RESOURCE` | Raise the locked-memory limit for eBPF maps |
| `CAP_SYSLOG` | Read kernel symbol addresses (`/proc/kallsyms`) |
| `CAP_CHECKPOINT_RESTORE` | Read `/proc/<pid>/map_files`, which names runtime frames. Without it Java, .NET and Python frames stay unnamed with no error, so the collector exits with code 1 instead. Kernels before 5.9: `CAP_SYS_ADMIN` |
| `CAP_DAC_READ_SEARCH` | Read other users' binaries and libraries, to name their frames. The container installs drop every other capability (`cap_drop: [ALL]`, `drop: [ALL]`) |
| `pid: host` | See every process on the host |
| `cgroup: host` | Read container IDs from `/proc/<pid>/cgroup` |
| `/sys/kernel/debug` | tracefs: the `sched_process_free` tracepoint, and with `-lock`, `-fileio` or `-in` it writes return probes to `kprobe_events` (a host's LSM profile can block that write: that probe is then skipped, `probe ...: skipped: ...`, and the others run) |
| `/sys/fs/cgroup` (read-only) | Container IDs |
| `/var/run/docker.sock` (read-only mount, optional) | Container names and the `version` label (`GET /containers/json` only). The Docker API is root-equivalent whatever the mount mode; leave the mount out and these labels are left out. On Kubernetes, the API with read-only access to pods instead (`deploy/kubernetes/prioby.yaml`) |

Kernel: Linux 5.10 or newer with BTF (`/sys/kernel/btf/vmlinux`). Tested on 7.0 (arm64) by hand, and in CI on GitHub's Ubuntu 22.04 and 24.04 runners ([docs/support.md](docs/support.md#where-it-is-tested)). The collector checks the kernel, BTF, tracefs, the host PID namespace and its capabilities at start and exits with code 1 if one is missing (`prioby -check` prints the report).

## The stock Parca agent

The one-command install (`deploy/compose.yml`) also runs the stock `parca-agent` as Parca documents it: `privileged: true`, the host's PIDs, and the Docker socket (container names and labels). Those rights are the agent's, not prioby's; review them as you would any Parca install.

## What it sends

Profiles only, to the Parca server given by `-server` (the SDKs: `PRIOBY_SERVER`), over HTTP or HTTPS: `POST /api/profiles/writeraw`. Nothing else leaves the host, and nothing goes anywhere but that server. What a reviewer should know is in them:

- **Stacks:** function names, source file paths and line numbers of your processes (also the kernel's function names). The SDKs' JavaScript stacks (Bun) carry each function's file URL (`file:///app/src/orders.js`). Under Bun the Node SDK reads the app's source files to name functions Bun gives no name; such a name is text of the source: identifiers, a quoted key that reads as a name or a route, and for a callback the call it is given to, with a path that is the call's first argument, without its query: `app.get("/orders", ...)`. No other string is sent; a secret written into such a path in the source (`post("/hooks/T000/B000/…", async () => {…})`) would be.
- **Labels on every collector series:** `comm` (process name), `pid`, `node`, `container_id`, `prioby_version`; with container labels on, `container` and `version` (Kubernetes: also `namespace`, `pod`, `container_image`, the node's `region` and `zone`, and **every label of the pod**, named like Prometheus' labelmap, less the per-pod ones the agent drops: `pod_template_hash`, `controller_revision_hash` and the like).
- **Network waits** (`-net`): `dport` (the destination port, not the address), `proto` (tcp, udp, grpc, grpc-stream, http), `reply` (none, closed, reset, refused, timeout, error), `phase=connect`, and the latency bucket `le`. The slowest calls (`prioby_slow`) add each call's `start` and `duration`.
- **Incoming requests** (`-in`, off by default): `route`, made from the HTTP request line: the method and the path, with the query string dropped and numbers, UUIDs and long hex segments replaced by `:id` (`GET /orders/:id`), cut at 128 bytes, at most 100 routes per process; `status` (the status class) and the listening `port`. Email addresses, JWTs and long tokens become `:id` too. **Any other path segment (a user name, a slug) is sent as it is.**
- **Other optional kinds:** `-lock`: `lock` (futex, go-mutex); `-fileio`: `op` (read, write). No file names.
- **SDKs:** `service`, `sdk_version`, `kind` (db, http, grpc) and, for database calls, `operation`: the statement's first word and table (`SELECT orders`), at most a bounded number per process (later ones are `other`). No SQL text, parameters, URLs, headers or bodies.

The collector reads no SQL text, arguments or payloads; `-in` reads the first bytes of each request on a server socket to find its request line and keeps only the route above.

**Parca's WriteRaw endpoint has no authentication.** Anyone who can reach the Parca server can write profiles to it. Keep the Parca server on a private network, or put a proxy in front of it that checks a token: prioby sends `PRIOBY_TOKEN` as `Authorization: Bearer <token>`, and so do the SDKs. The try-it server of `deploy/compose.yml` listens on 127.0.0.1 only.

## The collector's status port and the Prioby page

With `-metrics`, the collector answers `GET /metrics` and `GET /status` on that port: counters, its version, the node name and the start-up checks, without a login. No profile data and no token. The Compose file and the Kubernetes manifest do not publish the port outside the container or cluster network.

The Prioby page (`ui/`) reads Parca's query API and the collectors' `/status`; it writes nothing. Without `UI_USER`/`UI_PASSWORD` or `UI_TOKEN` it has no login, like Parca's HTTP API, and anyone who can open it can read every profile in Parca through it; it logs that at start. The Compose file binds it to 127.0.0.1; on Kubernetes reach it with `kubectl port-forward`, set a login ([docs/ui.md](docs/ui.md#login)), or put an authenticating proxy in front of it. Its basic auth is plain text without TLS: put HTTPS in front when it leaves a private network. Its container runs as a non-root user.

## Reporting a vulnerability

Report it privately on GitHub: open https://github.com/kalyanChowdary2000/prioby-profiler/security/advisories/new (the repository's **Security** tab → **Report a vulnerability**), describe the problem, the version (`prioby -version`) and how to reproduce it. Only the maintainer sees the report; you are credited in the advisory unless you ask not to be.

If that page says private reporting is not enabled, open a public issue titled "security contact" with no details; the maintainer opens a private advisory and invites you to it. Do not post the vulnerability itself in a public issue, pull request or discussion.
