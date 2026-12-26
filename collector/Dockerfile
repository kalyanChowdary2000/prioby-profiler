# Build context: the prioby-profiler repo root. The profiler is the vendored copy in third_party/ (go.mod replace).
#   docker build -f collector/Dockerfile -t prioby .
#   docker buildx build --platform linux/arm64,linux/amd64 --build-arg VERSION=$(git describe --tags --always --dirty) -f collector/Dockerfile .
# Go pinned to go.mod (go 1.26.0), the same as parca-agent v0.52.1. The build stage runs on the
# builder's own arch and cross-compiles (no emulation): bpf2go makes both arches' eBPF objects,
# tests run natively (the packages of the vendored profiler that we changed, then ours), then go
# build for TARGETARCH.
# Base images pinned by digest (Dependabot updates them: .github/dependabot.yml).
FROM --platform=$BUILDPLATFORM golang:1.26@sha256:5f240956f965ebed294243ca174e775f8357e25d3a7bce8923d69c0909b08f7f AS build
RUN apt-get update && apt-get install -y --no-install-recommends clang llvm libbpf-dev && rm -rf /var/lib/apt/lists/*
# The same for the tests and the build, which then finds all but the link done.
ENV CGO_ENABLED=0 GOFLAGS=-trimpath
WORKDIR /src
COPY third_party/opentelemetry-ebpf-profiler ./third_party/opentelemetry-ebpf-profiler
RUN cd third_party/opentelemetry-ebpf-profiler && go test ./asm/... ./interpreter/dotnet ./interpreter/hotspot ./interpreter/interpreterconfig ./interpreter/nodev8 ./interpreter/perl ./interpreter/php ./interpreter/python ./interpreter/ruby ./process ./processmanager/... ./remotememory ./tls ./tracer && go test -run 'TestAddPLT|TestFollow|TestHashChainEnds|TestInlined|TestOffsetsAndSizes|TestLookupLimits|TestFDEWithoutInstructions|TestOpenReadsNoData' ./interpreter/go ./libpf/pfelf ./nativeunwind/elfunwindinfo
COPY collector/go.mod collector/go.sum ./collector/
WORKDIR /src/collector
RUN go mod download
COPY collector ./
RUN go generate ./... && go test ./...
# Only here: an ARG is part of every RUN below it, and a new version or the second architecture would repeat them all.
ARG TARGETARCH
ARG VERSION=dev
RUN GOOS=linux GOARCH=$TARGETARCH go build -ldflags "-X main.version=$VERSION" -o /prioby .

# The static binary alone, for the release assets and hosts without Docker (deploy/systemd):
#   docker buildx build --target binary --output dist -f collector/Dockerfile .
FROM scratch AS binary
COPY --from=build /prioby /prioby

FROM debian:stable-slim@sha256:a64d9dbf633e2a2503afac76be521dc25d9b5765150b30d31a3914d4ae969cab
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="prioby" \
      org.opencontainers.image.description="Names the function behind database, network and disk waits; a companion collector for Parca" \
      org.opencontainers.image.source="https://github.com/kalyanChowdary2000/prioby-profiler" \
      org.opencontainers.image.version="$VERSION" \
      org.opencontainers.image.revision="$REVISION" \
      org.opencontainers.image.licenses="Apache-2.0 AND GPL-2.0-only"
# CA certificates, for an https:// Parca server (the slim image has none). SSL_CERT_FILE can point at a private CA.
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
# Licenses: ours, the eBPF C (GPL-2.0) with where its source is, and every Go module linked in (scripts/third-party.sh).
COPY LICENSE GPL-SOURCE.md /licenses/
COPY collector/bpf/LICENSE /licenses/collector-bpf-GPL-2.0
COPY licenses /licenses/third-party
COPY --from=build /prioby /prioby
ENTRYPOINT ["/prioby"]
