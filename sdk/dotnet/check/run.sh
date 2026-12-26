#!/bin/sh
# Started by ../build.sh in containers that hold only a .NET runtime and cannot write but in /check: the check app
# (Program.cs) with the SDK on. V: the SDK's version
set -u
sdk=/w/build/Prioby.dll net=${DOTNET_VERSION%%.*}
app="dotnet /check/app/check.dll"
mkdir -p "/check/$net" && cd "/check/$net" || exit 1
export TMPDIR="$PWD" PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://127.0.0.1:1 PRIOBY_FLUSH=60
fail() { echo "FAILED on .NET $DOTNET_VERSION: $*"; cat out err; exit 1; }
# on <mode> [VAR=value]...: what the app prints goes to out, what the SDK says to err
on() { mode=$1; shift; rm -f counts; timeout -s KILL 60 env DOTNET_STARTUP_HOOKS=$sdk "$@" $app $mode >out 2>err || fail "$mode $*: exit code $?"; }
said() { grep -qF -- "$1" err || fail "it did not say: $1"; }

on "self /testdata/identity.tsv"
grep -qx "the hook needs System.Private.CoreLib" out || fail "the hook needs a library that an older .NET or a trimmed app may lack: .NET would end the app"
on memory PRIOBY_MEMORY=1
grep -qx "memory ok" out || fail memory
on broken PRIOBY_MEMORY=1
said "prioby: memory stopped: "
on threads PRIOBY_MEMORY=1
grep -qx "threads ok" out || fail threads
[ "$net" -gt 10 ] || said "prioby: memory stopped: 100000 threads of this app have ended"

# what is wrong with a set-up is said in one line, and the app runs on
on job PRIOBY_SDK_ENABLED=true
said "prioby: off: PRIOBY_SDK_ENABLED is true, want 1"
on job PRIOBY_FLUSH=x PRIOBY_MEMORY=true
said "prioby: PRIOBY_FLUSH=x is not seconds between 0 and 86400: using 10"
said "prioby: PRIOBY_MEMORY=true is not 1 or 0: memory stays off"
said "; memory: off; nothing to send: set PRIOBY_MEMORY=1"
on job PRIOBY_SERVER=ftp://me:s3cret@parca PRIOBY_MEMORY=1
said "prioby: not started: PRIOBY_SERVER=ftp://***@parca is not an address like http://parca:7070"
mkdir -p alone && cp $sdk alone/
on job DOTNET_STARTUP_HOOKS="$PWD/alone/Prioby.dll"
said "prioby: not started: $PWD/alone/net8.0 is missing: copy the SDK's whole folder"

# a job that ends at once: all of it arrives, and a server that does not answer holds it up for 2 s
$app server >server &
trap "kill $!" EXIT
until grep -qs listening server; do sleep 0.1; done
on job PRIOBY_SERVER=127.0.0.1:18080/ PRIOBY_TOKEN="t0k
" PRIOBY_SERVICE='shop "a"' PRIOBY_VERSION=1.4 PRIOBY_MEMORY=1 PRIOBY_COUNT=Save
grep -q "^__name__=prioby_memory comm=dotnet pid=[0-9]* sdk_version=$V service=shop \"a\" version=1.4 auth=Bearer t0k: .*Shop.Job.Make" server || fail "no memory of a short job: $(cat server)"
start=$(date +%s)
on job PRIOBY_SERVER=http://me:s3cret@127.0.0.1:18080/slow PRIOBY_MEMORY=1
said "prioby: sdk $V on, sending to http://127.0.0.1:18080/slow; hooks: none (the collector names .NET waits); memory: on"
said "prioby: writeraw: no answer from http://127.0.0.1:18080/slow in 2 s"
[ $(($(date +%s) - start)) -lt 8 ] || fail "held up for $(($(date +%s) - start)) s"

if [ "$net" -gt 10 ]; then
  on job PRIOBY_COUNT=Save
  said "prioby: count not started: PRIOBY_COUNT does not work on .NET $net yet"
  echo "ok on .NET $DOTNET_VERSION (memory; no counts, which it says)"
  exit
fi

grep -q "^__name__=prioby_calls .* auth=Bearer t0k: Shop.Job.Save" server || fail "no calls of a short job: $(cat server)"
on busy PRIOBY_COUNT=Shop.Busy.Save,C,Down,First,Never
grep -qx "busy ok" out || fail busy
said "prioby: count: 100000 calls of Shop.Host.Never have not ended"

# counted methods do and give back what they do without the SDK, the counts are exact, and a method that is not counted is named
all='Priced,Outer,Inner,Late.Get,Fails,Locked,When,Cell,Slice,Kind,Full,Own,ByName,Caller,Current,Same,LoadAsync,Repo.GetAsync,Shop.Repo.Late,Kept,NotHere,Shop.Late/<>c/<<-cctor>b__3_0>d.MoveNext' # the last one as the page shows it: an async lambda
cat >want <<EOF
Program.<<Main>\$>g__Priced|0_N 1000
Shop.IRepo.Own 1
Shop.Late.Get 1
Shop.Late/<>c/<<-cctor>b__3_0>d.MoveNext 1
Shop.Repo.ByName 1
Shop.Repo.Caller 1
Shop.Repo.Cell 2
Shop.Repo.Fails 1
Shop.Repo.Inner 10
Shop.Repo.Outer 10
Shop.Repo.Shop.IRepo.Full 1
Shop.Repo.Slice 1
Shop.Repo/<GetAsync>d__N.MoveNext 1, 30 ms
Shop.Repo/<Late>d__N.MoveNext 1
Shop.Repo/<LoadAsync>d__N.MoveNext 1, 30 ms
EOF
shapes() {
  $app shapes >off || exit 1
  on shapes PRIOBY_COUNT="$all" "$@"
  diff off out || fail "with the SDK the app does something else ($*)"
  sed 's/d__[0-9]*/d__N/; s/|0_[0-9]*/|0_N/' counts | diff want - || fail "wrong counts ($*)"
}
shapes
said "no method named NotHere so far"
on shapes DOTNET_EnableDiagnostics=0 PRIOBY_MEMORY=1 PRIOBY_COUNT=Outer,Current,Kind,Locked,When,Kept
said "prioby: memory not started: no diagnostics channel"
grep -qx "Shop.Repo.Outer 10" counts || fail "no counts without memory"
for why in "Current (calls GetCurrentMethod)" "Kind (generic)" "Locked ([MethodImpl(Synchronized)])" "When (has a catch with a when)" "Kept (in an assembly that can be unloaded)"; do said "Shop.Repo.$why"; done

# an app with a Harmony of its own (without its deps.json, .NET takes every library in the folder as the app's)
cp -r /check/app own && rm own/check.deps.json && cp /w/build/net8.0/0Harmony.dll own/
app="dotnet own/check.dll"
on job PRIOBY_COUNT=Save
said "prioby: count not started: the app uses Harmony itself (0Harmony.dll)"

if [ "$net" = 8 ]; then # published with a .NET 8 of its own: compiled ahead of time, and as a single file
  app=/check/ahead/check
  shapes DOTNET_ReadyToRunExcludeList=check
  on job PRIOBY_COUNT=Save
  said "prioby: count: nothing counted in check, compiled ahead of time (PublishReadyToRun): set DOTNET_ReadyToRunExcludeList=check"
  app=/check/single/check
  on job PRIOBY_COUNT=Save PRIOBY_MEMORY=1
  said "prioby: count not started: not possible in a self-contained single-file app"
  said "; memory: on"
fi
echo "ok on .NET $DOTNET_VERSION"
