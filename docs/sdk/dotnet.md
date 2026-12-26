# Prioby SDK: .NET

The collector already names what a .NET app waits for (database, HTTP, disk, blocking and `async`): that needs no SDK. The SDK adds two things the collector cannot see. Each has a variable of its own:

| You want to know | Set |
|---|---|
| exactly how often a method of yours is called, and how long it takes | `PRIOBY_COUNT=Priced,Repo.Save` ([below](#count-calls-of-your-methods)) |
| which methods allocate how many bytes | `PRIOBY_MEMORY=1` ([below](#memory)) |

Linux, x64 and arm64, .NET 8, 9 and 10. On .NET 11 memory works and `PRIOBY_COUNT` does not yet (the SDK says so and the app runs on). Settings for all languages: [README](README.md).

## Turn it on

**1. Build the SDK's folder** on a machine with Docker, in this repository:

```sh
sh sdk/dotnet/build.sh
mkdir -p /path/to/your/app/prioby && cp -R sdk/dotnet/build/. /path/to/your/app/prioby
```

The copy belongs next to your Dockerfile.

The script says when the folder is ready, after about two minutes. The rest of its time are checks on .NET 8, 9, 10 and 11. `FAILED on .NET 9…: exit code 132` with `Illegal instruction` was seen on one ARM machine, a Linux VM on a Mac: .NET 9 crashes there without the SDK too, and .NET 8, 10 and 11 pass.

**2. Add it to the last stage of your Dockerfile:**

```dockerfile
COPY prioby/ /opt/prioby/
ENV DOTNET_STARTUP_HOOKS=/opt/prioby/Prioby.dll \
    PRIOBY_SDK_ENABLED=1 \
    PRIOBY_SERVER=http://parca:7070 \
    PRIOBY_SERVICE=shop \
    PRIOBY_COUNT=Priced,Repo.Save \
    PRIOBY_MEMORY=1
```

`PRIOBY_SERVER` is your Parca server as the app reaches it ([which address](README.md#reaching-the-parca-server)), `PRIOBY_SERVICE` your name for the app. The start command stays as it is: `dotnet Shop.dll` and the app's own executable both load the SDK. Without a container, set the same variables where you start the app.

**3. Start the app and look for this line** in its log:

```
prioby: sdk 1.3.0 on, sending to http://parca:7070; hooks: count Priced Repo.Save (the collector names .NET waits); memory: on
```

The data is on the Prioby page about 15 seconds later, on the app's own page. `#/sdk` at the end of the page's address lists all apps with an SDK.

Keep `DOTNET_STARTUP_HOOKS` in the Dockerfile, beside the `COPY`. .NET itself ends every app whose `DOTNET_STARTUP_HOOKS` names a file that is not there (`Startup hook assembly '/opt/prioby/Prioby.dll' failed to load`), so it must not be in deployment settings that other images share. It must be a full path. To switch the SDK off, remove `PRIOBY_SDK_ENABLED`: the hook then does nothing. If another tool uses the variable too, write both: `DOTNET_STARTUP_HOOKS=/other/Tool.dll:/opt/prioby/Prioby.dll`.

From NuGet, once it is published there: `dotnet add package Prioby --version 1.3.0` puts the same folder into the app's build output as `prioby/`, so the variable is `DOTNET_STARTUP_HOOKS=/app/prioby/Prioby.dll` for an app in `/app`. The package adds no dependency to the app.

### If the log says something else

| In the log | Meaning, and what to do |
|---|---|
| no line with `prioby:` | `PRIOBY_SDK_ENABLED` or `DOTNET_STARTUP_HOOKS` is not set for the app's process, or the app is [published trimmed or as Native AOT](#how-the-app-is-published), where .NET runs no startup hook |
| `off: PRIOBY_SDK_ENABLED is true, want 1` | set it to `1` |
| `; nothing to send: set PRIOBY_MEMORY=1 … or PRIOBY_COUNT=…` | the SDK is on but was not asked for anything |
| `not started: /opt/prioby/net8.0 is missing: copy the SDK's whole folder` | `Prioby.dll` was copied alone |
| `not started: this is .NET 6.0.36, the SDK needs .NET 8 or newer` | the app runs on unchanged |
| `count: no method named Pricd so far` | no loaded assembly has it: check the spelling and the case. Gone once an assembly that has it loads; then the line comes again without it |
| `count: not counted: Shop.Repo.Find (generic)` | the reasons are [below](#what-is-not-counted) |
| `count: nothing counted in Shop, compiled ahead of time (PublishReadyToRun): set DOTNET_ReadyToRunExcludeList=Shop` | set that variable. .NET then compiles this assembly at start, like every app without ReadyToRun. Counting without it would miss calls |
| `count not started: …` | counting cannot work in this app (.NET 11, a self-contained single-file app, an app that uses Harmony itself); memory still does |
| `memory not started: no diagnostics channel: …` | .NET needs a folder it can write to for its diagnostics socket, `/tmp` or `TMPDIR` (`docker run --tmpfs /tmp`, an `emptyDir` on `/tmp`), and `DOTNET_EnableDiagnostics` not `0`; counting works without both |
| `not started: this x64 app runs in an emulator on an ARM machine …` | an x64 image on a Mac with Apple silicon: build an arm64 image, or set `DOTNET_EnableWriteXorExecute=0` |
| `writeraw: …` | an upload failed and its data is lost: no answer, connection refused, a redirect to another address, or an answer that is not Parca's (a login page, another port). The line says which |

The app runs on in every one of these cases.

## Count calls of your methods

`PRIOBY_COUNT` takes method names, separated by commas. For each the SDK sends `prioby_calls`: `calls`, and `call_time`, the nanoseconds from the call until it returns or throws, and for a method that returns a `Task` or a `ValueTask` until that has ended. Both are exact.

| Name | Counts |
|---|---|
| `Save` | every method called `Save`, also a local function in `Program.cs` |
| `Repo.Save`, `Shop.Repo.Save` | the one of that class |
| `Shop.Repo/<LoadAsync>d__3.MoveNext`, `Program/<>c.<<Main>$>b__0_1` | a name copied from the Prioby page: the body of an `async` method, a lambda such as a minimal API's handler |

- Case matters. A property's getter is `get_Total`.
- Searched: the app's own assemblies and its packages, each when it loads. Not .NET itself and nothing whose name starts with `System.` or `Microsoft.`.
- Each count comes with the call path: the method, then its callers. Up to about 100 counted calls a second in the whole process, each call has its own path, so the split between callers is exact. Above that the SDK takes about 100 paths a second and shares the exact totals out over them: **the split between callers is then an estimate**. In our test of millions of calls a second, a caller with 75% of them showed 70% to 82%. A caller whose few `async` calls are slow, among thousands of fast ones from elsewhere, can be missing or far too small.
- An `async void` method and an iterator (`yield return`) are timed only until they give control back.
- While 100,000 calls of one method wait for their `Task`, further ones that would wait are not counted; the log says so. That is for a method that gives every caller the same `Task`, which never ends.

### What is not counted

The SDK names each such method in the log, once, with the reason: a counted copy of it would not work, or the app would behave differently.

- generic methods and methods of generic types
- `[MethodImpl(MethodImplOptions.Synchronized)]`, methods with a `catch … when`, methods that call `MethodBase.GetCurrentMethod()`, F# functions that end in a tail call
- methods in a plugin that can be unloaded (a collectible `AssemblyLoadContext`), `extern` methods

### What a counted method costs and changes

How: [Harmony](https://github.com/pardeike/Harmony) (MIT) gives the method a copy with a timer around it.

- About 0.1 µs of CPU per counted call. A stack is taken for at most 100 calls a second in the whole process.
- In an exception's stack trace a counted method keeps its name, without file and line; on .NET 8 the frames of its callers lose theirs too.
- A counted method that calls itself needs about 430 bytes more of the stack per level.

## Memory

`PRIOBY_MEMORY=1` sends `prioby_memory` with `alloc_space`: the bytes each method allocated, with its callers. This is what the garbage collector has to work on, not what is still in memory. .NET reports one allocation in about every 100 KB, with its stack, and the SDK sends those, so the numbers are right for methods that allocate a few megabytes or more between uploads. No file and line.

Cost, which is why it is off by default: about 50 MiB of memory, and CPU for each reported allocation. In a test app that does almost nothing but allocate (400,000 allocations a second, one CPU), v1.2.1 used about 31% more CPU with it on; an app that allocates little shows no difference.

On .NET 8 to 10 the runtime also keeps about 0.7 KB of every thread that allocated and ended while memory is on, and never gives it back. An app on the thread pool ends few; one that starts threads all the time grows by it. After 100,000 of them, 70 MB, the SDK stops measuring memory and says so (`memory stopped: …`); a restart of the app begins again.

## How the app is published

| `dotnet publish` | `PRIOBY_COUNT` | `PRIOBY_MEMORY=1` |
|---|---|---|
| as usual, for an installed .NET; also as a single file | yes | yes |
| `--self-contained` | yes | yes |
| `--self-contained` with `PublishSingleFile` | no, and the log says so | yes |
| with `PublishReadyToRun` | after `DOTNET_ReadyToRunExcludeList=<your assembly>`, which the log names | yes |
| with `PublishTrimmed` or `PublishAot` | no: .NET runs no startup hook, so there is no line in the log either | no |

Tested on .NET 8 and 10 with a test app, in glibc and Alpine images, in chiseled ones, with a read-only disk and no `/tmp` (counting), and as a user without rights.

## HTTPS with a private CA

With `PRIOBY_SERVER=https://…` the SDK checks the server's certificate against the system's CA certificates (on Linux, OpenSSL's: `/etc/ssl/certs`). If a private CA signed it (the secure Parca setup's own CA, for example), add it to the image's store, or point `SSL_CERT_FILE` at a PEM bundle that holds it:

```dockerfile
COPY ca.pem /opt/prioby/ca.pem
RUN cat /etc/ssl/certs/ca-certificates.crt /opt/prioby/ca.pem > /opt/prioby/ca-bundle.pem
ENV SSL_CERT_FILE=/opt/prioby/ca-bundle.pem
```

`SSL_CERT_FILE` replaces the system list for the whole process, so the bundle above keeps the public CAs for the app's own HTTPS calls. An untrusted certificate shows as `prioby: writeraw: The SSL connection could not be established, see inner exception. The remote certificate is invalid because of errors in the certificate chain: UntrustedRoot`.

## At exit

At a normal exit (end of `Main`, `Environment.Exit`, SIGTERM as from `docker stop`) the SDK sends what it has since the last upload, so a short job's data arrives too. A server that does not answer holds the exit up for 2 seconds at most.

## What is in the folder

`Prioby.dll` (the hook), and in `net8.0/` the SDK and its MIT libraries: `Microsoft.Diagnostics.NETCore.Client`, `Microsoft.Diagnostics.Tracing.TraceEvent` and `Lib.Harmony`, listed in `THIRD-PARTY-NOTICES.txt`. They load apart from the app's own libraries, so versions never clash.

`sh sdk/dotnet/build.sh` also runs the checks in `sdk/dotnet/check/` on .NET 8, 9, 10 and 11: counts, times and shares against known ones; that counted methods return and do the same as without the SDK; memory amounts; what an upload does with each kind of server answer; and every wrong set-up in the table above that a container can have.
