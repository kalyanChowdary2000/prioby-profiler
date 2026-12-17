# Prioby SDK: .NET

Reports allocated memory by stack (`prioby_memory`, `alloc_space`), from a live EventPipe session on the app's own process. .NET 8 or newer. The collector already names .NET async and blocking database and HTTP waits, so this SDK does not hook them. Settings, memory and cost for all languages: [README](README.md).

## Build

```sh
sh sdk/dotnet/build.sh   # builds sdk/dotnet/build/ in a .NET SDK container and runs the self-checks
```

The build folder (about 15 MB) holds `Prioby.dll`, its two MIT dependencies from Microsoft (`Microsoft.Diagnostics.NETCore.Client`, `Microsoft.Diagnostics.Tracing.TraceEvent`, and the .NET libraries they use), `LICENSE` and `THIRD-PARTY-NOTICES.txt`. Ship the whole folder: the dependencies are loaded from the folder of `Prioby.dll`; the app's own dependencies are not changed.

## Turn it on

.NET loads the SDK through a startup hook: set `DOTNET_STARTUP_HOOKS` to the full path of `Prioby.dll`. This works the same for `dotnet app.dll`, the app's own executable and ASP.NET Core apps. Always also set `PRIOBY_SDK_ENABLED=1` and `PRIOBY_SERVER` (it must be reachable from the app: [README](README.md#reaching-the-parca-server)).

```sh
DOTNET_STARTUP_HOOKS=/opt/prioby/Prioby.dll PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 dotnet app.dll
```

Dockerfile (ASP.NET Core):

```dockerfile
COPY sdk/dotnet/build/ /opt/prioby/
ENV DOTNET_STARTUP_HOOKS=/opt/prioby/Prioby.dll \
    PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 PRIOBY_SERVICE=shop
ENTRYPOINT ["dotnet", "Shop.dll"]
```

Look for this line in the app's log:

```
prioby: sdk 0.1.0 on, sending to http://parca:7070; hooks: none (the collector names .NET waits); memory: on
```

- Needs the runtime's diagnostics channel: do not set `DOTNET_EnableDiagnostics=0`.
- Apps published trimmed or as Native AOT do not run startup hooks.
- If the SDK cannot start (for example `Prioby.dll` copied without its dependencies), it prints `prioby: not started: …` and the app runs on.

## Memory

GC `AllocationTick` events (one per ~100 KB allocated, with the allocating stack), named by TraceEvent's live `TraceLog` with a rundown at start. This is the allocation rate (bytes allocated), not live bytes. No line numbers.

## Self-check

`sh sdk/dotnet/build.sh` runs the encoder check, then runs a small console app with the SDK on: against an unreachable server, and with `Prioby.dll` alone (dependencies missing). Both must run to the end.
