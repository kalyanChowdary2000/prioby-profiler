# Prioby SDK: .NET

Reports allocated memory by stack (`prioby_memory`, `alloc_space`), from a live EventPipe session on the app's own process. .NET 8 or newer. The collector already names .NET async and blocking DB and HTTP waits, so this SDK does not hook them.

```sh
sh sdk/dotnet/build.sh   # builds sdk/dotnet/build/ in a .NET SDK container and runs the self-check
DOTNET_STARTUP_HOOKS=/path/to/build/Prioby.dll PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 dotnet app.dll
```

- Memory: GC `AllocationTick` events (one per ~100 KB allocated, with the allocating stack), named by TraceEvent's live `TraceLog` with a rundown at start. No line numbers.
- Dependencies (MIT, Microsoft): `Microsoft.Diagnostics.NETCore.Client`, `Microsoft.Diagnostics.Tracing.TraceEvent`. They are loaded from the folder of `Prioby.dll`; the app's own dependencies are not changed. The build folder is about 15 MB.
- Needs the runtime's diagnostics IPC (do not set `DOTNET_EnableDiagnostics=0`).
- Cost in the lab: no measurable change in requests; +55 MiB memory.
