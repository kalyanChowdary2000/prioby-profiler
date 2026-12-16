# Build context: the prioby-profiler repo root. The profiler is the vendored copy in third_party/ (go.mod replace).
#   docker build -f collector/Dockerfile -t prioby .
#   docker buildx build --platform linux/arm64,linux/amd64 --build-arg VERSION=v0.1.0 -f collector/Dockerfile .
# Go pinned to go.mod (go 1.26.0), the same as parca-agent v0.52.1. The build stage runs on the
# builder's own arch and cross-compiles (no emulation): bpf2go makes both arches' eBPF objects,
# tests run natively, then go build for TARGETARCH.
FROM --platform=$BUILDPLATFORM golang:1.26 AS build
ARG TARGETARCH
ARG VERSION=dev
RUN apt-get update && apt-get install -y --no-install-recommends clang llvm libbpf-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY third_party/opentelemetry-ebpf-profiler ./third_party/opentelemetry-ebpf-profiler
COPY collector/go.mod collector/go.sum ./collector/
WORKDIR /src/collector
RUN go mod download
COPY collector ./
RUN go generate ./... && go test ./... && CGO_ENABLED=0 GOOS=linux GOARCH=$TARGETARCH go build -trimpath -ldflags "-X main.version=$VERSION" -o /prioby .

FROM debian:stable-slim
COPY --from=build /prioby /prioby
ENTRYPOINT ["/prioby"]
