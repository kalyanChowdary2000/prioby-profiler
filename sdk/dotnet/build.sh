#!/bin/sh
# Builds build/ (Prioby.dll plus its three MIT dependencies) in a .NET SDK container, then runs the self-checks: sh sdk/dotnet/build.sh
set -e
cd "$(dirname "$0")"
docker run --rm -v "$PWD:/w" -w /w mcr.microsoft.com/dotnet/sdk:10.0 sh -c '
  rm -rf build obj bin && dotnet publish Prioby.csproj -c Release -o build --nologo -v q &&
  rm -rf obj bin &&
  printf "#r \"/w/build/Prioby.dll\"\nPrioby.Sdk.SelfCheck()\n" > /tmp/check.fsx && dotnet fsi --quiet --exec /tmp/check.fsx &&
  # forced failures, the app must still run: unreachable server; the hook without its dependencies
  dotnet new console -o /tmp/app >/dev/null &&
  echo "var keep = new List<string>(); var t = DateTime.UtcNow; while (DateTime.UtcNow - t < TimeSpan.FromSeconds(2)) { keep.Add(t.ToString() + keep.Count); Thread.Sleep(1); } Console.WriteLine(\"app ok\");" > /tmp/app/Program.cs &&
  dotnet build /tmp/app -o /tmp/app/out --nologo -v q >/dev/null &&
  export PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://127.0.0.1:1 PRIOBY_FLUSH=0.5 &&
  DOTNET_STARTUP_HOOKS=/w/build/Prioby.dll dotnet /tmp/app/out/app.dll 2>/tmp/err1 | grep -q "app ok" &&
  grep -q "^prioby: sdk 0.1.0 on, sending to http://127.0.0.1:1; hooks: none (the collector names .NET waits); memory: on" /tmp/err1 &&
  grep -q "^prioby: writeraw: " /tmp/err1 &&
  mkdir /tmp/alone && cp build/Prioby.dll /tmp/alone/ &&
  DOTNET_STARTUP_HOOKS=/tmp/alone/Prioby.dll dotnet /tmp/app/out/app.dll 2>/tmp/err2 | grep -q "app ok" &&
  grep -q "^prioby: not started: " /tmp/err2 &&
  # PRIOBY_COUNT: 1000 + 1 + 1 + 3 + 1 calls (local functions of top-level code, one that throws, a method, an async
  # method timed until its Task ends); none for a name not defined or a method not listed. Output: name, calls, and for the slow two: 19 ms or more
  dotnet new console -o /tmp/count >/dev/null && cat > /tmp/count/Program.cs <<"EOF" &&
static int Priced(int n) => n * 2;
static void Slow() => Thread.Sleep(20);
static void Fails() => throw new InvalidOperationException();
static int Other() => 1;
long sum = 0;
for (var i = 0; i < 1000; i++) sum += Priced(i);
Slow();
try { Fails(); } catch (InvalidOperationException) { }
for (var i = 0; i < 3; i++) sum += new Shop.Repo().Save();
await Shop.Repo.LoadAsync();
sum += Other();
var rec = (Dictionary<string, (long Calls, long Ns)>)AppDomain.CurrentDomain.GetAssemblies().First(a => a.GetName().Name == "Prioby").GetType("Prioby.Sdk+Count")!.GetMethod("Recorded")!.Invoke(null, null)!;
foreach (var (k, v) in rec.OrderBy(k => k.Key, StringComparer.Ordinal)) Console.WriteLine($"{k} {v.Calls} {(k.EndsWith("Slow|0_1") || k.EndsWith("LoadAsync") ? v.Ns >= 19_000_000 : "-")}");
namespace Shop { class Repo { public int Save() => 1; public static async Task LoadAsync() => await Task.Delay(30); } }
EOF
  dotnet build /tmp/count -o /tmp/count/out --nologo -v q >/dev/null &&
  PRIOBY_FLUSH=60 PRIOBY_COUNT="Priced, Slow,Fails,Repo.Save,LoadAsync,NotHere" DOTNET_STARTUP_HOOKS=/w/build/Prioby.dll dotnet /tmp/count/out/count.dll 2>/tmp/err1 >/tmp/out1 &&
  grep -q "hooks: count Fails LoadAsync NotHere Priced Repo.Save Slow (the collector names" /tmp/err1 &&
  cat > /tmp/want1 <<"EOF" && { diff /tmp/want1 /tmp/out1 || { cat /tmp/out1; false; }; } && echo "count ok" &&
Program.<<Main>$>g__Fails|0_2 1 -
Program.<<Main>$>g__Priced|0_0 1000 -
Program.<<Main>$>g__Slow|0_1 1 True
Shop.Repo.LoadAsync 1 True
Shop.Repo.Save 3 -
EOF
  echo "forced failures ok" || { cat /tmp/err1 /tmp/err2 2>/dev/null; exit 1; }'
