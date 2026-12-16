#!/bin/sh
# Builds build/ (Prioby.dll plus its two MIT dependencies) in a .NET SDK container, then runs the self-check: sh sdk/dotnet/build.sh
set -e
cd "$(dirname "$0")"
docker run --rm -v "$PWD:/w" -w /w mcr.microsoft.com/dotnet/sdk:10.0 sh -c '
  rm -rf build obj bin && dotnet publish Prioby.csproj -c Release -o build --nologo -v q &&
  rm -rf obj bin &&
  printf "#r \"/w/build/Prioby.dll\"\nPrioby.Sdk.SelfCheck()\n" > /tmp/check.fsx && dotnet fsi --quiet --exec /tmp/check.fsx'
