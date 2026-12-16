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

Kernel: Linux 5.10 or newer with BTF (`/sys/kernel/btf/vmlinux`). Tested on 7.0 (arm64). The collector does not check the version.

## What it sends

Profiles only, to the Parca server given by `-server`, over HTTP: `POST /api/profiles/writeraw`. Labels: `comm`, `pid`, `container_id`, `dport`. Stacks hold function names from your processes. No request data, arguments or payloads are read.

**Parca's WriteRaw endpoint has no authentication.** Anyone who can reach the Parca server can write profiles to it. Keep the Parca server on a private network.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting for this repository (Security tab → "Report a vulnerability"). Do not open a public issue for a security problem.
