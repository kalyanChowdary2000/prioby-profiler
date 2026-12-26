#!/bin/sh
# The local equivalent of CI (.github/workflows/ci.yml). Run from anywhere: sh scripts/check.sh [collector|sdks|config]...
# No argument runs all three. The end-to-end test on a Docker host is separate: node tests/e2e/run.mjs (tests/e2e/README.md). Stops at the first failure.
# Needs: Docker (with Compose), Node >= 20, Python >= 3.11. Ruby >= 3.1 and Bun, or Docker runs their checks.
set -eu
cd "$(dirname "$0")/.."
passed=""
step() { # name command...
  name=$1; shift
  echo "==> $name"
  if ! "$@"; then echo "FAILED: $name"; [ -n "$passed" ] && printf "passed before it:%s\n" "$passed"; exit 1; fi
  passed="$passed
  $name"
}

ruby_check() {
  if command -v ruby >/dev/null && ruby -e 'exit(Gem::Version.new(RUBY_VERSION) >= Gem::Version.new("3.1"))'; then
    ruby sdk/ruby/lib/prioby.rb
  else # macOS ships Ruby 2.6
    docker run --rm -v "$PWD/sdk/ruby:/w:ro" -w /w ruby:3.3-slim ruby lib/prioby.rb
  fi
}

bun_check() { # the Node SDK under Bun: bun:jsc is internal, so a Bun release can break the CPU sampler
  if command -v bun >/dev/null; then
    bun sdk/node/index.cjs
  else
    for b in 1.3 1; do docker run --rm -v "$PWD/sdk/node:/w:ro" -w /w "oven/bun:$b" bun index.cjs || return 1; done # and the newest
  fi
}
compose_flags() { # compose.yml's exact collector command line, given to the image just built: an unknown flag exits 2
  docker compose -f deploy/compose.yml config --format json |
    node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).services.prioby.command.join("\0"))' |
    xargs -0 sh -c 'docker run --rm prioby:check "$@" -version' sh
}
manifests() { # the Kubernetes manifests and the Helm chart's output, against the Kubernetes schemas (fetched from GitHub)
  docker run --rm -v "$PWD/deploy/helm:/h:ro" alpine/helm:3.19.0 lint /h/prioby || return 1
  t=$(mktemp) && docker run --rm -v "$PWD/deploy/helm:/h:ro" --entrypoint sh alpine/helm:3.19.0 -c '
    helm template prioby /h/prioby -n parca && # and with every optional secret
    helm template prioby /h/prioby -n parca --set tokenSecret=s,caSecret=s,ui.loginSecret=s' > "$t" || { rm -f "$t"; return 1; }
  for try in 1 2 3; do # kubeconform waits without limit for a download that stalls: a minute for each try
    r=0
    docker run --rm --init -v "$PWD/deploy/kubernetes:/d:ro" -v "$t:/chart.yaml:ro" --entrypoint timeout \
      ghcr.io/yannh/kubeconform:v0.7.0-alpine 60 /kubeconform -strict -summary /d /chart.yaml || r=$?
    [ $r = 143 ] || break
    echo "the schemas did not arrive within a minute (try $try of 3)"
  done
  rm -f "$t"; return $r
}

collector() { # go generate (bpf2go) and go test run inside the build stage
  step "collector image (go generate, go test, go build)" docker build --build-arg VERSION="$(git describe --tags --always --dirty 2>/dev/null || echo dev)" -f collector/Dockerfile -t prioby:check .
  step "compose.yml's collector flags exist in the image (prioby:check ... -version)" compose_flags
}
sdks() {
  step "Node SDK self-check" node sdk/node/index.cjs
  step "Node SDK self-check under Bun" bun_check
  step "Python SDK self-check" sh -c 'cd sdk/python && python3 -m prioby'
  step "Ruby SDK self-check" ruby_check
  step "Java SDK build and self-check" sh sdk/java/build.sh
  step ".NET SDK build and self-check" sh sdk/dotnet/build.sh
}
config() {
  step "compose file" docker compose -f deploy/compose.yml config -q
  step "compose file, --profile parca" docker compose -f deploy/compose.yml --profile parca config -q
  step "compose file, built from source" docker compose -f deploy/compose.yml -f deploy/compose.build.yml --profile parca config -q
  step "compose file, Parca with TLS, token and storage" env PARCA_TOKEN=check docker compose -f deploy/compose.yml -f deploy/compose.parca-secure.yml --profile parca config -q
  step "demo compose file" docker compose -f deploy/demo/compose.yml config -q
  step "demo-lab compose file" docker compose -f deploy/demo-lab/compose.yml config -q
  step "version pins and SDK versions match VERSION" sh scripts/bump-version.sh --check
  step "Kubernetes manifests and Helm chart (kubeconform)" manifests
  step "Prometheus alert rules (promtool)" docker run --rm --entrypoint promtool -v "$PWD/deploy/prometheus:/p:ro" prom/prometheus:v3.5.0 test rules /p/prioby-alerts.test.yaml
  for f in tools/compare/*.mjs ui/*.mjs scripts/*.mjs tests/e2e/*.mjs lab/tool-matrix/*.mjs; do step "node --check $f" node --check "$f"; done
  for f in ui/*.js; do step "node --check $f (browser module)" sh -c 'node --input-type=module --check < "$1"' sh "$f"; done
  step "compare.mjs pprof decoder test" node --test tools/compare/compare.test.mjs
  step "Prioby UI server test (fake Parca)" node --test ui/server.test.mjs
  step "Prioby page logic test (views.js)" node --test ui/views.test.mjs
  step "lab tool-matrix scoring math test (lib.mjs)" node --test lab/tool-matrix/lib.test.mjs
  step "UI image" docker build -q -f ui/Dockerfile -t prioby-ui:check .
  step "relative links in the docs" node scripts/check-links.mjs
}

[ $# -eq 0 ] && set -- collector sdks config
for part in "$@"; do
  case $part in collector|sdks|config) $part ;; *) echo "unknown part: $part (collector, sdks, config)"; exit 2 ;; esac
done
printf "all passed:%s\n" "$passed"
