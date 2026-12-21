// prioby_memory for .NET: GC AllocationTick events (one per ~100 KB allocated, with the allocating stack) from a live
// EventPipe session on this process, resolved to method names by TraceEvent's TraceLog. Value: alloc_space (bytes).
// Only with PRIOBY_MEMORY=1, like Python and Ruby: the session costs ~50 MiB, and ~30% more CPU in an allocation-heavy app.
// prioby_calls (PRIOBY_COUNT=fn1,fn2): calls and time of the app's methods with these names, wrapped by Harmony.
// At exit, one last upload (2 s limit).
// shortcut: async waits are not hooked: the collector already names .NET async DB/HTTP waits (NOTES P1/P7).
using System.Diagnostics;
using System.Diagnostics.Tracing;
using System.Reflection;
using System.IO.Compression;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Diagnostics.NETCore.Client;
using Microsoft.Diagnostics.Tracing.Etlx;
using Microsoft.Diagnostics.Tracing.Parsers;
using HarmonyLib;

namespace Prioby;

public static class Sdk
{
    public const string Version = "1.2.0"; // also in Prioby.csproj
    static readonly object Lock = new();
    static Dictionary<string, (List<string> Frames, long Bytes)> alloc = new();
    static Dictionary<string, (List<string> Frames, long Ns, long Calls)> calls = new(); // PRIOBY_COUNT, per stack
    static DateTime since = DateTime.UtcNow;
    static DateTime warned;

    public static void Start()
    {
        var server = Env("PRIOBY_SERVER", "http://parca:7070").Trim().TrimEnd('/'); // "parca:7070/" as the collector takes it
        if (!server.Contains("://")) server = "http://" + server;
        // "10" or "10s"; Thread.Sleep throws on a negative or a huge value, which would end the app
        if (!double.TryParse(Env("PRIOBY_FLUSH", "10").Trim().TrimEnd('s'), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var secs) || !(secs > 0 && secs <= 86400))
        {
            Console.Error.WriteLine($"prioby: PRIOBY_FLUSH={Env("PRIOBY_FLUSH", "")} is not seconds between 0 and 86400: using 10");
            secs = 10;
        }
        var every = TimeSpan.FromSeconds(secs);
        var count = Env("PRIOBY_COUNT", "").Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries).Distinct().Order(StringComparer.Ordinal).ToArray();
        var memory = Env("PRIOBY_MEMORY", "") == "1";
        _ = JsonSerializer.Serialize(Labels("prioby_memory")); // loads the serializer now: if it cannot load, "not started", not a warning a minute
        if (memory) Memory();
        var http = new HttpClient { Timeout = TimeSpan.FromSeconds(10) };
        if (Env("PRIOBY_TOKEN", "") is { Length: > 0 } token) http.DefaultRequestHeaders.Authorization = new("Bearer", token);
        new Thread(() =>
        {
            while (true)
            {
                Thread.Sleep(every);
                try { Flush(http, server); } catch (Exception e) { Warn($"writeraw: {Why(e)}"); } // drop the batch
            }
        }) { IsBackground = true, Name = "prioby-flush" }.Start();
        // the last batch (up to PRIOBY_FLUSH of data) at exit; a short limit so a stuck server barely delays shutdown
        AppDomain.CurrentDomain.ProcessExit += (_, _) =>
        {
            try { using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2)); Flush(http, server, cts.Token); }
            catch (Exception e) { Warn($"writeraw: {Why(e)}"); }
        };
        try { if (count.Length > 0) Count.Start(count); }
        catch (Exception e) { Warn($"count not started: {e.Message}"); count = []; }
        Console.Error.WriteLine($"prioby: sdk {Version} on, sending to {server}; hooks: {(count.Length > 0 ? "count " + string.Join(' ', count) : "none")} (the collector names .NET waits); memory: {(memory ? "on" : "off")}");
    }

    static void Memory()
    {
        var client = new DiagnosticsClient(Environment.ProcessId);
        var keywords = ClrTraceEventParser.Keywords.GC | ClrTraceEventParser.Keywords.Jit | ClrTraceEventParser.Keywords.Loader;
        var session = client.StartEventPipeSession(new[] { new EventPipeProvider("Microsoft-Windows-DotNETRuntime", EventLevel.Verbose, (long)keywords) }, requestRundown: false);
        // rundown at start names the methods compiled before the session (TraceEvent 4)
        var source = TraceLog.CreateFromEventPipeSession(session, TraceLog.EventPipeRundownConfiguration.Enable(client));
        source.Clr.GCAllocationTick += d =>
        {
            var frames = new List<string>();
            for (var cs = d.CallStack(); cs != null && frames.Count < 64; cs = cs.Caller)
            {
                var name = cs.CodeAddress.FullMethodName;
                if (string.IsNullOrEmpty(name)) name = cs.CodeAddress.ModuleName is { Length: > 0 } m ? $"{m}!0x{cs.CodeAddress.Address:x}" : $"0x{cs.CodeAddress.Address:x}";
                // the SDK's own parsing allocates too: drop those samples
                if (name.StartsWith("Microsoft.Diagnostics.") || name.StartsWith("Prioby.")) return;
                frames.Add(name);
            }
            if (frames.Count == 0) return;
            var key = string.Join('\n', frames);
            lock (Lock)
            {
                alloc.TryGetValue(key, out var e);
                alloc[key] = (e.Frames ?? frames, e.Bytes + d.AllocationAmount64);
            }
        };
        new Thread(() => { try { source.Process(); } catch (Exception e) { Warn($"eventpipe: {e.Message}"); } }) { IsBackground = true, Name = "prioby-eventpipe" }.Start();
    }

    static void Flush(HttpClient http, string server, CancellationToken ct = default)
    {
        Dictionary<string, (List<string> Frames, long Bytes)> data;
        DateTime start, now = DateTime.UtcNow;
        Dictionary<string, (List<string> Frames, long Ns, long Calls)> counted;
        lock (Lock) { data = alloc; counted = calls; start = since; alloc = new(); calls = new(); since = now; }
        var series = new List<object>();
        if (counted.Count > 0) series.Add(Series(Labels("prioby_calls"), Pprof(new[] { ("call_time", "nanoseconds"), ("calls", "count") }, ("calls", "count"), counted.Values.Select(v => (v.Frames, new[] { v.Ns, v.Calls })), start, now - start)));
        if (data.Count > 0) series.Add(Series(Labels("prioby_memory"), Pprof(new[] { ("alloc_space", "bytes") }, ("space", "bytes"), data.Values.Select(v => (v.Frames, new[] { v.Bytes })), start, now - start)));
        if (series.Count == 0) return;
        var body = JsonSerializer.Serialize(new { series });
        using var r = http.PostAsync(server + "/api/profiles/writeraw", new StringContent(body, Encoding.UTF8, "application/json"), ct).GetAwaiter().GetResult();
        if (!r.IsSuccessStatusCode) Warn($"writeraw: {(int)r.StatusCode}");
    }

    static object Labels(string name)
    {
        var l = new SortedDictionary<string, string>(StringComparer.Ordinal) { ["__name__"] = name, ["pid"] = Environment.ProcessId.ToString(), ["sdk_version"] = Version };
        var comm = Read("/proc/self/comm").Trim();
        l["comm"] = comm.Length > 0 ? comm : "dotnet";
        // cgroup v2 with a private namespace hides the id in /proc/self/cgroup; Docker's /etc/hostname mount still names it
        var m = Regex.Match(Read("/proc/self/cgroup"), "[0-9a-f]{64}");
        var m2 = Regex.Match(Read("/proc/self/mountinfo"), "containers/([0-9a-f]{64})/");
        if (m.Success) l["container_id"] = m.Value; else if (m2.Success) l["container_id"] = m2.Groups[1].Value;
        var v = Environment.GetEnvironmentVariable("PRIOBY_VERSION");
        if (!string.IsNullOrEmpty(v)) l["version"] = v;
        if (Env("PRIOBY_SERVICE", "") is { Length: > 0 } svc) l["service"] = svc;
        return new { labels = l.Select(kv => new { name = kv.Key, value = kv.Value }).ToArray() };
    }

    static object Series(object labels, byte[] prof)
    {
        using var z = new MemoryStream();
        using (var g = new GZipStream(z, CompressionLevel.Fastest)) g.Write(prof);
        return new { labels, samples = new[] { new { rawProfile = Convert.ToBase64String(z.ToArray()) } } };
    }

    // --- minimal pprof (profile.proto) encoder: the fields the collector writes; a frame is "Namespace.Type.Method(args)" ---
    static void Varint(ulong n, Stream o) { while (n > 127) { o.WriteByte((byte)((n & 127) | 128)); n >>= 7; } o.WriteByte((byte)n); }
    static void U(int no, long n, Stream o) { if (n == 0) return; Varint((ulong)no << 3, o); Varint((ulong)n, o); }
    static void Bytes(int no, byte[] b, Stream o) { Varint(((ulong)no << 3) | 2, o); Varint((ulong)b.Length, o); o.Write(b); }
    static void Packed(int no, IEnumerable<long> ns, Stream o) { var t = new MemoryStream(); foreach (var n in ns) Varint((ulong)n, t); Bytes(no, t.ToArray(), o); }

    public static byte[] Pprof((string, string)[] types, (string, string) period, IEnumerable<(List<string> Frames, long[] Values)> cells, DateTime start, TimeSpan dur)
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
            var name = f.Split('(')[0];
            var fo = new MemoryStream(); U(1, id, fo); U(2, S(name), fo); U(3, S(f), fo);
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
    /// Harmony (MIT) rewrites it with a prefix and a finalizer, which runs on return and on throw; for a method that
    /// returns an unfinished Task, the time runs until the Task ends. Patched methods are not inlined into callers.
    /// shortcut: generic methods and methods of generic types are not counted.
    /// </summary>
    public static class Count
    {
        static HashSet<string> names = new();
        static readonly HashSet<Assembly> seen = new(); // an assembly loading during Start could come twice: patch once
        static readonly Harmony harmony = new("prioby.count");
        static readonly string shared = Path.GetDirectoryName(Path.GetDirectoryName(Path.GetDirectoryName(typeof(object).Assembly.Location)))!;
        static readonly HarmonyMethod prefix = new(typeof(Count).GetMethod(nameof(Prefix), BindingFlags.Static | BindingFlags.NonPublic));
        static readonly HarmonyMethod finalizer = new(typeof(Count).GetMethod(nameof(Finalizer), BindingFlags.Static | BindingFlags.NonPublic));
        static readonly HarmonyMethod finalizerVoid = new(typeof(Count).GetMethod(nameof(FinalizerVoid), BindingFlags.Static | BindingFlags.NonPublic));
        static readonly Regex local = new(@"g__([^|]+)\|"); // a local function's compiled name: <Main>g__Priced|0_0

        public static void Start(IEnumerable<string> listed)
        {
            names = listed.ToHashSet();
            AppDomain.CurrentDomain.AssemblyLoad += (_, e) => In(e.LoadedAssembly);
            foreach (var a in AppDomain.CurrentDomain.GetAssemblies()) In(a); // the app's own: loaded before the hook runs
        }

        static void In(Assembly a)
        {
            try
            {
                // self-contained apps carry the framework beside the app: skip it by name as well as by folder
                if (a.IsDynamic || a.Location.Length == 0 || a.Location.StartsWith(shared) || a == typeof(Sdk).Assembly || a == typeof(Harmony).Assembly
                    || a.GetName().Name is "mscorlib" or "netstandard" or "Prioby" || a.GetName().Name!.StartsWith("System.") || a.GetName().Name!.StartsWith("Microsoft.")) return;
                lock (seen) if (!seen.Add(a)) return;
                Type?[] types;
                try { types = a.GetTypes(); } catch (ReflectionTypeLoadException e) { types = e.Types; }
                foreach (var t in types)
                {
                    if (t == null || t.ContainsGenericParameters) continue;
                    foreach (var m in t.GetMethods(BindingFlags.DeclaredOnly | BindingFlags.Instance | BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic))
                        if (!m.IsAbstract && !m.ContainsGenericParameters && Listed(t, m)) Patch(m);
                }
            }
            catch (Exception e) { Warn($"count: {a.GetName().Name}: {e.Message}"); }
        }

        static bool Listed(Type t, MethodInfo m)
        {
            var n = local.Match(m.Name) is { Success: true } l ? l.Groups[1].Value : m.Name;
            return names.Contains(n) || names.Contains(t.Name + "." + n) || names.Contains(t.FullName?.Replace('+', '.') + "." + n);
        }

        static void Patch(MethodInfo m)
        {
            try { harmony.Patch(m, prefix: prefix, finalizer: m.ReturnType == typeof(void) ? finalizerVoid : finalizer); }
            catch (Exception e) { Warn($"count: {m.DeclaringType?.Name}.{m.Name} not counted: {e.Message}"); }
        }

        static void Prefix(out long __state) => __state = Stopwatch.GetTimestamp();

        static void FinalizerVoid(MethodBase __originalMethod, long __state) => Add(__originalMethod, __state, null);

        static void Finalizer(MethodBase __originalMethod, long __state, object? __result) => Add(__originalMethod, __state, __result as Task);

        // never throws into the app
        static void Add(MethodBase m, long t0, Task? task)
        {
            try
            {
                var t1 = Stopwatch.GetTimestamp(); // before the stack is taken: the SDK's own time is not the call's
                var frames = new List<string> { Name(m) }; // the counted method is the leaf, its callers above it
                foreach (var f in new StackTrace(2, false).GetFrames())
                {
                    if (f.GetMethod() is not { DeclaringType: { } dt } fm || dt.Assembly == typeof(Sdk).Assembly || dt.Assembly == typeof(Harmony).Assembly) continue;
                    if (frames.Count == 1 && fm.Name.StartsWith("DMD<")) continue; // Harmony's replacement of the counted method
                    if (frames.Count == 64) break;
                    frames.Add(Name(fm));
                }
                if (task == null || task.IsCompleted) Record(frames, t1 - t0);
                else task.ContinueWith(_ => Record(frames, Stopwatch.GetTimestamp() - t0), TaskContinuationOptions.ExecuteSynchronously);
            }
            catch (Exception e) { Warn($"count: {e.Message}"); }
        }

        static void Record(List<string> frames, long ticks)
        {
            var ns = (long)(ticks * (1e9 / Stopwatch.Frequency));
            var key = string.Join('\n', frames);
            lock (Lock)
            {
                calls.TryGetValue(key, out var e);
                calls[key] = (e.Frames ?? frames, e.Ns + ns, e.Calls + 1);
            }
        }

        static string Name(MethodBase m) => $"{m.DeclaringType?.FullName?.Replace('+', '.')}.{m.Name}";

        /// <summary>{calls, ns} recorded since the last upload, per counted method (the self-check app reads this).</summary>
        public static Dictionary<string, (long Calls, long Ns)> Recorded()
        {
            lock (Lock) return calls.Values.GroupBy(v => v.Frames[0]).ToDictionary(g => g.Key, g => (g.Sum(v => v.Calls), g.Sum(v => v.Ns)));
        }
    }

    /// <summary>Bytes recorded since the last upload on stacks with a frame starting with <paramref name="under"/> (the self-check app reads this).</summary>
    public static long RecordedBytes(string under)
    {
        lock (Lock) return alloc.Values.Where(v => v.Frames.Any(f => f.StartsWith(under, StringComparison.Ordinal))).Sum(v => v.Bytes);
    }

    // "The SSL connection could not be established, see inner exception." names the cause only in the inner one
    static string Why(Exception e) => e.InnerException is { } i ? $"{e.Message} {Why(i)}" : e.Message;
    static string Env(string k, string d) => Environment.GetEnvironmentVariable(k) is { Length: > 0 } v ? v : d;
    static string Read(string p) { try { return File.ReadAllText(p); } catch { return ""; } }
    static void Warn(string m) { if (DateTime.UtcNow - warned < TimeSpan.FromMinutes(1)) return; warned = DateTime.UtcNow; Console.Error.WriteLine($"prioby: {m}"); }

    /// <summary>Self-check, run by build.sh.</summary>
    public static void SelfCheck()
    {
        var o = new MemoryStream(); Varint(300, o);
        if (!o.ToArray().SequenceEqual(new byte[] { 0xac, 0x02 })) throw new Exception("varint");
        var p = Encoding.Latin1.GetString(Pprof(new[] { ("alloc_space", "bytes") }, ("space", "bytes"), new[] { (new List<string> { "Shop.RenderCatalogRows()" }, new long[] { 100_000 }) }, DateTime.UtcNow, TimeSpan.FromSeconds(10)));
        if (!p.Contains("Shop.RenderCatalogRows") || !p.Contains("alloc_space")) throw new Exception("pprof");
        Console.WriteLine("self-check ok");
    }
}
