#!/bin/sh
# Builds build/ (Prioby.dll plus its MIT dependencies) in a .NET SDK container, then runs the self-checks on .NET 8, 9
# and 10: sh sdk/dotnet/build.sh
set -e
cd "$(dirname "$0")"
docker run --rm --cpus=1 -v "$PWD:/w" -w /w mcr.microsoft.com/dotnet/sdk:10.0 sh -c '
  rm -rf build obj bin && dotnet publish Prioby.csproj -c Release -o build --nologo -v q &&
  rm -rf obj bin &&
  printf "#r \"/w/build/Prioby.dll\"\nPrioby.Sdk.SelfCheck()\n" > /tmp/check.fsx && dotnet fsi --quiet --exec /tmp/check.fsx'
# the app with the SDK on, on each runtime: .NET 8 and 9 ship an older System.Text.Json than the SDK uses (own load context)
for v in 8.0 9.0 10.0; do
docker run --rm --cpus=1 -v "$PWD:/w" -w /w -e V=$v mcr.microsoft.com/dotnet/sdk:$v sh -c '
  # forced failures, the app must still run: unreachable server; the hook without its dependencies
  dotnet new console -o /tmp/app >/dev/null &&
  cat > /tmp/app/Program.cs <<"EOF" &&
using System.Net;
var got = 0;
if (Environment.GetEnvironmentVariable("CHECK_UPLOAD") is { } at) // a stand-in for Parca: counts the uploads it gets
{
    var srv = new HttpListener(); srv.Prefixes.Add(at); srv.Start();
    new Thread(() => { while (true) { var c = srv.GetContext(); if (c.Request.Url!.AbsolutePath == "/api/profiles/writeraw" && c.Request.Headers["authorization"] == "Bearer t0k" && new StreamReader(c.Request.InputStream).ReadToEnd().Contains("prioby_memory")) Interlocked.Increment(ref got); c.Response.Close(); } }) { IsBackground = true }.Start();
}
var keep = new List<string>(); var t = DateTime.UtcNow;
while (DateTime.UtcNow - t < TimeSpan.FromSeconds(2)) { keep.Add(new string((char)(97 + keep.Count % 26), 2000)); Thread.Sleep(1); }
if (Environment.GetEnvironmentVariable("CHECK_UPLOAD") != null)
{
    for (var i = 0; i < 100 && got == 0; i++) { keep.Add(new string((char)97, 2000)); Thread.Sleep(100); }
    Console.WriteLine(got > 0 ? "upload ok" : "no upload");
}
if (Environment.GetEnvironmentVariable("CHECK_MEMORY") is { } want)
{
    Thread.Sleep(3000); // EventPipe hands events over with a delay
    var bytes = (long)AppDomain.CurrentDomain.GetAssemblies().First(a => System.Runtime.Loader.AssemblyLoadContext.GetLoadContext(a)?.Name == "prioby" && a.GetName().Name == "Prioby").GetType("Prioby.Sdk")!.GetMethod("RecordedBytes")!.Invoke(null, new object[] { "Program.<Main>$" })!;
    Console.WriteLine(want == "on" ? (bytes >= 1_000_000 ? "memory ok" : $"memory: {bytes} bytes") : (bytes == 0 ? "memory off ok" : $"memory off: {bytes} bytes"));
}
Console.WriteLine("app ok");
EOF
  dotnet build /tmp/app -o /tmp/app/out --nologo -v q >/dev/null &&
  export PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://127.0.0.1:1 PRIOBY_FLUSH=0.5 &&
  # PRIOBY_SERVER as host:port/ and PRIOBY_FLUSH with a unit; the upload is tried (refused), so JSON works on this runtime
  PRIOBY_SERVER=127.0.0.1:1/ PRIOBY_FLUSH=0.5s PRIOBY_MEMORY=1 DOTNET_STARTUP_HOOKS=/w/build/Prioby.dll dotnet /tmp/app/out/app.dll 2>/tmp/err1 | grep -q "app ok" &&
  grep -q "^prioby: sdk 1.2.0 on, sending to http://127.0.0.1:1; hooks: none (the collector names .NET waits); memory: on" /tmp/err1 &&
  grep -q "^prioby: writeraw: Connection refused" /tmp/err1 && ! grep -q PRIOBY_FLUSH /tmp/err1 &&
  # an unreadable PRIOBY_FLUSH: 10 s, still on; memory off by default
  PRIOBY_FLUSH=x DOTNET_STARTUP_HOOKS=/w/build/Prioby.dll dotnet /tmp/app/out/app.dll 2>/tmp/err1 | grep -q "app ok" &&
  grep -q "^prioby: PRIOBY_FLUSH=x is not seconds between 0 and 86400: using 10" /tmp/err1 && grep -q "; memory: off$" /tmp/err1 &&
  # an upload that arrives (token, memory series)
  PRIOBY_SERVER=127.0.0.1:18080 PRIOBY_TOKEN=t0k PRIOBY_MEMORY=1 CHECK_UPLOAD=http://127.0.0.1:18080/ DOTNET_STARTUP_HOOKS=/w/build/Prioby.dll dotnet /tmp/app/out/app.dll >/tmp/out1 2>/tmp/err1 &&
  grep -q "upload ok" /tmp/out1 &&
  # memory under the top-level code with PRIOBY_MEMORY=1 (PRIOBY_FLUSH=60: only the upload at exit is tried, and fails); none by default
  PRIOBY_FLUSH=60 PRIOBY_MEMORY=1 CHECK_MEMORY=on DOTNET_STARTUP_HOOKS=/w/build/Prioby.dll dotnet /tmp/app/out/app.dll >/tmp/out1 2>/tmp/err1 &&
  grep -q "memory ok" /tmp/out1 && grep -q "^prioby: writeraw: " /tmp/err1 &&
  PRIOBY_FLUSH=60 CHECK_MEMORY=off DOTNET_STARTUP_HOOKS=/w/build/Prioby.dll dotnet /tmp/app/out/app.dll >/tmp/out1 2>/tmp/err1 &&
  grep -q "memory off ok" /tmp/out1 && grep -q "; memory: off$" /tmp/err1 &&
  mkdir /tmp/alone && cp build/Prioby.dll /tmp/alone/ &&
  PRIOBY_MEMORY=1 DOTNET_STARTUP_HOOKS=/tmp/alone/Prioby.dll dotnet /tmp/app/out/app.dll 2>/tmp/err2 | grep -q "app ok" &&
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
var rec = (Dictionary<string, (long Calls, long Ns)>)AppDomain.CurrentDomain.GetAssemblies().First(a => System.Runtime.Loader.AssemblyLoadContext.GetLoadContext(a)?.Name == "prioby" && a.GetName().Name == "Prioby").GetType("Prioby.Sdk+Count")!.GetMethod("Recorded")!.Invoke(null, null)!;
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
  echo "forced failures ok (.NET $V)" || { cat /tmp/out1 /tmp/err1 /tmp/err2 2>/dev/null; exit 1; }'
done
