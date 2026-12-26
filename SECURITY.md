# Security

## What the collector can access

`prioby` loads eBPF programs into the kernel and reads other processes' memory to name their functions. That needs access to the whole host, so treat it like any other tool that runs as root. It does not need `--privileged`: every install gives it the seven capabilities below and drops all others, and its root file system is read-only.

| Access | Why |
|---|---|
| `CAP_BPF`, `CAP_PERFMON` | Load the eBPF programs, attach the probes and sample the CPU. The probes are in the kernel and in Go programs; with `-calls` also in each native program that has the function you name (who writes to the file of such a program, which only works while it is stopped, waits some milliseconds until its probes are gone); and for less than a second in the C library of a Java app, or of a Python or Perl app in an Alpine image, whose stacks cannot be read any more. Debian's kernels, and Ubuntu's from before February 2026, want `CAP_SYS_ADMIN` for the probes and the CPU samples as long as `kernel.perf_event_paranoid` is above its usual 2: there you [lower it](docs/install.md#before-you-start) on the host |
| `CAP_SYS_PTRACE` | Read process memory, to walk interpreter and JIT stacks (Java, .NET, Python, Node, Ruby) |
| `CAP_SYS_RESOURCE` | Raise the locked-memory limit for eBPF maps |
| `CAP_SYSLOG` | Read kernel symbol addresses (`/proc/kallsyms`) |
| `CAP_CHECKPOINT_RESTORE` | Read `/proc/<pid>/map_files`, which names runtime frames. Without it Java, .NET and Python frames would stay unnamed with no error, so the collector exits with code 1 instead |
| `CAP_DAC_READ_SEARCH` | Read other users' binaries and libraries, to name their functions |
| No AppArmor profile (`apparmor=unconfined`; Kubernetes: `appArmorProfile: Unconfined`) | On hosts with AppArmor (Ubuntu, Debian) the default profile of containers hides every program that runs outside containers, and forbids the return probes of `-lock` and `-fileio`. Hosts without AppArmor ignore the setting |
| The host's PIDs (`pid: host`) and cgroups (`cgroup: host`, `/sys/fs/cgroup` read-only) | See every process on the host, and which container or systemd service it belongs to |
| The host's name (`uts: host`) | The `node` label |
| `/sys/kernel/debug` | tracefs: the `sched_process_free` tracepoint, and its own return probes, which it adds to `kprobe_events` (it never touches others') |
| `/var/run/docker.sock` (read-only mount, optional) | Container names and the `version` label (`GET /containers/json` only). The Docker API is root-equivalent whatever the mount mode: remove the mount, and containers show under the first 12 digits of their ID. On Kubernetes, the API with read-only access to pods and nodes instead |

At start the collector checks what it cannot run without, and exits with code 1 if something is missing; `prioby -check` prints the report. It writes no files on the host.

No Parca agent is part of the install. If you run one beside Prioby, its rights are its own: Parca documents it as `privileged`.

## What it sends

Profiles only, and only to the Parca server you name (`-server`; the SDKs: `PRIOBY_SERVER`), over HTTP or HTTPS: `POST /api/profiles/writeraw`. `prioby -check` also reads the `node` label of a Parca agent back from that server. Nothing is sent to us or to a third party. The Parca server itself can look up names at `debuginfod.elfutils.org`, by the build IDs that a Parca agent sends; the collector sends none.

What a reviewer should know is in the profiles:

- **Stacks:** function names, source file paths and line numbers of your processes (also the kernel's function names). For the names of a Bun app's functions the collector reads the memory of the Bun process (never writes it) and the source files that it runs, as that process sees them; of these only function names, or for a callback the call that it is given to with a path that is its first argument (`app.get("/cart/:id", ...)`), file paths and line numbers leave the host. The SDKs' JavaScript stacks (Bun) carry each function's file URL (`file:///app/src/orders.js`). Under Bun the Node SDK reads the app's source files to name functions Bun gives no name; such a name is text of the source: identifiers, a quoted key that reads as a name or a route, and for a callback the call it is given to, with a path that is the call's first argument, without its query: `app.get("/orders", ...)`. No other string is sent; a secret written into such a path in the source (`post("/hooks/T000/B000/…", async () => {…})`) would be.
- **Labels on every collector series:** `comm` (process name), `node`, `container_id`, `prioby_version`, `container` (the container's name, or the systemd service outside containers) and `version`. Kubernetes: also `namespace`, `workload` (the pod's Deployment, StatefulSet, DaemonSet or Job), `pod`, `container_image`, the node's `region` and `zone`, and **every label of the pod**, less those that differ from pod to pod (`pod_template_hash`, `controller_revision_hash` and the like).
- **Network calls** (`-net`): `dport` (the destination port, not the address), `proto` (tcp, udp, unix, grpc, grpc-stream, http), `reply` (none, closed, reset, refused, timeout, error), `phase=connect`, and the latency bucket `le`. The slowest calls (`prioby_slow`) add each call's `start` and `duration`.
- **Incoming requests** (`-in`, off by default): `route`, made from the HTTP request line: the method and the path, with the query string dropped and numbers, UUIDs and long hex segments replaced by `:id` (`GET /orders/:id`), cut at 128 bytes, at most 100 routes per process; `status` (the status class) and the listening `port`. Email addresses, JWTs and long tokens become `:id` too. **Any other path segment (a user name, a slug) is sent as it is.**
- **Other optional kinds:** `-lock`: `lock` (futex, go-mutex); `-fileio`: `op` (read, write). No file names.
- **SDKs:** the process (`comm`, `pid`), its container (`container_id`; on Kubernetes `pod`, `container` and `namespace`), `service`, `version`, `sdk_version`, `kind` (db, http, grpc, fs) and, for database calls, `operation`: the statement's first word and table (`SELECT orders`), at most a bounded number per process (later ones are `other`). No SQL text, parameters, URLs, headers or bodies.

**What is read and not sent.** To tell calls apart that come from different code, `-net` looks, inside the kernel, at the first 128 bytes of each request a client sends (a query, a command, a request line; with TLS, the server's name in the handshake) and turns them into a number, leaving out digits and quoted text. The number is not sent, and the bytes never leave the kernel. `-in` reads the first bytes of each request on a server socket, and keeps only the route above.

## Protect Parca

**Parca has no login.** Anyone who can reach its port can read every profile and write new ones. Keep it on a private network, or put a proxy in front of it that checks a token: the collector, the page and the SDKs send `PRIOBY_TOKEN` as `Authorization: Bearer <token>`. How: [docs/install.md](docs/install.md#protect-parca). The Parca server that the Compose file can start listens on 127.0.0.1 only, until you set `PARCA_BIND`.

Tokens and passwords in `.env` or `/etc/default/prioby` are plain text: make the file readable by its owner only (`chmod 600`).

## The collector's status port and the Prioby page

With `-metrics`, the collector answers `GET /metrics` and `GET /status` on that port, without a login: counters, its version, the node name, the checks and what does not work now, and the connections it cannot time (program, container, on Kubernetes its workload and namespace, PID, port). No profile data and no token; a warning can name a program's path, its container and the Parca server's address. The Compose file and the Kubernetes manifest do not publish the port outside the container or cluster network; the systemd unit binds it to 127.0.0.1.

The Prioby page (`ui/`) reads Parca's query API and the collectors' `/status`; it writes nothing. Without `UI_USER`/`UI_PASSWORD`, `UI_USERS` or `UI_TOKEN` it has no login, and anyone who can open it can read every profile in Parca through it; it logs that at start. So can a website that you visit in the same browser: it lets its own name point to the page's address (DNS rebinding). A login prevents that. The Compose file binds it to 127.0.0.1 (`UI_BIND`); on Kubernetes reach it with `kubectl port-forward`, set a login ([docs/ui.md](docs/ui.md#login)), or put an authenticating proxy in front of it. Its login is plain text without TLS: put HTTPS in front when it leaves a private network. Its container runs as a non-root user, without capabilities and with a read-only file system.

## Reporting a vulnerability

Report it privately on GitHub: open https://github.com/kalyanChowdary2000/prioby-profiler/security/advisories/new (the repository's **Security** tab → **Report a vulnerability**), describe the problem, the version (`prioby -version`) and how to reproduce it. Only the maintainer sees the report; you are credited in the advisory unless you ask not to be.

If that page says private reporting is not enabled, open a public issue titled "security contact" with no details; the maintainer opens a private advisory and invites you to it. Do not post the vulnerability itself in a public issue, pull request or discussion.
