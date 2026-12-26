# memory.sh <v130|new|old...>: memory of the profiler as `docker stats` shows it (what a client sees), after 70 s under the load of the published run
APPS="tm-go-plain tm-node-noflags tm-python-plain tm-java-plain"
cd ~/prioby
docker start tm-db tm-shipping $APPS prioby-parca-1 >/dev/null; for a in $APPS; do docker update --cpus 0.75 $a >/dev/null; done
old() { docker compose -p prioby -f compose-1.2.1.yml --profile parca "$@"; }
new() { docker compose -p prioby -f compose.yml -f dev.yml "$@"; }
put() { cp -f $1 ~/prioby-dev.new && mv ~/prioby-dev.new ~/prioby-dev; }
for m in "$@"; do
  docker rm -f prioby-prioby-1 prioby-parca-agent-1 >/dev/null 2>&1
  case $m in
    old) old up -d --no-deps --force-recreate parca-agent prioby >/dev/null 2>&1; C="prioby-parca-agent-1 prioby-prioby-1";;
    v130) put ~/lk/v130; new up -d --no-deps --force-recreate prioby >/dev/null 2>&1; C=prioby-prioby-1;;
    new) put ${NEW:-~/sweep/new44}; new up -d --no-deps --force-recreate prioby >/dev/null 2>&1; C=prioby-prioby-1;;
  esac
  sh ~/load.sh 75 8 $APPS > /tmp/l.txt 2>&1 & L=$!
  sleep 70; echo "== $m: $(docker inspect -f '{{.Config.Image}}' prioby-prioby-1)"
  docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' $C
  for c in $C; do d=/sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' $c).scope
    awk -v c=$c -v t=$(cat $d/memory.current) '/^(anon|kernel|vmalloc|inactive_file|active_file) /{v[$1]=$2/1048576} END{printf "   %s: current %.0f, process %.0f, kernel %.0f, file cache %.0f+%.0f MiB\n",c,t/1048576,v["anon"],v["kernel"],v["active_file"],v["inactive_file"]}' $d/memory.stat; done
  wait $L; grep -c 'req/s' /tmp/l.txt
done
for a in $APPS; do docker update --cpus 1 $a >/dev/null; done
docker rm -f prioby-prioby-1 prioby-parca-agent-1 >/dev/null 2>&1; docker stop -t 2 $APPS >/dev/null; echo done
