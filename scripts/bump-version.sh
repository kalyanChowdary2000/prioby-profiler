#!/bin/sh
# One version for the repository, in VERSION: the image tags in deploy/ and the docs, the release download links, the
# Helm chart, and every SDK's package version (the SDKs move with the release, so a tag can never skip their changes).
#   sh scripts/bump-version.sh 1.2.0            # writes VERSION and every pin; then add '## v1.2.0' to CHANGELOG.md
#   sh scripts/bump-version.sh --check          # fails when a pin differs from VERSION (scripts/check.sh config)
#   sh scripts/bump-version.sh --check v1.2.0   # also fails when VERSION is not the tag (release.yml)
# Builds from source report `git describe` instead: PRIOBY_VERSION in deploy/compose.build.yml.
set -eu
cd "$(dirname "$0")/.."
case ${1:-} in
  --check)
    mode=check V=$(cat VERSION)
    if [ -n "${2:-}" ] && [ "v$V" != "$2" ]; then echo "VERSION is $V but the tag is $2: run sh scripts/bump-version.sh ${2#v}, commit, tag again"; exit 1; fi ;;
  '' | -*) echo "usage: sh scripts/bump-version.sh X.Y.Z | --check [vX.Y.Z]"; exit 2 ;;
  *) mode=write V=${1#v} ;;
esac
case $V in '' | *[!0-9A-Za-z.-]*) echo "bad version: '$V'"; exit 2 ;; esac
[ "$mode" = write ] && printf '%s\n' "$V" > VERSION
VRE=$(printf '%s' "$V" | sed 's/\./\\\\./g') # 1.2.0 as the regex 1\.2\.0, for the Node self-check's assert

bad=0
pin() { # file sed-arguments...: rewrites the file, or in --check reports it when the rewrite would change it
  f=$1; shift
  sed -E "$@" "$f" > "$f.bump"
  if cmp -s "$f" "$f.bump"; then rm "$f.bump"
  elif [ "$mode" = write ]; then cat "$f.bump" > "$f"; rm "$f.bump"; echo "updated $f"
  else rm "$f.bump"; echo "$f: a version pin is not $V"; bad=1
  fi
}
IMG="s#(ghcr\.io/kalyanchowdary2000/prioby(-ui)?):v[0-9][0-9A-Za-z.-]*#\1:v$V#g"
DL="s#(prioby-profiler/releases/download)/v[0-9][0-9A-Za-z.-]*#\1/v$V#g"
LINE="s#(prioby: sdk )[0-9][^ ]*( on)#\1$V\2#g" # the SDKs' startup line, in docs and self-checks
SIG="s#(release\.yml@refs/tags/)v[0-9][0-9A-Za-z.-]*#\1v$V#g" # the tag that a release's signatures name
TGZ="s#(/prioby-)[0-9][0-9A-Za-z.-]*\.tgz#\1$V.tgz#g" # the Helm chart's release asset
N='[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?' # a version in a sentence

for f in README.md docs/*.md docs/sdk/*.md deploy/compose.yml deploy/kubernetes/*.yaml ui/app.js .github/workflows/release.yml; do
  pin "$f" -e "$IMG" -e "$DL" -e "$LINE" -e "$TGZ" -e "$SIG" -e "s#v$N( is the published release)#v$V\2#" -e "s#(install files on the )v$N( release)#\1v$V\3#" \
    -e "s#(\*\*Status:\*\* version |the SDK's own version \(|io\.github\.kalyanchowdary2000:prioby:|dotnet add package Prioby --version |PRIOBY_SDK: \")$N#\1$V#g" -e "s#(saved as .prioby-)$N(\.jar)#\1$V\3#"
done
pin deploy/helm/prioby/Chart.yaml -e "s#^version: .*#version: $V#" -e "s#^appVersion: .*#appVersion: \"v$V\"#"
pin sdk/node/package.json -e "s#^(  \"version\": \")[^\"]*#\1$V#"
pin sdk/node/index.cjs -e "s#^(const VERSION = ')[^']*#\1$V#" -e "s#(prioby: sdk )[0-9][^ ]*( on)#\1$VRE\2#"
pin sdk/python/pyproject.toml -e "s#^(version = \")[^\"]*#\1$V#"
pin sdk/python/prioby/__init__.py -e "s#^(__version__ = \")[^\"]*#\1$V#"
pin sdk/python/prioby/__main__.py -e "$LINE" -e "s#(\[\"sdk_version\"\] == \")[^\"]*#\1$V#"
pin sdk/ruby/prioby.gemspec -e "s#^(  s\.version = \")[^\"]*#\1$V#"
pin sdk/ruby/lib/prioby.rb -e "s#^(  VERSION = \")[^\"]*#\1$V#"
pin sdk/java/src/prioby/Agent.java -e "s#(String VERSION = \")[^\"]*#\1$V#"
pin sdk/java/build.sh -e "s#(Implementation-Version: )[0-9][0-9A-Za-z.-]*#\1$V#" -e "$LINE"
pin sdk/dotnet/Prioby.csproj -e "s#(<Version>)[^<]*#\1$V#"
pin sdk/dotnet/Sdk.cs -e "s#(const string Version = \")[^\"]*#\1$V#"
pin sdk/dotnet/build.sh -e "$LINE"

[ "$mode" = check ] && [ $bad = 0 ] && echo "every pin is $V"
exit $bad
