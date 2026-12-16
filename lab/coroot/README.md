# coroot-lab: Coroot next to Parca

Coroot's official `deploy/docker-compose.yaml`, with the UI on port 8180 instead of 8080 (pocket_calculator uses 8080) and ClickHouse's HTTP port exposed on `127.0.0.1:18123` so scripts can read what Coroot stores.

```bash
docker compose up -d          # UI: http://localhost:8180
```

What runs: `node-agent` (eBPF, privileged, host PID namespace), `cluster-agent`, the `coroot` server, Prometheus (metrics) and ClickHouse (traces, profiles, logs).

## What Coroot stores, and where

| Data | Where | Example |
|---|---|---|
| A span per HTTP / Postgres / ClickHouse… call, captured on the **calling** side by eBPF | ClickHouse `otel_traces` | `ServiceName='/docker/calc-loadgen'`, `SpanName='POST'`, `Duration` in ns |
| Request and query counters and latency histograms | Prometheus, e.g. `container_http_requests_total`, `container_postgres_inbound_queries_total` | |
| CPU profiles, one per container per 60 s, user space only | ClickHouse `profiling_samples` + `profiling_stacks` (innermost frame first) | `Type='ebpf:cpu:nanoseconds'` |

Data is kept for 7 days (ClickHouse TTL).

A call is recorded only if Coroot can see the calling container. Requests from the Mac into a container go through Docker Desktop's port forwarding and aren't captured, so `calc_langs/compare-tools.mjs` runs its load generator in a container.

Run `node ../calc_langs/compare-tools.mjs` to measure the same runs with Parca and Coroot.
