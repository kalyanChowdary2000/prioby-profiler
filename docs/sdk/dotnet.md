# Prioby SDK: .NET

Reports allocated memory by stack (`prioby_memory`, `alloc_space`), from a live EventPipe session on the app's own process, and, if you ask, counts calls of your own methods exactly (`prioby_calls`). .NET 8 or newer. The collector already names .NET async and blocking database and HTTP waits, so this SDK does not hook them. Settings, memory and cost for all languages: [README](README.md).

## Build

```sh
sh sdk/dotnet/build.sh   # builds sdk/dotnet/build/ in a .NET SDK container and runs the self-checks
```

The build folder (about 15 MB) holds `Prioby.dll`, its three MIT dependencies (`Microsoft.Diagnostics.NETCore.Client` and `Microsoft.Diagnostics.Tracing.TraceEvent` from Microsoft, and the .NET libraries they use; `Lib.Harmony` (`0Harmony.dll`) for `PRIOBY_COUNT`), `LICENSE` and `THIRD-PARTY-NOTICES.txt`. Ship the whole folder: the dependencies are loaded from the folder of `Prioby.dll`; the app's own dependencies are not changed.

From a registry, once the release workflow has published it: `dotnet add package Prioby --version 0.1.0` puts `Prioby.dll` and its dependencies into the app's build output; set `DOTNET_STARTUP_HOOKS` to the full path of `Prioby.dll` there (not yet tested from nuget.org).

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
- At a normal exit (end of `Main`, `Environment.Exit`, SIGTERM), the SDK uploads what was recorded since the last upload, with a 2 s limit.

## Count calls of your methods

```sh
PRIOBY_COUNT=Priced,Repo.Save DOTNET_STARTUP_HOOKS=/opt/prioby/Prioby.dll PRIOBY_SDK_ENABLED=1 dotnet app.dll
```

Sends `prioby_calls` with `calls` (exact count) and `call_time` (nanoseconds from the call until it returns or throws; for a method that returns a `Task`, until the `Task` ends), per stack: the method is the leaf, its callers above it. The startup line shows `hooks: count Priced Repo.Save (the collector names .NET waits)`.

- A name is a method name (`Save`: every method of that name; a local function by its own name, `Priced` in top-level code), a type and method (`Repo.Save`) or a full name (`Shop.Repo.Save`). Case matters.
- Only the app's own assemblies are searched, each as it loads; the framework (`System.*`, `Microsoft.*`, ASP.NET Core) is not. Single-file apps are not searched (their assemblies have no file).
- How: Harmony (MIT) rewrites each listed method with a prefix and a finalizer (which runs on return and on throw). Rewritten methods are not inlined into their callers.
- Not counted: generic methods and methods of generic types.
- Tested in the lab with .NET 10: 500 + 500 + 5 calls gave exactly those counts in Parca, and 5 `async` calls awaiting `Task.Delay(50)` gave 267 ms.

## Memory

GC `AllocationTick` events (one per ~100 KB allocated, with the allocating stack), named by TraceEvent's live `TraceLog` with a rundown at start. This is the allocation rate (bytes allocated), not live bytes. No line numbers.

`PRIOBY_MEMORY=0` does not start the EventPipe session behind memory, which needs the two Microsoft libraries and is the likely source of most of the cost measured in the lab (+55 MiB, more idle CPU: [README](README.md#cost-measured-in-the-lab)); the startup line then ends with `memory: off (PRIOBY_MEMORY=0)`, and only `PRIOBY_COUNT`, if set, sends data. The cost with memory off is not measured.

## Self-check

`sh sdk/dotnet/build.sh` runs the encoder check, then runs a small console app with the SDK on: against an unreachable server; with allocations in its top-level code, which must be recorded under it (and the upload at exit tried), and none with `PRIOBY_MEMORY=0`; and with `Prioby.dll` alone (dependencies missing). All must run to the end. A second app runs with `PRIOBY_COUNT` (local functions, one that throws, a method, an `async` method) and must print the exact counts and times the SDK recorded.
