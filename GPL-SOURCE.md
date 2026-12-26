# GPL-2.0 source

The `prioby` binary and image contain two eBPF parts licensed GPL-2.0. The Linux kernel requires a GPL-compatible license for eBPF programs that use GPL-only helpers. Their complete source, with the build scripts, is in the repository https://github.com/kalyanChowdary2000/prioby-profiler at the commit they were built from: the image's `org.opencontainers.image.revision` label names it (`docker inspect`), and each release (`v1.0.0` and later) has a git tag of the same name, which `prioby -version` prints. The image carries the license texts and this file under `/licenses`; releases after v1.3.0 have them as `licenses.tar.gz` too, for the binary.

| Part | Source | How it is built |
|---|---|---|
| Our probes | Every file in [`collector/bpf/`](collector/bpf/) | `go generate` in `collector/` runs `bpf2go` with clang (the `//go:generate` lines in `collector/*.go`); the Dockerfile does this on every build |
| The profiler's eBPF unwinder (`tracer.ebpf.amd64`, `tracer.ebpf.arm64`, embedded via the Go module) | [`third_party/opentelemetry-ebpf-profiler/support/ebpf/`](third_party/opentelemetry-ebpf-profiler/support/ebpf/) | Its own Makefile in that folder, with clang 17: `make TARGET_ARCH=amd64`, then `arm64`. The two objects are checked in beside the source that they were built from; up to v1.3.0 they are upstream's own |

Changes we made to the vendored profiler are commits of their own, after the one that brought in the unmodified copy: `git log -- third_party/opentelemetry-ebpf-profiler`. Its Go code is under Apache-2.0. For the GPL files alone: `git log -- third_party/opentelemetry-ebpf-profiler/support/ebpf` (up to v1.3.0 only the unmodified copy).

License texts: [`collector/bpf/LICENSE`](collector/bpf/LICENSE) and [`third_party/opentelemetry-ebpf-profiler/support/ebpf/LICENSE`](third_party/opentelemetry-ebpf-profiler/support/ebpf/LICENSE) (GPL-2.0).
