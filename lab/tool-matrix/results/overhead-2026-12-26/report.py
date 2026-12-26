# report.py <rounds file>: the median of each mode, its change against no profiler, and each round's value
import json,sys
from statistics import median
rows=[json.loads(l) for l in open(sys.argv[1]) if l.strip()]
modes=list(dict.fromkeys(r["mode"] for r in rows)); apps=list(dict.fromkeys(a for r in rows for a in r["apps"]))
med=lambda m,f:median([f(r) for r in rows if r["mode"]==m])
of=lambda m,a:[r["apps"][a] for r in rows if r["mode"]==m and a in r["apps"]] # a round in which the load generator gave no result for an app is left out
amed=lambda m,a,k:median([x[k] for x in of(m,a)])
off={a:amed("off",a,"rps") for a in apps} if "off" in modes else {}
for m in modes:
    print("==",m,"rounds",sum(r["mode"]==m for r in rows))
    for a in apps:
        v=amed(m,a,"rps"); each=[x["rps"] for x in of(m,a)]
        print("  %-18s %7.1f req/s %s  p50 %6.2f p99 %7.2f  err %d   %s"%(a,v,"%+5.1f%%"%(100*(v/off[a]-1)) if off else "",amed(m,a,"p50"),amed(m,a,"p99"),sum(x["errors"] for x in of(m,a)),each))
    names=[]
    for r in rows:
        if r["mode"]==m: names+= [k for k in r["cost"] if k not in names]
    for c in names:
        print("  %-24s cpu %6.2f %% of a core  %s   %s"%(c,med(m,lambda r:r["cost"].get(c,{}).get("cpu",0)),"mem %d MiB"%med(m,lambda r:r["cost"].get(c,{}).get("mib",0)) if c!="ebpf" else "",[r["cost"].get(c,{}).get("cpu") for r in rows if r["mode"]==m]))
