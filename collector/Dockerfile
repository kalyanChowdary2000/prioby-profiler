# Build context: the prioby-profiler repo root. The profiler is the vendored copy in third_party/ (go.mod replace).
#   docker build -f collector/Dockerfile -t prioby .
# Go pinned to go.mod (go 1.26.0), the same as parca-agent v0.52.1.
FROM golang:1.26 AS build
RUN apt-get update && apt-get install -y --no-install-recommends clang llvm libbpf-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY third_party/opentelemetry-ebpf-profiler ./third_party/opentelemetry-ebpf-profiler
COPY collector/go.mod collector/go.sum ./collector/
WORKDIR /src/collector
RUN go mod download
COPY collector ./
RUN go generate ./... && go test ./... && CGO_ENABLED=0 go build -trimpath -o /prioby .

FROM debian:stable-slim
COPY --from=build /prioby /prioby
ENTRYPOINT ["/prioby"]
