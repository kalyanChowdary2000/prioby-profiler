# cost.sh <seconds> <container...>: CPU (percent of one core, from the cgroup's own counter) and memory (anonymous, MiB) of containers, and the time spent in eBPF programs
t=$1; shift
cg(){ echo /sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' $1).scope; }
u(){ awk '/^usage_usec/{print $2}' $(cg $1)/cpu.stat; }
bpf(){ sudo bpftool prog show -j 2>/dev/null | python3 -c "
import json,sys
print(' '.join('%s:%d:%d'%(p.get('name','?').replace(' ','_')+'/'+str(p['id']), p.get('run_time_ns',0), p.get('run_cnt',0)) for p in json.load(sys.stdin)))"; }
sudo sysctl -qw kernel.bpf_stats_enabled=1
i=0; for c in "$@"; do eval "a$i=$(u $c)"; i=$((i+1)); done; bpf > /tmp/bpf0; t0=$(date +%s%N); grep '^ctxt' /proc/stat > /tmp/ctx0
sleep $t
t1=$(date +%s%N); i=0; for c in "$@"; do eval "x=\$a$i"; y=$(u $c); m=$(awk '/^anon /{printf "%.0f",$2/1048576}' $(cg $c)/memory.stat); echo "$c $(( (y-x)*100000/((t1-t0)/1000) ))" | awk -v m=$m '{printf "%-24s %6.2f %% of a core   %5d MiB\n", $1, $2/1000, m}'; i=$((i+1)); done
bpf > /tmp/bpf1; grep '^ctxt' /proc/stat > /tmp/ctx1
python3 - $t <<'E'
import sys
rd=lambda f:{x.rsplit(':',2)[0]:tuple(map(int,x.rsplit(':',2)[1:])) for x in open(f).read().split()}
a,b=rd('/tmp/bpf0'),rd('/tmp/bpf1'); t=float(sys.argv[1]); tot=0; rows={}
for k,(ns,n) in b.items():
    o=a.get(k,(0,0)); d,c=ns-o[0],n-o[1]; tot+=d; nm=k.split('/')[0]; r=rows.setdefault(nm,[0,0]); r[0]+=d; r[1]+=c
c0,c1=int(open('/tmp/ctx0').read().split()[1]),int(open('/tmp/ctx1').read().split()[1])
print('eBPF programs: %.2f %% of a core; context switches %.0f/s'%(tot/t/1e7,(c1-c0)/t))
for nm,(d,c) in sorted(rows.items(),key=lambda x:-x[1][0])[:10]: print('   %-18s %6.2f %%  %8.0f/s  %6.0f ns'%(nm,d/t/1e7,c/t,d/max(c,1)))
E
sudo sysctl -qw kernel.bpf_stats_enabled=0
