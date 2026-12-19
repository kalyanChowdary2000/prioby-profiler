# GPL-2.0 source

The `prioby` binary and image contain two eBPF parts licensed GPL-2.0. The Linux kernel requires a GPL-compatible license for eBPF programs that use GPL-only helpers. Their complete source, with the build scripts, is in this repository at the commit the image was built from: the image's `org.opencontainers.image.revision` label names that commit (`docker inspect`), and each release image tag (`v1.0.0` and later) has a matching git tag. The image carries the license texts and this file under `/licenses`.

| Part | Source | How it is built |
|---|---|---|
| Our probes: every file in [`collector/bpf/`](collector/bpf/) | `fsync.bpf.c`, `net.bpf.c`, `calls.bpf.c`, `grpc.bpf.c`, `in.bpf.c`, `lock.bpf.c`, `fileio.bpf.c`, `runq.bpf.c`, the headers `sample.h`, `sock.h`, `waits.h`, and `vmlinux.h` with `arm64/` and `x86/` | `go generate` in `collector/` runs `bpf2go` with clang (the `//go:generate` lines in `collector/probes.go`, `calls.go`, `grpc.go`, `in.go` and `waits.go`); the Dockerfile does this on every build |
| The profiler's eBPF unwinder (`tracer.ebpf.amd64`, `tracer.ebpf.arm64`, embedded via the Go module) | [`third_party/opentelemetry-ebpf-profiler/support/ebpf/`](third_party/opentelemetry-ebpf-profiler/support/ebpf/) | Its own Makefile in that folder; the prebuilt objects are checked in upstream and used as they are |

Changes we made to GPL files: none so far. Our patches to the vendored profiler (`interpreter/ruby/ruby.go`, `interpreter/dotnet/*.go`, `processmanager/processinfo.go`, and others listed by the command below) are Go code under Apache-2.0; no file under `support/ebpf/` was changed. Every change to `third_party/` is its own commit: `git log -- third_party/opentelemetry-ebpf-profiler`.

License texts: [`collector/bpf/LICENSE`](collector/bpf/LICENSE) and [`third_party/opentelemetry-ebpf-profiler/support/ebpf/LICENSE`](third_party/opentelemetry-ebpf-profiler/support/ebpf/LICENSE) (GPL-2.0).
