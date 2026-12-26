#!/bin/bash
# endurance.sh <binary with a profiling port> <label> <minutes>: does the collector grow? A host that builds all the time (many code addresses, many
# short programs, a new program file every second). Once a minute: the live heap after a collection, the process, the kernel part.
B=$1 L=$2 M=$3; cd /tmp; mkdir -p soak; docker rm -f capped >/dev/null 2>&1
for i in 1 2 3; do cat > soak/s$i.cc <<C
#include <regex>
#include <map>
#include <functional>
#include <iostream>
#include <unordered_map>
#include <variant>
template<int N> struct F$i { std::map<int, std::function<int(int)>> m; std::variant<int, double, std::string> v; int f(int x) { m[N] = [=](int y) { return x + y + N; }; v = std::to_string(x); return m[N](x) + std::get<std::string>(v).size(); } };
template<int N> int g$i(int x) { if constexpr (N > 0) return F$i<N>().f(x) + g$i<N - 1>(x); else return x; }
int main(int c, char** a) { std::regex r("a(b|c)*d"); std::cout << std::regex_match(a[0], r) << g$i<120>(c); }
C
done
CXX=$(ls /usr/bin/clang++-1? /usr/bin/clang++ /usr/bin/g++ 2>/dev/null | head -1); CC=$(ls /usr/bin/clang-1? /usr/bin/clang /usr/bin/gcc 2>/dev/null | head -1)
echo "compilers: $CXX $CC; $(nproc) CPUs"
END=$(( $(date +%s) + M*60 + 15 ))
for i in 1 2; do (while [ $(date +%s) -lt $END ]; do for o in -O0 -O2 -Os; do ${CXX:-$CC} $o -std=c++17 -c soak/s$i.cc -o soak/o$i.o 2>/dev/null || $CC $o -x c++ -std=c++17 -c soak/s$i.cc -o soak/o$i.o 2>/dev/null; done; done) & done
(n=0; while [ $(date +%s) -lt $END ]; do n=$((n+1)); for k in 1 2 3 4 5 6 7 8 9 10; do /bin/ls / >/dev/null; python3 -c 'sum(range(1000))'; perl -e '1'; done; cp /bin/sed soak/new; echo $n >> soak/new; ./soak/new --version >/dev/null; done) &
cat > soak/T.java <<C
import java.util.*;
class T { public static void main(String[] a) { Map<Integer,String> m = new HashMap<>(); long e = System.nanoTime() + 3_000_000_000L; int i = 0; while (System.nanoTime() < e) { m.put(i++ % 5000, "x" + i); } System.out.println(m.size()); } }
C
run() { docker run --rm --name soak-$1 --cpus 2 -v /tmp/soak:/w:ro "${@:2}" >/dev/null 2>&1; } # a CI host: every container is new
(while [ $(date +%s) -lt $END ]; do
  run net mcr.microsoft.com/dotnet/sdk:10.0 sh -c 'dotnet new console -o /t && cd /t && dotnet build && dotnet bin/Debug/net10.0/t.dll'
  run java eclipse-temurin:21-jdk sh -c 'javac -d /tmp /w/T.java && java -cp /tmp T'
  run node node:22-slim node -e 'const e = Date.now() + 3000, m = new Map(); let i = 0; while (Date.now() < e) m.set(i++ % 5000, JSON.stringify({ i }))'
  run py python:3.13-slim python -c 'import time, json, re, http.client, asyncio; e = time.time() + 3
while time.time() < e: json.loads(json.dumps({str(i): i for i in range(500)}))'
  run rb ruby:3.4-slim ruby -rjson -e 'e = Time.now + 3; JSON.parse(JSON.dump((0..500).to_h { |i| [i, i.to_s] })) while Time.now < e'
  run php php:8.4-cli-alpine php -r '$e = time() + 3; while (time() < $e) json_decode(json_encode(range(0, 500)));'
done) &
setsid -f bash ~/sweep/cap.sh $((M*60+30)) $B -net -fsync -server http://127.0.0.1:17076 -node $L </dev/null > ~/sweep/$L.log 2>&1; sleep 10
p0=$(awk '/^processes/{print $2}' /proc/stat)
for m in $(seq 1 $M); do sleep 55
  d=/sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' capped).scope
  a=$(awk '/^anon /{print int($2/1048576)}' $d/memory.stat) k=$(awk '/^kernel /{print int($2/1048576)}' $d/memory.stat)
  curl -s "http://127.0.0.1:6060/debug/pprof/heap?gc=1&debug=1" | awk -v m=$m -v a=$a -v k=$k -v p=$(( $(awk '/^processes/{print $2}' /proc/stat)-p0 )) '/^# HeapAlloc/{h=$4}/^# HeapObjects/{o=$4}END{printf "min %2d: live heap %.1f MiB (%d objects), process %d MiB, kernel %d MiB, %d processes so far\n",m,h/1048576,o,a,k,p}'
done
curl -s -o ~/sweep/$L.heap.gz "http://127.0.0.1:6060/debug/pprof/heap?gc=1"
/usr/local/go/bin/go tool pprof -sample_index=inuse_space -top -nodecount=22 $B ~/sweep/$L.heap.gz 2>/dev/null | cut -c1-150
docker kill -s INT capped >/dev/null; wait; docker ps -q --filter name=soak- | xargs -r docker rm -f >/dev/null; rm -f soak/T.java soak/s1.cc soak/s2.cc soak/s3.cc soak/o1.o soak/o2.o soak/new; tail -2 ~/sweep/$L.log | cut -c1-200
