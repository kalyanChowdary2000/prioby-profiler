#!/bin/sh
# Loads the collector's eBPF programs on this host's kernel and checks that it writes to Parca: CI's bpf job on
# GitHub's x86_64 and arm64 Ubuntu runners (.github/workflows/ci.yml), or any Linux Docker host.
# Needs the image prioby:check (sh scripts/check.sh collector), Docker and curl.
#   sh scripts/bpf-smoke.sh            # compose.yml's rights (its capabilities, no AppArmor profile), default probes (-fsync -net)
#   sh scripts/bpf-smoke.sh all        # --privileged, every probe (the flags in $all below)
#   sh scripts/bpf-smoke.sh caps-all   # compose.yml's rights, every probe
#   sh scripts/bpf-smoke.sh kernel     # compose.yml's rights, no Parca: collector/kernel_test.go, what the probes measure against what an app did
# Starts its own Parca and collector (containers prioby-smoke*, network prioby-smoke), removed at the end.
# Not next to another prioby that runs -lock, -fileio or -in: a collector with those clears prioby's kprobe events at start.
set -eu
mode=${1:-default}
IMAGE=${IMAGE:-prioby:check}
PARCA_IMAGE=ghcr.io/parca-dev/parca:v0.30.1 # the version compose.yml runs
caps="--security-opt apparmor=unconfined --security-opt no-new-privileges --cap-drop ALL --cap-add BPF --cap-add PERFMON --cap-add SYS_PTRACE --cap-add SYS_RESOURCE --cap-add SYSLOG --cap-add CHECKPOINT_RESTORE --cap-add DAC_READ_SEARCH"
all="-fsync -net -unix -lock -fileio -runq -off-cpu -in -chan -gc -ruby-cpu"
case $mode in
  default) run=$caps flags="-fsync -net" want=2 ;;
  all) run=--privileged flags=$all want=7 ;; # -unix, -chan and -gc attach with -net's probes, -ruby-cpu with the CPU samples: no line of their own
  caps-all) run=$caps flags=$all want=7 ;;
  kernel)
    cd "$(dirname "$0")/.."
    docker build -q --target build -t prioby:kerneltest -f collector/Dockerfile .
    bun=$(docker create oven/bun:1.4.4) # for TestKernelBun
    docker cp -q "$bun:/usr/local/bin/bun" "${TMPDIR:-/tmp}/prioby-bun" && docker rm "$bun" >/dev/null
    # -c: "go test" alone builds a binary without a symbol table, where -calls finds nothing. -v /tmp: the test files on
    # the host's disk, not only on the container's overlayfs. Not as a user with more rights than an install has: what
    # only that user may do would pass here and fail there.
    # shellcheck disable=SC2086 # $caps is a word list
    exec docker run --rm $caps --pid host --cgroupns host -v /sys/kernel/debug:/sys/kernel/debug -v /sys/fs/cgroup:/sys/fs/cgroup:ro -v /tmp -v "${TMPDIR:-/tmp}/prioby-bun:/usr/local/bin/bun:ro" prioby:kerneltest \
      sh -c "go test -c -o /tmp/kernel.test . && /tmp/kernel.test -test.v -test.run ${2:-Kernel}" ;;
  *) echo "unknown mode: $mode (default, all, caps-all, kernel)"; exit 2 ;;
esac

cleanup() {
  docker rm -f prioby-smoke prioby-smoke-parca >/dev/null 2>&1 || true
  docker network rm prioby-smoke >/dev/null 2>&1 || true
  rm -f "${tmp:-}"
}
trap cleanup EXIT
cleanup
echo "kernel: $(uname -srm); mode $mode: $flags"
docker network create prioby-smoke >/dev/null
docker run -d --name prioby-smoke-parca --network prioby-smoke "$PARCA_IMAGE" /parca --http-address=:7070 >/dev/null

# shellcheck disable=SC2086 # $run and $flags are word lists
collector() { docker run --network prioby-smoke --pid host --cgroupns host $run -e NODE_NAME=smoke \
  -v /sys/kernel/debug:/sys/kernel/debug -v /sys/fs/cgroup:/sys/fs/cgroup:ro "$@"; }

i=0
until collector --rm "$IMAGE" -server http://prioby-smoke-parca:7070 -ping >/dev/null 2>&1; do
  i=$((i + 1)); [ $i -lt 30 ] || { echo "Parca did not answer"; docker logs prioby-smoke-parca; exit 1; }; sleep 2
done
echo "==> prioby -check"
collector --rm "$IMAGE" -check -server http://prioby-smoke-parca:7070

echo "==> prioby $flags"
# shellcheck disable=SC2086
collector -d --name prioby-smoke -p 127.0.0.1:19464:9464 "$IMAGE" -server http://prioby-smoke-parca:7070 $flags -flush 5s -metrics :9464 >/dev/null
tmp=$(mktemp)
last=0 i=0
while [ "$last" = 0 ] && [ $i -lt 60 ]; do # up to 2 minutes for the tracer to load and the first write
  dd if=/dev/zero of="$tmp" bs=4k count=1 conv=fsync 2>/dev/null # something to time: an fsync on this host
  [ "$(docker inspect -f '{{.State.Running}}' prioby-smoke)" = true ] || break
  last=$(curl -s http://127.0.0.1:19464/metrics | awk '$1 == "prioby_last_write_timestamp_seconds" { print $2 }')
  last=${last:-0} i=$((i + 1))
  sleep 2
done
docker logs prioby-smoke 2>&1 | tail -40
got=$(docker logs prioby-smoke 2>&1 | grep -c 'probe .* attached' || true)
fail=""
[ "$(docker inspect -f '{{.State.Running}}' prioby-smoke)" = true ] || fail="$fail; the collector exited"
[ "$got" -ge "$want" ] || fail="$fail; $got of $want probes attached"
[ "$last" != 0 ] || fail="$fail; no write to Parca"
if docker logs prioby-smoke 2>&1 | grep -q '(uprobe_multi)'; then
  echo "note: Go per-goroutine probes (-net's Go calls, -chan, -gc, Go mutex) are off on this kernel (they need uprobe_multi, 6.6+)"
fi
[ -z "$fail" ] || { echo "FAILED${fail}"; exit 1; }
echo "ok: $got probes attached, last write at $last, on $(uname -r)"
