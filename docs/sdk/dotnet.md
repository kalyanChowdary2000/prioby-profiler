# Prioby SDK: .NET

Reports allocated memory by stack (`prioby_memory`, `alloc_space`), from a live EventPipe session on the app's own process, and, if you ask, counts calls of your own methods exactly (`prioby_calls`). .NET 8 or newer (tested on 8, 9 and 10). The collector already names .NET async and blocking database and HTTP waits, so this SDK does not hook them. Settings, memory and cost for all languages: [README](README.md).

## Build

```sh
sh sdk/dotnet/build.sh   # builds sdk/dotnet/build/ in a .NET SDK container and runs the self-checks
```

The build folder (about 15 MB) holds `Prioby.dll`, its three MIT dependencies (`Microsoft.Diagnostics.NETCore.Client` and `Microsoft.Diagnostics.Tracing.TraceEvent` from Microsoft, and the .NET libraries they use; `Lib.Harmony` (`0Harmony.dll`) for `PRIOBY_COUNT`), `LICENSE` and `THIRD-PARTY-NOTICES.txt`. Ship the whole folder: the SDK and its dependencies are loaded from the folder of `Prioby.dll` into their own load context, so they never clash with the app's versions (on .NET 8 and 9 the app's own `System.Text.Json` is older than the SDK's); the app's own dependencies are not changed.

From a registry, once the release workflow has published it: `dotnet add package Prioby --version 1.2.1` puts `Prioby.dll` and its dependencies into the app's build output; set `DOTNET_STARTUP_HOOKS` to the full path of `Prioby.dll` there (not yet tested from nuget.org).

## Turn it on

.NET loads the SDK through a startup hook: set `DOTNET_STARTUP_HOOKS` to the full path of `Prioby.dll`. This works the same for `dotnet app.dll`, the app's own executable and ASP.NET Core apps. Always also set `PRIOBY_SDK_ENABLED=1` and `PRIOBY_SERVER` (it must be reachable from the app: [README](README.md#reaching-the-parca-server)).

```sh
DOTNET_STARTUP_HOOKS=/opt/prioby/Prioby.dll PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 dotnet app.dll
```

The file must be in the image: with `DOTNET_STARTUP_HOOKS` pointing at a missing file the runtime itself stops the app (`Startup hook assembly … failed to load`), before the SDK runs. So set it in the Dockerfile next to the `COPY` of the SDK, as below, not in deployment settings shared with images that lack it. `PRIOBY_SDK_ENABLED` switches the SDK off only when the file is there.

Dockerfile (ASP.NET Core):

```dockerfile
COPY sdk/dotnet/build/ /opt/prioby/
ENV DOTNET_STARTUP_HOOKS=/opt/prioby/Prioby.dll \
    PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 PRIOBY_SERVICE=shop
ENTRYPOINT ["dotnet", "Shop.dll"]
```

Look for this line in the app's log:

```
prioby: sdk 1.2.1 on, sending to http://parca:7070; hooks: none (the collector names .NET waits); memory: off
```

With neither `PRIOBY_MEMORY=1` nor `PRIOBY_COUNT` set, the SDK has nothing to send: the collector already names .NET waits.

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

Off unless `PRIOBY_MEMORY=1`, like Python and Ruby; the startup line ends with `memory: on` or `memory: off`.

GC `AllocationTick` events (one per ~100 KB allocated, with the allocating stack), named by TraceEvent's live `TraceLog` with a rundown at start. This is the allocation rate (bytes allocated), not live bytes. No line numbers.

Cost, which is why it is off by default: the EventPipe session behind it adds about 50 MiB, and each allocation event's stack is resolved in the process. In an allocation-heavy test app (about 400,000 allocations a second from 400 stacks, 120 s, one CPU) process CPU was 18.5 s with the SDK off, 24.2 s with memory on (+31%) and 18.6 s with memory off; memory was 54, 100 and 58 MB. Lowering the cost (fewer event keywords) would still leave a session per process, so memory is opt-in instead.

## HTTPS with a private CA

With `PRIOBY_SERVER=https://…` the SDK checks the server's certificate against the system's CA certificates (on Linux, OpenSSL's: `/etc/ssl/certs`). If a private CA signed it (the secure Parca setup's own CA, for example), add it to the image's store, or point `SSL_CERT_FILE` at a PEM bundle that holds it:

```dockerfile
COPY ca.pem /opt/prioby/ca.pem
RUN cat /etc/ssl/certs/ca-certificates.crt /opt/prioby/ca.pem > /opt/prioby/ca-bundle.pem
ENV SSL_CERT_FILE=/opt/prioby/ca-bundle.pem
```

`SSL_CERT_FILE` replaces the system list for the whole process, so the bundle above keeps the public CAs for the app's own HTTPS calls. An untrusted certificate shows as `prioby: writeraw: The SSL connection could not be established, see inner exception. The remote certificate is invalid because of errors in the certificate chain: UntrustedRoot`.

## Self-check

`sh sdk/dotnet/build.sh` builds once, runs the encoder check, then on .NET 8, 9 and 10 runs a small console app with the SDK on: against an unreachable server given as `host:port/` (the upload must be tried, so JSON works on that runtime); with `PRIOBY_FLUSH=x` (a warning, then 10 s; memory off by default); against a local stand-in for Parca, which must receive the memory series with the token; with allocations in its top-level code, which must be recorded under it with `PRIOBY_MEMORY=1` (and the upload at exit tried), and none by default; and with `Prioby.dll` alone (dependencies missing). All must run to the end. A second app runs with `PRIOBY_COUNT` (local functions, one that throws, a method, an `async` method) and must print the exact counts and times the SDK recorded.
