#!/bin/sh
# Builds build/ (Prioby.dll plus its two MIT dependencies) in a .NET SDK container, then runs the self-checks: sh sdk/dotnet/build.sh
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
  echo "forced failures ok" || { cat /tmp/err1 /tmp/err2 2>/dev/null; exit 1; }'
