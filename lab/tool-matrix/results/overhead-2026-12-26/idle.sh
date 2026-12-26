#!/bin/bash
# idle.sh <binary> [seconds] [after]: the collector's CPU per half second while the apps are idle, read without starting any program
cd ~/prioby; T=${2:-40}
docker rm -f prioby-prioby-1 >/dev/null 2>&1; cp -f $1 ~/prioby-dev.new && mv ~/prioby-dev.new ~/prioby-dev
X_PROCS=$P docker compose -p prioby -f compose.yml -f dev.yml up -d --no-deps --force-recreate prioby >/dev/null 2>&1
c=/sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' prioby-prioby-1).scope/cpu.stat
exec 9<> <(:); sleep ${3:-20}
use() { while read -r k v; do [ $k = usage_usec ] && U=$v && break; done < $c; }
use; p=$U; first=$U; t0=$EPOCHREALTIME; out=
for ((i=0;i<T*2;i++)); do read -t 0.5 -u 9; use; out+="$(( (U-p+500)/1000 )) "; p=$U; done
t1=$EPOCHREALTIME
echo "== $(basename $1) ${P:+GOMAXPROCS=$P }ms of CPU per half second:"; echo "$out" | fold -w 150
awk -v a=$first -v z=$p -v s=$t0 -v e=$t1 'BEGIN{printf "in all %.2f %% of a core\n",(z-a)/(e-s)/1e4}'
echo "$out" | tr ' ' '\n' | grep . | sort -n | awk '{v[NR]=$1} END{printf "median %d ms per half second = %.2f %%; the ten largest:", v[int((NR+1)/2)], v[int((NR+1)/2)]/5; for(i=NR;i>NR-10;i--) printf " %d", v[i]; print ""}'
