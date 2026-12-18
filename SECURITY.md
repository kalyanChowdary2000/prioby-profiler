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
| `pid: host` | See every process on the host |
| `cgroup: host` | Read container IDs from `/proc/<pid>/cgroup` |
| `/sys/kernel/debug` | tracefs, for the `sched_process_free` tracepoint |
| `/sys/fs/cgroup` (read-only) | Container IDs |
| `/var/run/docker.sock` (read-only mount, optional) | Container names and the `version` label (`GET /containers/json` only). The Docker API is root-equivalent whatever the mount mode; leave the mount out and these labels are left out. On Kubernetes, the API with read-only access to pods instead (`deploy/kubernetes/prioby.yaml`) |

Kernel: Linux 5.10 or newer with BTF (`/sys/kernel/btf/vmlinux`). Tested on 7.0 (arm64). The collector checks the kernel, BTF, tracefs, the host PID namespace and its capabilities at start and exits with code 1 if one is missing (`prioby -check` prints the report).

## The stock Parca agent

The one-command install (`deploy/compose.yml`) also runs the stock `parca-agent` as Parca documents it: `privileged: true`, the host's PIDs, and the Docker socket (container names and labels). Those rights are the agent's, not prioby's; review them as you would any Parca install.

## What it sends

Profiles only, to the Parca server given by `-server`, over HTTP or HTTPS: `POST /api/profiles/writeraw`. Labels: `comm`, `pid`, `node`, `container_id`, `dport`, and with container labels on `container`, `version` (Kubernetes: also `namespace`, `pod`). Stacks hold function names, source file paths and line numbers from your processes. No SQL text, request data, arguments or payloads are read.

**Parca's WriteRaw endpoint has no authentication.** Anyone who can reach the Parca server can write profiles to it. Keep the Parca server on a private network, or put a proxy in front of it that checks a token: prioby sends `PRIOBY_TOKEN` as `Authorization: Bearer <token>`, and so do the SDKs. The try-it server of `deploy/compose.yml` listens on 127.0.0.1 only.

## The collector's status port and the Prioby page

With `-metrics`, the collector answers `GET /metrics` and `GET /status` on that port: counters, its version, the node name and the start-up checks, without a login. No profile data and no token. The Compose file and the Kubernetes manifest do not publish the port outside the container or cluster network.

The Prioby page (`ui/`) reads Parca's query API and the collectors' `/status`; it writes nothing. Without `UI_USER`/`UI_PASSWORD` or `UI_TOKEN` it has no login, like Parca's HTTP API, and anyone who can open it can read every profile in Parca through it; it logs that at start. The Compose file binds it to 127.0.0.1; on Kubernetes reach it with `kubectl port-forward`, set a login ([docs/ui.md](docs/ui.md#login)), or put an authenticating proxy in front of it. Its basic auth is plain text without TLS: put HTTPS in front when it leaves a private network. Its container runs as a non-root user.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting for this repository (Security tab → "Report a vulnerability"). Do not open a public issue for a security problem.
