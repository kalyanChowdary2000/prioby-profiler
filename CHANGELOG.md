# Changelog

## v0.1.0 — not released yet

First release: the eBPF collector (L1) next to stock Parca.

- `prioby` collector: names the function behind database and network waits (`fireweave_net`, timed per outgoing TCP round, per destination port) and disk waits (`fireweave_fsync`, exact fsync counts), using the OTel eBPF profiler's unwinders for Java, .NET, Python, Node, Ruby, Go, Rust and C.
- Ruby 3.3 on arm64 named (patched profiler in `third_party/`, `during_gc` offset).
- Images for linux/arm64 and linux/amd64 (amd64 not yet run on an x86 kernel); `-version` flag.
- Health check (`-ping`), capability check at start-up, frame-type counter in the log.

Known gaps: see README "Support".
