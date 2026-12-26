# rounds.sh [rounds] [seconds] [warm]: (on the VM) no profiler, v1.2.1 with its agent, and the new version, in turn, under the
# same load on four apps that may each use 0.75 CPU (so what a probe takes from an app shows as fewer requests, and
# the host has CPU left for the profiler). One line per run in ~/ab.jsonl.
R=${1:-3} T=${2:-50} W=${3:-40}
APPS="tm-go-plain tm-node-noflags tm-python-plain tm-java-plain"
cd ~/prioby; : > ~/ab.jsonl
docker start tm-db tm-shipping $APPS >/dev/null; for a in $APPS; do docker update --cpus 0.75 $a >/dev/null; done
docker start prioby-parca-1 >/dev/null
old() { docker compose -p prioby -f compose-1.2.1.yml --profile parca "$@"; }
new() { docker compose -p prioby -f compose.yml -f dev.yml "$@"; }
mode() {
  docker rm -f prioby-prioby-1 prioby-parca-agent-1 >/dev/null 2>&1
  case $1 in
    old) old up -d --no-deps --force-recreate parca-agent prioby >/dev/null 2>~/ab.err;;
    new) new up -d --no-deps --force-recreate prioby >/dev/null 2>~/ab.err;;
    all) PRIOBY_LOCK=true PRIOBY_FILEIO=true PRIOBY_RUNQ=true PRIOBY_IN=true PRIOBY_CHAN=true PRIOBY_GC=true new up -d --no-deps --force-recreate prioby >/dev/null 2>~/ab.err;;
  esac
}
set -- ${MODES:-off old new}
n=$#
for r in $(seq 1 $R); do
  for i in $(seq 0 $((n-1))); do
    k=$(( (i + r - 1) % n + 1 )); eval "m=\${$k}"
    mode $m
    sh ~/load.sh $((W + T + 5)) 8 $APPS > /tmp/warm.txt 2>&1 &
    L=$!
    sleep $W
    c="prioby-parca-1"; [ $m = old ] && c="prioby-parca-agent-1 prioby-prioby-1 $c"; [ $m = new -o $m = all ] && c="prioby-prioby-1 $c"
    sh ~/cost.sh $T $c > /tmp/cost.txt 2>&1
    wait $L
    python3 - "$m" "$r" <<'P' >> ~/ab.jsonl
import json,re,sys
o={"mode":sys.argv[1],"round":int(sys.argv[2]),"apps":{},"cost":{}}
for l in open('/tmp/warm.txt'):
    m=re.match(r'(\S+)\s+([\d.]+) req/s\s+p50\s+([\d.]+)\s+p99\s+([\d.]+)\s+errors (\d+)',l)
    if m: o["apps"][m[1]]=dict(rps=float(m[2]),p50=float(m[3]),p99=float(m[4]),errors=int(m[5]))
for l in open('/tmp/cost.txt'):
    m=re.match(r'(\S+)\s+([\d.]+) % of a core\s+(\d+) MiB',l)
    if m: o["cost"][m[1]]=dict(cpu=float(m[2]),mib=int(m[3]))
    m=re.match(r'eBPF programs: ([\d.]+) %',l)
    if m: o["cost"]["ebpf"]=dict(cpu=float(m[1]))
print(json.dumps(o))
P
    tail -1 ~/ab.jsonl
  done
done
for a in $APPS; do docker update --cpus 1 $a >/dev/null; done
