# Build context: the Fireweave_ebpf folder. The profiler fork comes from the Go module proxy (pinned in go.mod, checked by go.sum).
#   docker build -f companion/Dockerfile -t fwcollector .
# Go pinned to go.mod (go 1.26.0), the same as parca-agent v0.52.1.
FROM golang:1.26 AS build
RUN apt-get update && apt-get install -y --no-install-recommends clang llvm libbpf-dev && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY companion/go.mod companion/go.sum ./companion/
WORKDIR /src/companion
RUN go mod download
COPY companion ./
RUN go generate ./... && go test ./... && CGO_ENABLED=0 go build -trimpath -o /fwcollector .

FROM debian:stable-slim
COPY --from=build /fwcollector /fwcollector
ENTRYPOINT ["/fwcollector"]
