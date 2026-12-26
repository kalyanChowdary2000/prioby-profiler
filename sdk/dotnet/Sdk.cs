// The SDK, loaded by StartupHook.cs.
// prioby_memory: GC AllocationTick events (one per ~100 KB allocated, with the allocating stack) from a live
// EventPipe session on this process, read with TraceEvent's TraceLog. Value: alloc_space (bytes).
// Only with PRIOBY_MEMORY=1, like Python and Ruby: the session costs ~50 MiB, and ~30% more CPU in an allocation-heavy app.
// prioby_calls (PRIOBY_COUNT=fn1,fn2): calls and time of the app's methods with these names, wrapped by Harmony.
// At exit, one last upload (2 s limit).
// shortcut: async waits are not hooked: the collector already names .NET async DB/HTTP waits (NOTES P1/P7).
using System.Diagnostics;
using System.Diagnostics.Metrics;
using System.Diagnostics.Tracing;
using System.IO.Compression;
using System.Net;
using System.Net.Http.Headers;
using System.Reflection;
using System.Reflection.Emit;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Runtime.Loader;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using HarmonyLib;
using Microsoft.Diagnostics.NETCore.Client;
using Microsoft.Diagnostics.Tracing.Etlx;
using Microsoft.Diagnostics.Tracing.Parsers;
using Microsoft.Win32.SafeHandles;

namespace Prioby;

public static class Sdk
{
    public const string Version = "1.4.1"; // also in Prioby.csproj
    const int StacksMax = 2000; // different stacks per upload, of calls and of memory: the total of the others is sent without them
    const int ThreadsMax = 100_000; // that ended while memory is on: 70 MB, on .NET 8 to 10
    static readonly object Lock = new();
    static readonly string[] NoStack = ["[not unwound]"]; // the collector's name for it
    static Dictionary<string[], long> alloc = new();
    static Action? drain;
    static DateTime since = DateTime.UtcNow;
    static DateTime warned;
    static string server = "", labels = "";
    static AuthenticationHeaderValue? login;

    public static void Start()
    {
        // an x64 image on a Mac: QEMU goes on with the old code where .NET rewrites it through a second mapping, and the app crashes
        if (RuntimeInformation.ProcessArchitecture == Architecture.X64 && Env("DOTNET_EnableWriteXorExecute", "") != "0" && Read("/proc/cpuinfo").Contains("CPU implementer"))
            throw new PlatformNotSupportedException("this x64 app runs in an emulator on an ARM machine, where the SDK can crash it: set DOTNET_EnableWriteXorExecute=0, or use an arm64 image");
        var given = Env("PRIOBY_SERVER", "http://parca:7070").Trim();
        server = given.TrimEnd('/'); // "parca:7070/" as the collector takes it
        if (!server.Contains("://")) server = "http://" + server;
        if (Regex.Match(server, "^(https?://)([^/]*)@", RegexOptions.IgnoreCase) is { Success: true } m) // user:password@ goes in a header, not in the log
        {
            server = m.Groups[1].Value + server[m.Length..];
            var who = m.Groups[2].Value;
            login = new("Basic", Convert.ToBase64String(Encoding.UTF8.GetBytes(Uri.UnescapeDataString(who.Contains(':') ? who : who + ":"))));
        }
        if (Env("PRIOBY_TOKEN", "").Trim() is { Length: > 0 } token) login = new("Bearer", token); // from a file, it ends with a newline
        if (!Uri.TryCreate(server, UriKind.Absolute, out var url) || url.Scheme is not ("http" or "https")) throw new ArgumentException($"PRIOBY_SERVER={Hide(given)} is not an address like http://parca:7070{(given.Contains('@') ? " (in a password, / is %2F and @ is %40)" : "")}");
        // "10" or "10s"; waiting for a negative or a huge time throws
        if (!double.TryParse(Env("PRIOBY_FLUSH", "10").Trim().TrimEnd('s'), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var secs) || !(secs > 0 && secs <= 86400))
        {
            Say($"PRIOBY_FLUSH={Env("PRIOBY_FLUSH", "")} is not seconds between 0 and 86400: using 10");
            secs = 10;
        }
        var count = Env("PRIOBY_COUNT", "").Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries).Distinct().Order(StringComparer.Ordinal).ToArray();
        var memory = Env("PRIOBY_MEMORY", "0") == "1";
        if (!memory && Env("PRIOBY_MEMORY", "0") != "0") Say($"PRIOBY_MEMORY={Env("PRIOBY_MEMORY", "")} is not 1 or 0: memory stays off");
        var none = memory || count.Length > 0 ? "" : "; nothing to send: set PRIOBY_MEMORY=1 (memory by method) or PRIOBY_COUNT=Save,Repo.Load (calls of your methods)";
        try { if (memory) Memory(); }
        catch (Exception e) { Say($"memory not started: {(e is DiagnosticsClientException ? "no diagnostics channel: it needs a /tmp (or TMPDIR) the app can write to, and no DOTNET_EnableDiagnostics=0" : Why(e))}"); memory = false; }
        try { if (count.Length > 0) Count.Start(count); }
        catch (Exception e) { Say($"count not started: {Why(e)}"); count = []; }
        Say($"sdk {Version} on, sending to {Hide(server)}; hooks: {(count.Length > 0 ? "count " + string.Join(' ', count) : "none")} (the collector names .NET waits); memory: {(memory ? "on" : "off")}{none}");
        if (!memory && count.Length == 0) return;
        var end = new ManualResetEventSlim();
        var t = new Thread(() =>
        {
            for (var last = false; !last;)
            {
                last = end.Wait(TimeSpan.FromSeconds(secs));
                using var stop = new CancellationTokenSource(last ? 1900 : 10_000);
                try { if (last) drain?.Invoke(); Count.Tell(); Flush(stop.Token); }
                catch (OperationCanceledException) { Warn($"writeraw: no answer from {Hide(server)} in {(last ? 2 : 10)} s"); }
                catch (Exception e) { Warn($"writeraw: {Why(e)}"); } // drop the batch
            }
        }) { IsBackground = true, Name = "prioby-flush" };
        t.Start();
        // the last batch (up to PRIOBY_FLUSH of data) at exit; a short limit so a stuck server barely delays shutdown
        AppDomain.CurrentDomain.ProcessExit += (_, _) => { end.Set(); t.Join(2000); };
    }

    static void Memory()
    {
        // from an address in a stack to its method: the runtime's own look-up, which also knows code compiled ahead of time (most of the framework)
        var method = typeof(StackFrame).GetMethod("GetMethodFromNativeIP", BindingFlags.Static | BindingFlags.NonPublic)?.CreateDelegate<Func<IntPtr, MethodBase?>>()
            ?? throw new PlatformNotSupportedException($".NET {Environment.Version} has no look-up from an address to its method");
        var session = new DiagnosticsClient(Environment.ProcessId).StartEventPipeSession([new EventPipeProvider("Microsoft-Windows-DotNETRuntime", EventLevel.Verbose, (long)ClrTraceEventParser.Keywords.GC)], requestRundown: false);
        var source = TraceLog.CreateFromEventPipeSession(session, TraceLog.EventPipeRundownConfiguration.None());
        var own = AssemblyLoadContext.GetLoadContext(typeof(Sdk).Assembly);
        var known = new Dictionary<CallStackIndex, string[]>(); // a stack has an index for each thread it is seen on
        var same = new HashSet<string[]>(new Frames()); // and one entry here
        var names = new Dictionary<ulong, string?>(); // of the method at an address; "": there is none, null: the SDK's own
        const BindingFlags inside = BindingFlags.Instance | BindingFlags.NonPublic;
        FieldInfo threads = typeof(TraceThreads).GetField("threads", inside)!, ids = typeof(TraceThreads).GetField("threadIDtoThread", inside)!;
        var ended = 0; // threads that allocated and are gone
        string[] Named(TraceCallStack? cs)
        {
            var frames = new List<string>();
            for (; cs != null && frames.Count < 64; cs = cs.Caller)
            {
                var at = cs.CodeAddress.Address;
                if (!names.TryGetValue(at, out var name))
                {
                    var m = method((IntPtr)(at - 1)); // - 1: the call itself, not the instruction after it
                    names[at] = name = m == null ? "" : AssemblyLoadContext.GetLoadContext(m.Module.Assembly) == own ? null : Name(m);
                }
                if (name == null) return []; // the SDK's own work allocates too
                if (name != "") frames.Add(name);
            }
            return frames.Count > 0 ? frames.ToArray() : NoStack;
        }
        source.Clr.GCAllocationTick += d =>
        {
            var frames = NoStack;
            if (d.CallStack() is { } cs && !known.TryGetValue(cs.CallStackIndex, out frames!))
            {
                if (same.Count >= 10 * StacksMax) same.Clear();
                if (!same.Add(frames = Named(cs))) same.TryGetValue(frames, out frames!);
                known[cs.CallStackIndex] = frames;
            }
            if (frames.Length > 0)
                lock (Lock)
                {
                    if (alloc.Count >= 10 * StacksMax && !alloc.ContainsKey(frames)) frames = NoStack;
                    alloc[frames] = alloc.GetValueOrDefault(frames) + d.AllocationAmount64;
                }
            if (known.Count < 10 * StacksMax) return;
            // the runtime itself keeps 0.7 KB of each such thread for ever, whatever becomes of the session; .NET 11 does not
            if (Environment.Version.Major < 11 && (ended += Math.Max(0, source.TraceLog.Threads.Count - Directory.GetDirectories("/proc/self/task").Length)) > ThreadsMax)
                throw new InvalidOperationException($"{ThreadsMax} threads of this app have ended, and .NET {Environment.Version.Major} keeps 0.7 KB of each while memory is on. A restart of the app begins again"); // to the reader
            // TraceLog keeps every stack and every thread: an app with new ones all the time would run out of memory
            known.Clear();
            names.Clear();
            source.TraceLog.TrimLiveSessionState();
            threads.SetValue(source.TraceLog.Threads, null);
            ids.SetValue(source.TraceLog.Threads, null);
        };
        var reader = new Thread(() =>
        {
            try { source.Process(); }
            catch (Exception e) { Say($"memory stopped: {Why(e)}"); }
            finally { session.EventStream.Dispose(); } // left open and unread, the runtime would wait for ever to write its last events: at exit
        }) { IsBackground = true, Name = "prioby-eventpipe" };
        reader.Start();
        drain = () => reader.Join(1000); // the runtime has closed the stream by then: the events of the last seconds, which TraceLog holds back
    }

    sealed class Frames : IEqualityComparer<string[]>
    {
        public bool Equals(string[]? a, string[]? b) => a.AsSpan().SequenceEqual(b);
        public int GetHashCode(string[] a) { var h = new HashCode(); foreach (var f in a) h.Add(f); return h.ToHashCode(); }
    }

    static void Flush(CancellationToken stop)
    {
        Dictionary<string[], long> data;
        DateTime start, now = DateTime.UtcNow;
        lock (Lock) { data = alloc; start = since; alloc = new(); since = now; }
        var counted = Count.Take();
        var series = new List<string>();
        if (counted.Count > 0) series.Add(Series("prioby_calls", Pprof(new[] { ("call_time", "nanoseconds"), ("calls", "count") }, ("calls", "count"), counted, start, now - start)));
        var most = data.OrderByDescending(v => v.Value).ToList();
        if (most.Count > StacksMax) most = [.. most.Take(StacksMax), new(NoStack, most.Skip(StacksMax).Sum(v => v.Value))];
        if (data.Count > 0) series.Add(Series("prioby_memory", Pprof(new[] { ("alloc_space", "bytes") }, ("space", "bytes"), most.Select(v => (v.Key, new[] { v.Value })), start, now - start)));
        if (series.Count == 0) return;
        if (Post(Encoding.UTF8.GetBytes($$"""{"series":[{{string.Join(',', series)}}]}"""), stop) is { } problem) Warn($"writeraw: {problem}");
    }

    // Not the app's: no span and no metric of an upload among those the app collects of its own calls
    static HttpClient? http;
    sealed class OwnMeter : IMeterFactory { public Meter Create(MeterOptions o) => new("prioby"); public void Dispose() { } }

    // null, or what went wrong. A redirect (mostly from http to https) is followed with the same body, which HttpClient does not do.
    // After a 301 or 302 only to the same endpoint of the same host: others are login pages, which take anything and say 200.
    // The login goes to the host of PRIOBY_SERVER only, and never from https to http.
    static string? Post(byte[] body, CancellationToken stop)
    {
        http ??= new(new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false, ActivityHeadersPropagator = null, MeterFactory = new OwnMeter() }) { Timeout = Timeout.InfiniteTimeSpan, MaxResponseContentBufferSize = 1 << 20 };
        const string path = "/api/profiles/writeraw";
        var to = new Uri(server + path);
        var auth = login;
        for (var hop = 0; ; hop++)
        {
            using var q = new HttpRequestMessage(HttpMethod.Post, to) { Content = new ByteArrayContent(body) { Headers = { ContentType = new("application/json") } } };
            q.Headers.Authorization = auth;
            using var r = http.SendAsync(q, stop).GetAwaiter().GetResult();
            var status = (int)r.StatusCode;
            if (status is 301 or 302 or 307 or 308 && r.Headers.Location is { } location)
            {
                Uri next = new(to, location);
                var same = next.Host == to.Host;
                if (hop == 5 || next.Scheme is not ("http" or "https") || (status < 307 && !(same && next.AbsolutePath.EndsWith(path))))
                    return $"{status} {Hide(to.ToString())} moved to {Hide(next.GetLeftPart(UriPartial.Path))}: set PRIOBY_SERVER to the new address";
                if (!same || (to.Scheme == "https" && next.Scheme == "http")) auth = null;
                to = next;
                continue;
            }
            var text = Regex.Replace(r.Content.ReadAsStringAsync(stop).GetAwaiter().GetResult(), @"\s+", " ").Trim();
            if (!r.IsSuccessStatusCode) return $"{status} {(text.Length > 200 ? text[..200] : text)}";
            return text.StartsWith('{') ? null : $"{Hide(server)} is not Parca: it answered {status}, but not in JSON (a login page, another port?): nothing stored";
        }
    }

    // The labels that tie the data to the app's other series (docs/sdk/spec.md, section 5; examples: sdk/testdata/identity.tsv)
    static Dictionary<string, string> Identity(string cgroup, string mounts, string pod, string host, string ns)
    {
        if (Regex.Matches(cgroup, "[0-9a-f]{64}") is { Count: > 0 } ids) return new() { ["container_id"] = ids[^1].Value };
        if (Regex.Match(mounts, @"/pods/[^/\s]+/containers/([^/\s]+)/") is { Success: true } k) // a pod on cgroup v2: nothing in it names its container id
        {
            var l = new Dictionary<string, string> { ["container"] = k.Groups[1].Value, ["pod"] = pod.Length > 0 ? pod : host };
            if (ns.Trim() is { Length: > 0 } n) l["namespace"] = n;
            return l;
        }
        // cgroup v2 with a private namespace hides the id in /proc/self/cgroup; Docker's /etc/hostname mount still names it
        if (Regex.Match(mounts, "containers/([0-9a-f]{64})/") is { Success: true } d) return new() { ["container_id"] = d.Groups[1].Value };
        // outside a container: its systemd service, or the user who started it
        var unit = Regex.Matches(cgroup, @"(?<=/)(?!user@)[^/\s]+\.service(?=[/\s])").LastOrDefault()?.Value ?? Regex.Match(cgroup, @"user-\d+\.slice").Value;
        return unit.Length > 0 ? new() { ["container_id"] = unit } : new();
    }

    static string Labels()
    {
        var l = Identity(Read("/proc/self/cgroup"), Read("/proc/self/mountinfo"), Env("POD_NAME", ""), Env("HOSTNAME", Environment.MachineName), Read("/var/run/secrets/kubernetes.io/serviceaccount/namespace"));
        l["pid"] = Environment.ProcessId.ToString();
        l["sdk_version"] = Version;
        l["comm"] = Read("/proc/self/comm").Trim() is { Length: > 0 } comm ? comm : "dotnet";
        if (Env("PRIOBY_VERSION", "") is { Length: > 0 } v) l["version"] = v;
        if (Env("PRIOBY_SERVICE", "") is { Length: > 0 } s) l["service"] = s;
        return string.Concat(l.OrderBy(x => x.Key, StringComparer.Ordinal).Select(x => $$""",{"name":"{{x.Key}}","value":"{{JsonEncodedText.Encode(x.Value)}}"}"""));
    }

    static string Series(string name, byte[] prof)
    {
        if (labels == "") labels = Labels();
        using var z = new MemoryStream();
        using (var g = new GZipStream(z, CompressionLevel.Fastest)) g.Write(prof);
        return $$"""{"labels":{"labels":[{"name":"__name__","value":"{{name}}"}{{labels}}]},"samples":[{"rawProfile":"{{Convert.ToBase64String(z.ToArray())}}"}]}""";
    }

    // --- minimal pprof (profile.proto) encoder: the fields the collector writes; a frame is a method's name ---
    static void Varint(ulong n, Stream o) { while (n > 127) { o.WriteByte((byte)((n & 127) | 128)); n >>= 7; } o.WriteByte((byte)n); }
    static void U(int no, long n, Stream o) { if (n == 0) return; Varint((ulong)no << 3, o); Varint((ulong)n, o); }
    static void Bytes(int no, byte[] b, Stream o) { Varint(((ulong)no << 3) | 2, o); Varint((ulong)b.Length, o); o.Write(b); }
    static void Packed(int no, IEnumerable<long> ns, Stream o) { var t = new MemoryStream(); foreach (var n in ns) Varint((ulong)n, t); Bytes(no, t.ToArray(), o); }

    public static byte[] Pprof((string, string)[] types, (string, string) period, IEnumerable<(string[] Frames, long[] Values)> cells, DateTime start, TimeSpan dur)
    {
        var strings = new List<string> { "" };
        var sidx = new Dictionary<string, int> { [""] = 0 };
        int S(string x) { if (!sidx.TryGetValue(x, out var i)) { i = sidx[x] = strings.Count; strings.Add(x); } return i; }
        byte[] Vt(string t, string unit) { var o = new MemoryStream(); U(1, S(t), o); U(2, S(unit), o); return o.ToArray(); }
        var funcs = new Dictionary<string, int>();
        var out_ = new MemoryStream();
        foreach (var (t, unit) in types) Bytes(1, Vt(t, unit), out_);
        foreach (var (frames, values) in cells)
        {
            var ids = frames.Select(f => (long)(funcs.TryGetValue(f, out var id) ? id : funcs[f] = funcs.Count + 1)).ToList();
            var smp = new MemoryStream();
            Packed(1, ids, smp);
            Packed(2, values, smp);
            Bytes(2, smp.ToArray(), out_);
        }
        foreach (var (f, id) in funcs) // one location per function (no line numbers from AllocationTick stacks)
        {
            var ln = new MemoryStream(); U(1, id, ln);
            var lo = new MemoryStream(); U(1, id, lo); Bytes(4, ln.ToArray(), lo);
            Bytes(4, lo.ToArray(), out_);
        }
        foreach (var (f, id) in funcs)
        {
            var fo = new MemoryStream(); U(1, id, fo); U(2, S(f), fo); U(3, S(f), fo);
            Bytes(5, fo.ToArray(), out_);
        }
        var pt = Vt(period.Item1, period.Item2);
        foreach (var x in strings.ToList()) Bytes(6, Encoding.UTF8.GetBytes(x), out_);
        U(9, (long)(start - DateTime.UnixEpoch).TotalMilliseconds * 1_000_000, out_);
        U(10, (long)dur.TotalMilliseconds * 1_000_000, out_);
        Bytes(11, pt, out_);
        U(12, 1, out_);
        return out_.ToArray();
    }

    /// <summary>
    /// PRIOBY_COUNT=fn1,fn2: every method of the app's own assemblies (not the shared framework) whose name is listed,
    /// plain (Save, or a local function's name) or with its type (Repo.Save, Shop.Repo.Save), as each assembly loads.
    /// Harmony (MIT) rewrites it with a prefix and a finalizer, which runs on return and on throw; a Task or ValueTask that
    /// is not finished then is timed until it is. Patched methods are not inlined into callers.
    /// </summary>
    public static class Count
    {
        const int Budget = 100; // stacks taken a second, by all counted methods together
        const int OpenMax = 100_000; // calls of a method whose Tasks are waited for: 12 MB
        static HashSet<string> names = new(), last = new(); // as listed; the part after the last dot
        static HashSet<string> unseen = new(); // names no method had so far
        static readonly SortedSet<string> cannot = new(StringComparer.Ordinal); // methods found and not counted, with the reason
        static readonly SortedSet<string> ahead = new(StringComparer.Ordinal); // assemblies published with PublishReadyToRun
        static string told = "";
        static readonly ConditionalWeakTable<Assembly, object> seen = new(); // an assembly loading during Start could come twice. Weak: a plugin can still be unloaded
        static readonly List<Fn> fns = new();
        static Dictionary<(Fn, string), (string[] Frames, double Calls, double Ticks)> stacks = new();
        // where the installed frameworks are (/usr/share/dotnet/shared/), or null: a self-contained app has its own beside it
        static readonly string? shared = Regex.Match(typeof(object).Assembly.Location, @"^.*[/\\]shared[/\\](?=Microsoft\.NETCore\.App[/\\])") is { Success: true } m ? m.Value : null;
        static Harmony harmony = null!;
        static ModuleBuilder slots = null!;
        static int slot;
        static Func<MethodBase, bool> keep = null!; // never inline this method into its callers
        static FieldInfo copyName = null!, copyOf = null!;

        public static void Start(string[] listed)
        {
            if (Environment.Version.Major > 10) throw new NotSupportedException($"PRIOBY_COUNT does not work on .NET {Environment.Version.Major} yet"); // Harmony 2 does not; 3.0 will
            // its JIT is inside the app's file, where Harmony cannot find it
            if (typeof(object).Assembly.Location == "") throw new NotSupportedException("not possible in a self-contained single-file app: publish it without PublishSingleFile or without self-contained");
            // both would hook the runtime's compiler, which ends the app on .NET 8
            if (Regex.Match(AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES") as string ?? "", @"[/\\]((0Harmony|MonoMod\.[\w.]+)\.dll)") is { Success: true } own) throw new NotSupportedException($"the app uses Harmony itself ({own.Groups[1].Value}), and two copies cannot work in one process");
            // a name copied from the page: Shop.Repo/<Load>d__3.MoveNext is the body of the async method Shop.Repo.Load, and in <Shop-IRepo-Load> each - is a dot
            names = listed.Select(n => Regex.Replace(n, @"/<([^/]+)>d(__\d+)?\.MoveNext$", m => "." + m.Groups[1].Value.Replace('-', '.')).Replace('/', '.')).ToHashSet();
            unseen = names.ToHashSet();
            last = names.Select(n => n[(n.LastIndexOf('.') + 1)..]).ToHashSet();
            // Harmony needs JSON by reflection, which PublishAot in a project file switches off: on for the SDK's own copy of System.Text.Json, which reads the switch once
            const string json = "System.Text.Json.JsonSerializer.IsReflectionEnabledByDefault";
            if (AppContext.TryGetSwitch(json, out var on) && !on) { AppContext.SetSwitch(json, true); _ = JsonSerializer.IsReflectionEnabledByDefault; AppContext.SetSwitch(json, false); }
            harmony = new("prioby.count");
            slots = AssemblyBuilder.DefineDynamicAssembly(new("prioby.count"), AssemblyBuilderAccess.Run).DefineDynamicModule("slots");
            const BindingFlags inside = BindingFlags.Static | BindingFlags.Instance | BindingFlags.NonPublic;
            Assembly h = typeof(Harmony).Assembly;
            var platform = Platform(h, inside);
            keep = platform.GetType().GetMethod("TryDisableInlining")!.CreateDelegate<Func<MethodBase, bool>>(platform);
            var copy = h.GetType("MonoMod.Utils.DynamicMethodDefinition")!;
            (copyName, copyOf) = (copy.GetField("<Name>k__BackingField", inside)!, copy.GetField("<OriginalMethod>k__BackingField", inside)!);
            harmony.Patch(h.GetType("HarmonyLib.MethodPatcherTools")!.GetMethod("CreateDynamicMethod", inside), postfix: new(typeof(Count), nameof(Owned)));
            // the first call of each kind takes up to milliseconds: now, not in a call of the app
            Hook<int>.F = new([]);
            ValueTask done = default;
            Hook<int>.Enter(out var t0);
            Hook<int>.Leave(t0);
            Hook<int>.LeaveTask(t0, new TaskCompletionSource().Task);
            Hook<int>.LeaveValueTask(t0, ref done);
            taken = 0;
            AppDomain.CurrentDomain.AssemblyLoad += (_, e) => In(e.LoadedAssembly);
            foreach (var a in AppDomain.CurrentDomain.GetAssemblies()) In(a); // the app's own: loaded before the hook runs
        }

        [DllImport("libc")] static extern int memfd_create(string name, uint flags);
        // What Harmony's platform is made of, never collected, also when its start fails half-way: the finalizers of the pieces throw, and the runtime's
        // compiler calls into them. Both would end the app
        static readonly List<object> alive = new();

        // Harmony's access to the runtime, made here to load its small native library from memory: Harmony would write it to a new file in /tmp at each
        // start, and a hardened container has no /tmp to write to or to run code from
        static object Platform(Assembly h, BindingFlags inside)
        {
            var type = h.GetType("MonoMod.Core.Platforms.PlatformTriple")!;
            object Call(string name, params object[] args) { var made = type.GetMethod(name)!.Invoke(null, args)!; alive.Add(made); return made; }
            object system = Call("CreateCurrentSystem"), arch = Call("CreateCurrentArchitecture", system);
            try
            {
                using var file = new FileStream(new SafeFileHandle(memfd_create("prioby", 0), true), FileAccess.Write);
                using (var lib = h.GetManifestResourceStream($"exhelper_linux_{(RuntimeInformation.ProcessArchitecture == Architecture.Arm64 ? "arm64" : "x86_64")}.so")!) lib.CopyTo(file);
                file.Flush();
                var loaded = h.GetType("MonoMod.Core.Platforms.Systems.PosixExceptionHelper")!.GetMethod("CreateHelper")!.Invoke(null, [arch, $"/proc/self/fd/{file.SafeFileHandle.DangerousGetHandle()}"]);
                system.GetType().GetField("lazyNativeExceptionHelper", inside)!.SetValue(system, loaded);
            }
            catch { } // Harmony's own way then
            var made = Activator.CreateInstance(type, arch, system, Call("CreateCurrentRuntime", system, arch))!;
            type.GetField("lazyCurrent", inside)!.SetValue(null, made);
            return made;
        }

        // Harmony's copy of a method would be Shop.Repo.Save_Patch1 of 0Harmony, for the collector and the Parca agent too, and code in it that depends
        // on the assembly it is in (Type.GetType("Shop.Order"), Assembly.GetCallingAssembly()) would get another answer. A copy of an interface's method cannot be its own.
        static void Owned(MethodBase original, object __result)
        {
            copyName.SetValue(__result, Name(original));
            if (original.DeclaringType is { IsInterface: false }) copyOf.SetValue(__result, original);
        }

        static unsafe void In(Assembly a)
        {
            var name = a.GetName().Name ?? "";
            try
            {
                // Microsoft's own packages and a self-contained app's framework lie beside the app: skipped by name; the last ones are the SDK's Harmony's own
                if (a.IsDynamic || (shared != null && a.Location.StartsWith(shared, StringComparison.Ordinal)) || Regex.IsMatch(name, @"^(mscorlib|netstandard|Prioby|HarmonySharedState)$|^(System|Microsoft|MonoMod)\.")
                    || AssemblyLoadContext.GetLoadContext(a) == AssemblyLoadContext.GetLoadContext(typeof(Sdk).Assembly)) return;
                if (!seen.TryAdd(a, slots)) return;
                // the names from the metadata: reflection would load every type of the app
                if (!a.TryGetRawMetadata(out var blob, out var length)) return;
                var md = new MetadataReader(blob, length);
                var found = new List<MethodInfo>();
                foreach (var h in md.MethodDefinitions)
                {
                    var n = md.GetString(md.GetMethodDefinition(h).Name);
                    if (!last.Contains(n) && !last.Contains(Plain(n))) continue;
                    try
                    {
                        if (a.ManifestModule.ResolveMethod(MetadataTokens.GetToken(h)) is not MethodInfo { IsAbstract: false } m || !Listed(m)) continue;
                        if (Reason(m) is { } why) Cannot($"{Name(m)} ({why})"); else found.Add(m);
                    }
                    catch (Exception e) { Cannot($"{n} in {name} ({Why(e)})"); }
                }
                if (found.Count == 0) return;
                if (Ahead(a, name)) { lock (cannot) ahead.Add(name); return; }
                if (!Monitor.TryEnter(slots, 5000)) throw new TimeoutException("another assembly is still being prepared"); // one that waits for this one to load: no deadlock
                try
                {
                    // all before the first is patched: Harmony compiles its copy of a method at once, and a small one called there would be inlined, uncounted
                    foreach (var m in found) keep(m);
                    foreach (var m in found) Patch(m);
                }
                finally { Monitor.Exit(slots); }
            }
            catch (Exception e) { Cannot($"{name} ({Why(e)})"); }
        }

        // Compiled ahead of time (PublishReadyToRun), an assembly has small methods copied into their callers already: some calls would be missing
        static bool Ahead(Assembly a, string name)
        {
            if (Env("DOTNET_ReadyToRun", "") == "0" || Env("DOTNET_ReadyToRunExcludeList", "").Split(' ', ';').Contains(name, StringComparer.OrdinalIgnoreCase)) return false;
            if (a.Location == "") // in a single-file app: all of its assemblies or none
            {
                Assembly.GetEntryAssembly()!.ManifestModule.GetPEKind(out var kind, out _);
                return !kind.HasFlag(PortableExecutableKinds.ILOnly);
            }
            using var pe = new PEReader(File.OpenRead(a.Location));
            return pe.PEHeaders.CorHeader?.ManagedNativeHeaderDirectory.Size > 0;
        }

        // <Main>g__Priced|0_0, a local function: Priced; Shop.IRepo.Save, an interface's method implemented by its full name: Save
        static string Plain(string n) => n.StartsWith('<') && n.IndexOf(">g__", StringComparison.Ordinal) is > 0 and var i && n.IndexOf('|', i) is > 0 and var j ? n[(i + 4)..j] : n[(n.LastIndexOf('.') + 1)..];

        static bool Listed(MethodInfo m)
        {
            var t = m.DeclaringType!;
            var hit = new[] { m.Name, Plain(m.Name) }.SelectMany(n => new[] { n, $"{t.Name}.{n}", $"{t.FullName?.Replace('+', '.')}.{n}" }).Where(names.Contains).ToList();
            lock (cannot) unseen.ExceptWith(hit);
            return hit.Count > 0;
        }

        static void Patch(MethodInfo m)
        {
            try
            {
                // an async method's body runs as MoveNext of its state machine: the name its CPU and waits have
                var fn = new Fn(m.GetCustomAttribute<AsyncStateMachineAttribute>() is { StateMachineType: { } s } ? [Name(s, "MoveNext"), Name(m)] : [Name(m)]);
                var hook = typeof(Hook<>).MakeGenericType(slots.DefineType("S" + slot++, TypeAttributes.Public | TypeAttributes.Sealed, typeof(ValueType)).CreateType());
                hook.GetField("F")!.SetValue(null, fn);
                var r = m.ReturnType;
                var leave = typeof(Task).IsAssignableFrom(r) ? hook.GetMethod("LeaveTask") : r == typeof(ValueTask) ? hook.GetMethod("LeaveValueTask")
                    : r.IsGenericType && r.GetGenericTypeDefinition() == typeof(ValueTask<>) ? hook.GetMethod("LeaveValueTaskOf")!.MakeGenericMethod(r.GetGenericArguments()) : hook.GetMethod("Leave");
                // compiled now, not inside the first call that is timed
                RuntimeHelpers.PrepareMethod(leave!.MethodHandle, [.. hook.GetGenericArguments().Concat(leave.GetGenericArguments()).Select(t => t.TypeHandle)]);
                harmony.Patch(m, prefix: new(hook.GetMethod("Enter")), finalizer: new(leave));
                lock (fns) fns.Add(fn);
            }
            catch (Exception e) { Cannot($"{Name(m)} ({Why(e)})"); }
        }

        // Harmony cannot copy these, or its copy would change what the app does: no lock ([MethodImpl(Synchronized)]), no answer to GetCurrentMethod,
        // a stack that grows (F# tail calls), a plugin that is never unloaded
        static string? Reason(MethodInfo m)
        {
            if (m.ContainsGenericParameters) return "generic";
            if (m.GetMethodBody() is not { } body) return "not .NET code";
            if (m.MethodImplementationFlags.HasFlag(MethodImplAttributes.Synchronized)) return "[MethodImpl(Synchronized)]";
            if (m.Module.Assembly.IsCollectible) return "in an assembly that can be unloaded";
            if (body.ExceptionHandlingClauses.Any(c => c.Flags == ExceptionHandlingClauseOptions.Filter)) return "has a catch with a when";
            foreach (var i in PatchProcessor.GetOriginalInstructions(m))
            {
                if (i.opcode == OpCodes.Tailcall) return "ends in a tail call";
                if (i.operand is MethodInfo { Name: nameof(MethodBase.GetCurrentMethod) }) return "calls GetCurrentMethod";
            }
            return null;
        }

        static void Cannot(string what) { lock (cannot) cannot.Add(what); }

        // One line at the first upload, and again when an assembly that loads later adds to it
        public static void Tell()
        {
            string s;
            lock (cannot) s = string.Join("; ", new[] {
                unseen.Count > 0 ? $"no method named {string.Join(' ', unseen.Order(StringComparer.Ordinal))} so far (Save, Repo.Save or Shop.Repo.Save, case matters)" : "",
                cannot.Count > 0 ? $"not counted: {string.Join(", ", cannot.Take(20))}{(cannot.Count > 20 ? $" and {cannot.Count - 20} more" : "")}" : "",
                ahead.Count > 0 ? $"nothing counted in {string.Join(' ', ahead)}, compiled ahead of time (PublishReadyToRun): set DOTNET_ReadyToRunExcludeList={string.Join(';', ahead)}" : "",
            }.Where(x => x != ""));
            if (s != "" && s != told) Say("count: " + (told = s));
        }

        // One per counted method: T, a type made for it, gives each its own F. Harmony's way to tell them apart (__originalMethod) is a look-up in every call
        static class Hook<T>
        {
            public static Fn F = null!;
            public static void Enter(out long __state) => __state = Stopwatch.GetTimestamp();
            public static void Leave(long __state) => F.Done(__state);
            public static void LeaveTask(long __state, Task? __result) { if (__result is { IsCompleted: false }) F.Pending(__state, __result); else F.Done(__state); }
            // a ValueTask may be awaited only once: the app gets it back over the Task that is timed
            public static void LeaveValueTask(long __state, ref ValueTask __result)
            {
                if (__result.IsCompleted) { F.Done(__state); return; }
                var t = __result.AsTask();
                __result = new(t);
                F.Pending(__state, t);
            }
            public static void LeaveValueTaskOf<R>(long __state, ref ValueTask<R> __result)
            {
                if (__result.IsCompleted) { F.Done(__state); return; }
                var t = __result.AsTask();
                __result = new(t);
                F.Pending(__state, t);
            }
        }

        static long next, taken; // when this second ends (Stopwatch ticks); stacks taken in it
        static double level = Budget; // how many stacks a method may take in it

        // A counted method. Every call is counted and timed; its stack is taken to a budget (docs/sdk/spec.md, section 6)
        sealed class Fn(string[] own)
        {
            long calls, open, ticks; // since the start; open: async calls not finished
            long calls0, ticks0; // when this second began
            double rate, load; // calls and ticks of the last second; 0 when it was within the level
            bool full; // said that there are too many open calls
            long sentCalls, sentTicks;
            public long Second => Volatile.Read(ref calls) - calls0;

            // these two never throw into the app
            public void Done(long t0)
            {
                try
                {
                    var now = Stopwatch.GetTimestamp(); // before the stack is taken: the SDK's own time is not the call's
                    var ran = now - t0;
                    if (now >= next) Roll(now);
                    var all = Interlocked.Add(ref ticks, ran) - ticks0;
                    var w = Pick(Interlocked.Increment(ref calls) - calls0, ran / (Math.Max(load, all) + 1));
                    if (w > 0) Keep(Stack(), w, ran);
                }
                catch (Exception e) { Warn($"count: {e.Message}"); }
            }

            public void Pending(long t0, Task task)
            {
                try
                {
                    var now = Stopwatch.GetTimestamp();
                    if (now >= next) Roll(now);
                    if (Volatile.Read(ref open) >= OpenMax) // a method can give every caller the same Task, which never ends: each call would add 120 bytes to it
                    {
                        if (!full) Say($"count: {OpenMax} calls of {own[^1]} have not ended: more of them are not counted until some have");
                        full = true;
                        return;
                    }
                    Interlocked.Increment(ref open);
                    var w = Pick(Interlocked.Increment(ref calls) - calls0, -1);
                    var stack = w > 0 ? Stack() : null;
                    task.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() => // ContinueWith would make one more task
                    {
                        try
                        {
                            var ran = Stopwatch.GetTimestamp() - t0;
                            Interlocked.Add(ref ticks, ran);
                            Interlocked.Decrement(ref open);
                            if (stack != null) Keep(stack, w, ran);
                        }
                        catch (Exception e) { Warn($"count: {e.Message}"); }
                    });
                }
                catch (Exception e) { Warn($"count: {e.Message}"); }
            }

            // How many calls this one's stack stands for (1 / its chance), or 0: not taken. Up to the level every stack is taken. Above it, half of
            // the level goes by the number of calls and half by their time, so one caller's few slow calls show next to another's million fast ones.
            // n: calls of this second so far; time: this call's share of the time, -1 when it is not known yet
            double Pick(long n, double time)
            {
                var share = 1 / Math.Max(rate, n * .5); // of the calls
                var over = Math.Max(1, taken / (double)Budget); // many methods, all in their first second
                var p = level / 2 * (share + (time < 0 ? share : time)) / over;
                if (p < 1 && Random.Shared.NextDouble() >= p) return 0;
                Interlocked.Increment(ref taken);
                return p < 1 ? 1 / p : 1;
            }

            public void NewSecond(bool busy)
            {
                long c = Volatile.Read(ref calls), t = Volatile.Read(ref ticks);
                (rate, load) = busy ? (c - calls0, t - ticks0) : (0, 0);
                (calls0, ticks0) = (c, t);
            }

            [MethodImpl(MethodImplOptions.NoInlining)]
            public string[] Stack()
            {
                var frames = new List<string>(own);
                var above = false; // the counted method: Harmony's copy of it, which has no type
                var all = new StackTrace(1, false).GetFrames();
                Interlocked.Add(ref taken, all.Length / 256); // recursion, thousands deep: such a stack costs as much as many
                foreach (var f in all)
                {
                    if (f.GetMethod() is not { } m) continue;
                    if (above) frames.Add(Name(m));
                    else above = m.DeclaringType == null;
                    if (frames.Count == 64) break;
                }
                return frames.ToArray();
            }

            void Keep(string[] frames, double weight, long ran)
            {
                var key = (this, string.Join('\n', frames));
                lock (Lock)
                {
                    if (!stacks.TryGetValue(key, out var e) && stacks.Count >= StacksMax) return;
                    stacks[key] = (e.Frames ?? frames, e.Calls + weight, e.Ticks + weight * ran);
                }
            }

            // The calls that ended since the last upload, exact, shared out over the stacks taken of them
            public IEnumerable<(string[], long[])> Take(IEnumerable<(string[] Frames, double Calls, double Ticks)> got)
            {
                long c = Volatile.Read(ref calls) - Volatile.Read(ref open), t = Volatile.Read(ref ticks);
                long n = c - sentCalls, ns = (long)((t - sentTicks) * (1e9 / Stopwatch.Frequency));
                if (n <= 0) yield break;
                (sentCalls, sentTicks) = (c, t);
                var cells = got.DefaultIfEmpty((own, 1, 1)).ToList();
                double allCalls = cells.Sum(x => x.Calls), allTicks = Math.Max(1, cells.Sum(x => x.Ticks)), sumCalls = 0, sumTicks = 0;
                long n0 = 0, ns0 = 0;
                foreach (var (frames, w, wt) in cells) // rounded as a running sum: the totals stay exact
                {
                    long n1 = (long)Math.Round(n * ((sumCalls += w) / allCalls)), ns1 = (long)Math.Round(ns * ((sumTicks += wt) / allTicks));
                    yield return (frames, new[] { ns1 - ns0, n1 - n0 });
                    (n0, ns0) = (n1, ns1);
                }
            }
        }

        // Once a second, by a call in it: the level, from the calls of the last second. A method with few calls takes less, and the busy ones
        // share what is left
        static void Roll(long now)
        {
            if (!Monitor.TryEnter(fns)) return; // another call, or the upload: the next call does it
            try
            {
                double left = Budget;
                var n = fns.Count;
                var quiet = now - next > Stopwatch.Frequency / 10; // the last busy second says nothing about this one
                foreach (var c in fns.Select(f => quiet ? 0 : f.Second).Order()) { level = left / n--; left -= Math.Min(c, level); }
                foreach (var f in fns) f.NewSecond(!quiet && f.Second > level);
                Volatile.Write(ref taken, 0);
                Volatile.Write(ref next, now + Stopwatch.Frequency);
            }
            finally { Monitor.Exit(fns); }
        }

        /// <summary>{call time in ns, calls} since the last upload, per stack.</summary>
        public static List<(string[] Frames, long[] Values)> Take()
        {
            Dictionary<(Fn, string), (string[], double, double)> got;
            lock (Lock) { got = stacks; stacks = new(); }
            var by = got.ToLookup(x => x.Key.Item1, x => x.Value);
            lock (fns) return fns.SelectMany(f => f.Take(by[f])).ToList();
        }
    }

    // as the collector and the Parca agent name a method: Shop.Repo.Save, a nested type after a / (Shop.Repo/<Load>d__1.MoveNext)
    static string Name(MethodBase m) => m.DeclaringType is { } t ? Name(t, m.Name) : m.Name;
    static string Name(Type t, string method) => $"{(t.IsGenericType ? t.GetGenericTypeDefinition() : t).FullName?.Replace('+', '/')}.{method}";

    // "The SSL connection could not be established, see inner exception." names the cause only in the inner one
    static string Why(Exception e) => e.InnerException is not { } i || e.Message.Contains(i.Message) ? e.Message : e is TargetInvocationException or TypeInitializationException ? Why(i) : $"{e.Message} {Why(i)}";
    static string Hide(string s) => Regex.Replace(s, "//.*@", "//***@"); // no password in the log, also of an address that is none (a / in the password)
    static string Env(string k, string d) => Environment.GetEnvironmentVariable(k) is { Length: > 0 } v ? v : d;
    static string Read(string p) { try { return File.ReadAllText(p); } catch { return ""; } }
    static void Warn(string m) { if (DateTime.UtcNow - warned < TimeSpan.FromMinutes(1)) return; warned = DateTime.UtcNow; Say(m); }
    // the process's error output, not Console.Error: the app may have pointed that at a writer of its own, and closed it
    static void Say(string m) { try { using var o = Console.OpenStandardError(); o.Write(Encoding.UTF8.GetBytes($"prioby: {Regex.Replace(m, @"\s*\n\s*", " ")}\n")); } catch { } }

    /// <summary>Self-check, run by check/run.sh with sdk/testdata/identity.tsv.</summary>
    public static void SelfCheck(string examples)
    {
        static void Same(string what, string want, string got) { if (got != want) throw new Exception($"{what}: got {got}, want {want}"); }
        var o = new MemoryStream(); Varint(300, o);
        Same("varint", "AC02", Convert.ToHexString(o.ToArray()));
        var p = Encoding.Latin1.GetString(Pprof(new[] { ("alloc_space", "bytes") }, ("space", "bytes"), new[] { (new[] { "Shop.RenderCatalogRows" }, new long[] { 100_000 }) }, DateTime.UtcNow, TimeSpan.FromSeconds(10)));
        if (!p.Contains("Shop.RenderCatalogRows") || !p.Contains("alloc_space")) throw new Exception("pprof");
        foreach (var c in File.ReadLines(examples).Where(l => !l.StartsWith('#')).Select(l => l.Split('\t').Select(Regex.Unescape).ToArray()))
            Same(c[0], string.Join(',', c[6].Split(',').Order()), string.Join(',', Identity(c[1], c[2], c[3], c[4], c[5]).Select(x => $"{x.Key}={x.Value}").Order()));

        // an upload for each kind of answer, to a stand-in for Parca under two host names: what the SDK says of it, and who sees the login
        const string here = "127.0.0.1:18081", other = "localhost:18081", api = "/api/profiles/writeraw";
        using var srv = new HttpListener();
        srv.Prefixes.Add("http://*:18081/");
        srv.Start();
        var log = new List<string>();
        new Thread(() =>
        {
            try
            {
                while (true)
                {
                    var c = srv.GetContext();
                    var path = c.Request.Url!.AbsolutePath;
                    log.Add($"{c.Request.UserHostName}{path.Replace(api, "")} {c.Request.Headers["Authorization"]}{c.Request.Headers["traceparent"]} {new StreamReader(c.Request.InputStream).ReadToEnd()}");
                    var to = path.Split('/')[1] switch { "302" => $"http://{here}{api}", "307" => $"http://{here}{api}", "307other" => $"http://{other}{api}", "302other" => $"http://{other}{api}", "login" => "/signin", _ => null };
                    if (to != null) { c.Response.StatusCode = path[1] == '3' ? int.Parse(path[1..4]) : 302; c.Response.Headers["Location"] = to; }
                    if (path[1] == '4') c.Response.StatusCode = 401;
                    c.Response.Close(Encoding.UTF8.GetBytes(path.StartsWith("/html") ? "<html>" : "{}"), true);
                }
            }
            catch (Exception) { } // closed at the end
        }) { IsBackground = true }.Start();
        var seen = 0; // of the uploads, by the app's own telemetry
        using var spans = new ActivityListener { ShouldListenTo = s => s.Name == "System.Net.Http", Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllData, ActivityStarted = _ => seen++ };
        ActivitySource.AddActivityListener(spans);
        using var metrics = new MeterListener { InstrumentPublished = (i, l) => { if (i.Meter.Name == "System.Net.Http") l.EnableMeasurementEvents(i); } };
        metrics.SetMeasurementEventCallback<long>((_, _, _, _) => seen++);
        metrics.SetMeasurementEventCallback<double>((_, _, _, _) => seen++);
        metrics.Start();
        var (was, had) = (server, login);
        login = new("Bearer", "t0k");
        foreach (var (path, says, got) in new[]
        {
            ("", "", $"{here} Bearer t0k body"),
            ("/302", "", $"{here}/302 Bearer t0k body; {here} Bearer t0k body"),
            ("/307", "", $"{here}/307 Bearer t0k body; {here} Bearer t0k body"),
            ("/307other", "", $"{here}/307other Bearer t0k body; {other}  body"),
            ("/302other", $"302 http://{here}/302other{api} moved to http://{other}{api}: set PRIOBY_SERVER to the new address", $"{here}/302other Bearer t0k body"),
            ("/login", $"302 http://{here}/login{api} moved to http://{here}/signin: set PRIOBY_SERVER to the new address", $"{here}/login Bearer t0k body"),
            ("/html", $"http://{here}/html is not Parca: it answered 200, but not in JSON (a login page, another port?): nothing stored", $"{here}/html Bearer t0k body"),
            ("/401", "401 {}", $"{here}/401 Bearer t0k body"),
        })
        {
            log.Clear();
            server = $"http://{here}{path}";
            Same($"upload to {path}", says, Post("body"u8.ToArray(), new CancellationTokenSource(10_000).Token) ?? "");
            Same($"requests of an upload to {path}", got, string.Join("; ", log));
        }
        (server, login) = (was, had);
        Same("uploads in the app's own telemetry", "0", seen.ToString());
        Console.WriteLine("self-check ok");
    }
}
