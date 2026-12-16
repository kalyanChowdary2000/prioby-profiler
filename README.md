# Prioby

**Prioby names the function behind database, network and disk waits that stock Parca leaves unnamed.** It is an eBPF collector that runs alongside an unmodified [Parca](https://www.parca.dev/) server and the stock `parca-agent`. No Parca patch, no app code change.

> Status: pre-release. v0.1.0 is not tagged and the image is not published yet ([CHANGELOG](CHANGELOG.md)). Plans: [plan.md](plan.md) (master), [IMPLEMENTATION.md](IMPLEMENTATION.md). Evidence: [docs/NOTES.md](docs/NOTES.md).

## What it does

Stock Parca samples CPU, and with off-CPU recording it samples waits. For a database query, an HTTP call or an `fsync`, it often cannot say which function was waiting. That happens when the thread that waits is not the one that started the call, or the runtime frames are lost. Prioby adds its own kernel probes:

- **`fireweave_net`**: every outgoing TCP round (send → last reply), timed, with the stack of the function that sent it and the destination port (5432 = Postgres, …).
- **`fireweave_fsync`**: every `fsync`, timed and counted exactly, with the calling stack.

Stacks are walked by the OTel eBPF profiler's unwinders, so Java, .NET, Python, Node, Ruby, Go, Rust and C frames are named. The profiles go to your Parca server, next to the agent's CPU profiles.

Optional: **`prioby_calls`** (`-calls`) counts every call of the native functions you name (C, Go, Rust; kernel ≥ 6.6), so CPU per call can be computed. `collector/scripts/compare.mjs` compares two time windows of one app (before and after a deploy) per function: CPU, share of the app's CPU, waits per call, and CPU per call ([install](docs/install.md#compare-two-builds-optional)).

## Quick start

[docs/install.md](docs/install.md): one `docker run` next to your Parca server and agent.

## Support

Measured in this repository's lab (8 languages, each with known slow functions, scored against each app's own timings: [lab/tools-by-language.html](lab/tools-by-language.html)):

| | Named by prioby | Per app only (count and time per port, no function) |
|---|---|---|
| Database wait | Java, .NET (blocking + async), Go, Python (+ asyncio), Rust (blocking + async), Ruby | Node, Bun |
| Network wait | .NET, Python, Rust (blocking), Ruby | Java and Go (Java is named by the stock agent's off-CPU data), Node, Bun, real async Rust |
| Disk (fsync) | Java, .NET, Go, Python, Node, Rust, Ruby; exact call counts in all 8 | Bun (counts only) |

- Kernel: Linux ≥ 5.10 with BTF; tested on 7.0. Architecture: arm64 tested; x86_64 builds, not yet run.
- Parca server v0.30.1 and parca-agent v0.52.1 tested. The agent is **required**: it provides CPU profiles and the debuginfo that names native (Rust, C) frames.
- Privileges: six capabilities, host PID and cgroup namespaces, no `--privileged` ([SECURITY.md](SECURITY.md)).
- Not covered by the collector: async calls in Node and Bun (the function returned before the wait), Bun function names (the `bun` binary has no unwind tables), memory. The opt-in SDKs below cover async calls and memory. See the gap map in [plan.md §3](plan.md).

## Opt-in SDKs

For what the kernel cannot see (async calls, memory inside a runtime), an app can load a Prioby SDK with one line: Node and Bun, Python, Ruby, Java, .NET. Off unless `PRIOBY_SDK_ENABLED=1`; sends to the same Parca server. Not published yet; install from this repository: [docs/sdk/](docs/sdk/README.md). Measured results and cost per language: [results page](lab/tools-by-language.html#sdk).

## Ours and reused

- **Ours:** the eBPF probes (`collector/bpf/`), the collector (`collector/`), the profile types, the lab and its judge (`lab/`).
- **Reused, run unmodified, not shipped:** the Parca server and `parca-agent`.
- **Reused, linked into the binary:** Parca's fork of the OpenTelemetry eBPF profiler, vendored in [`third_party/`](third_party/opentelemetry-ebpf-profiler/) with our patches as separate commits (one so far: the Ruby 3.3 arm64 offset). It keeps its own licenses.

Pyroscope appears in the 8 lab apps and in the frozen results as a comparison baseline; the collector does not use Pyroscope. Parca, Pyroscope and Coroot are the names of their owners' projects.

## Repository

| Path | What |
|---|---|
| `collector/` | The `prioby` collector (Go) and its eBPF probes (`bpf/`) |
| `third_party/opentelemetry-ebpf-profiler/` | Vendored profiler library with our patches |
| `sdk/` | Opt-in SDKs: `node/` (also Bun), `python/`, `ruby/`, `java/`, `dotnet/` |
| `deploy/compose.lab.yml` | The collector next to the lab's Parca |
| `lab/` | Lab: Parca server + agent (`parca/`), 8 test apps, load, judge and results (`tool-matrix/`), results page |
| `docs/` | Install guide, SDK pages (`sdk/`), SDK spec, NOTES (evidence), architecture page |
| `scripts/` | `fetch-upstream.sh` (reference checkouts at the pins), `third-party.sh` (regenerates `licenses/`) |

## License

Apache-2.0 ([LICENSE](LICENSE)), except the eBPF C in `collector/bpf/`, which is GPL-2.0 ([collector/bpf/LICENSE](collector/bpf/LICENSE); the kernel requires a GPL-compatible license). The vendored profiler keeps its licenses. Licenses of the modules linked into the binary: [licenses/](licenses/README.md). GPL source: [GPL-SOURCE.md](GPL-SOURCE.md). The SDKs are Apache-2.0; the .NET SDK uses two MIT libraries from Microsoft, fetched at build time and not committed.
