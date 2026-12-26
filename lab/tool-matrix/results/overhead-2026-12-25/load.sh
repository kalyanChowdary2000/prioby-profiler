# load.sh <seconds> <workers per app> [apps...]: mixed load on the test apps, all at the same time; prints requests per second per app
s=$1 w=$2; shift 2
[ $# = 0 ] && set -- tm-go-plain tm-node-noflags tm-python-plain tm-java-plain tm-ruby-plain tm-rust tm-dotnet-plain tm-bun
for c in "$@"; do
  docker run --rm --cpus 1 --network toolmatrix -v ~/src/lab/tool-matrix:/lg:ro node:24-slim node /lg/loadgen.mjs http://$c:8080 $s $w '[["GET","/cpu",15],["POST","/memory",15],["POST","/disk",15],["GET","/db",25],["GET","/net",25]]' > ~/load-$c.json 2>&1 &
done; wait
for c in "$@"; do node -v >/dev/null 2>&1; python3 -c "
import json,sys
r=json.loads(open('$HOME/load-$c.json').read().strip().split('\n')[-1])
n=sum(r['counts'].values()); print('%-16s %7.1f req/s  p50 %6.2f  p99 %7.2f  errors %d' % ('$c', n*1000/(r['endedAt']-r['startedAt']), r['latencyMs']['p50'], r['latencyMs']['p99'], sum(r['errors'].values())))"; done
