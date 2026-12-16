# Raw eBPF probe runner: bpftrace plus tools to read symbols. Runs privileged with the host PID namespace.
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends bpftrace binutils procps ca-certificates && rm -rf /var/lib/apt/lists/*
ENTRYPOINT ["bpftrace"]
