#!/bin/sh
# Builds build/ (Prioby.dll, and in net8.0/ the SDK with its MIT dependencies) in a .NET SDK container, then checks it on
# .NET 8, 9, 10 and 11 (check/run.sh): sh sdk/dotnet/build.sh
set -e
cd "$(dirname "$0")"
vol=prioby-dotnet-check-$$ # the check app
docker volume create "$vol" >/dev/null
trap 'docker volume rm "$vol" >/dev/null' EXIT
docker run --rm --name "dotnet-build-$$" --cpus=1 --memory=1g -v "$PWD:/w" -v "$vol:/check" -w /w mcr.microsoft.com/dotnet/sdk:10.0 sh -ec '
  rm -rf build
  o="-c Release --artifacts-path /tmp/obj --nologo -v q"
  dotnet publish Prioby.csproj -f netcoreapp3.1 -o build $o
  dotnet publish Prioby.csproj -f net8.0 -o build/net8.0 $o
  rm -r build/net8.0/runtimes # for the browser
  dotnet publish check/check.csproj -o /check/app $o
  own="--use-current-runtime --self-contained"
  dotnet publish check/check.csproj -o /check/ahead $own -p:PublishReadyToRun=true $o
  dotnet publish check/check.csproj -o /check/single $own -p:PublishSingleFile=true $o
  # the NuGet package in a new app, which gets the folder and no dependency
  dotnet pack Prioby.csproj -o /tmp/pkg $o
  dotnet new console -o /tmp/shop >/dev/null
  dotnet add /tmp/shop package Prioby --source /tmp/pkg >/dev/null
  dotnet publish /tmp/shop -o /tmp/shop/out --nologo -v q
  PRIOBY_SDK_ENABLED=1 DOTNET_STARTUP_HOOKS=/tmp/shop/out/prioby/Prioby.dll dotnet /tmp/shop/out/shop.dll 2>&1 | grep "^prioby: sdk "
  ! grep -i "harmony\|traceevent" /tmp/shop/out/shop.deps.json'
echo "$PWD/build is ready. Now its checks on .NET 8, 9, 10 and 11, a few minutes"
V=$(sed -n 's/.*<Version>\([^<]*\).*/\1/p' Prioby.csproj)
failed=
for v in 8.0 9.0 10.0 11.0; do
  docker run --rm --name "dotnet-check-$$" --cpus=1 --memory=768m --read-only -e V="$V" -v "$PWD:/w:ro" -v "$PWD/../testdata:/testdata:ro" -v "$vol:/check" \
    "mcr.microsoft.com/dotnet/runtime:$v" sh /w/check/run.sh || failed="$failed $v"
done
[ -z "$failed" ] || { echo "The checks failed on .NET$failed on this machine, not on the others"; exit 1; }
