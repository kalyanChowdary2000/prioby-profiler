#!/bin/sh
# Check out the upstream reference repos at the pinned commits into upstream/ (git-ignored, D17).
# Pins: docs/project/NOTES.md Phase 0. Reference only: the collector builds from the Go module proxy (collector/go.mod).
set -eu
cd "$(dirname "$0")/.."
fetch() { # name url commit
  if [ ! -d "upstream/$1/.git" ]; then git clone --filter=blob:none --no-checkout "$2" "upstream/$1"; fi
  git -C "upstream/$1" fetch --quiet origin "$3" 2>/dev/null || true
  git -C "upstream/$1" -c advice.detachedHead=false checkout --quiet "$3"
  echo "$1 $(git -C "upstream/$1" rev-parse --short HEAD)"
}
fetch parca https://github.com/parca-dev/parca.git d9b8bc4f4304a451c300d9391d5904b110fc5627
fetch parca-agent https://github.com/parca-dev/parca-agent.git 37014a9f9e925b509c8fc86d23ddf04a5c12e956
fetch opentelemetry-ebpf-profiler https://github.com/parca-dev/opentelemetry-ebpf-profiler.git e145e0e53748f97a18d4692291520a827b10336a
