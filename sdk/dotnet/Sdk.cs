// prioby_memory for .NET: GC AllocationTick events (one per ~100 KB allocated, with the allocating stack) from a live
// EventPipe session on this process, resolved to method names by TraceEvent's TraceLog. Value: alloc_space (bytes).
// shortcut: memory only. Async waits are not hooked: the collector already names .NET async DB/HTTP waits
// (NOTES P1/P7); no call counts yet (spec §6).
using System.Diagnostics.Tracing;
using System.IO.Compression;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Diagnostics.NETCore.Client;
using Microsoft.Diagnostics.Tracing.Etlx;
using Microsoft.Diagnostics.Tracing.Parsers;

namespace Prioby;

public static class Sdk
{
    public const string Version = "0.1.0"; // also in Prioby.csproj
    static readonly object Lock = new();
    static Dictionary<string, (List<string> Frames, long Bytes)> alloc = new();
    static DateTime since = DateTime.UtcNow;
    static DateTime warned;

    public static void Start()
    {
        var server = Env("PRIOBY_SERVER", "http://parca:7070");
        var every = TimeSpan.FromSeconds(double.Parse(Env("PRIOBY_FLUSH", "10"), System.Globalization.CultureInfo.InvariantCulture));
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
        var http = new HttpClient { Timeout = TimeSpan.FromSeconds(10) };
        if (Env("PRIOBY_TOKEN", "") is { Length: > 0 } token) http.DefaultRequestHeaders.Authorization = new("Bearer", token);
        new Thread(() =>
        {
            while (true)
            {
                Thread.Sleep(every);
                try { Flush(http, server); } catch (Exception e) { Warn($"writeraw: {e.Message}"); } // drop the batch
            }
        }) { IsBackground = true, Name = "prioby-flush" }.Start();
        Console.Error.WriteLine($"prioby: sdk {Version} on, sending to {server}; hooks: none (the collector names .NET waits); memory: on");
    }

    static void Flush(HttpClient http, string server)
    {
        Dictionary<string, (List<string> Frames, long Bytes)> data;
        DateTime start, now = DateTime.UtcNow;
        lock (Lock) { data = alloc; start = since; alloc = new(); since = now; }
        if (data.Count == 0) return;
        var prof = Pprof(new[] { ("alloc_space", "bytes") }, ("space", "bytes"), data.Values.Select(v => (v.Frames, new[] { v.Bytes })), start, now - start);
        var body = JsonSerializer.Serialize(new { series = new[] { Series(Labels("prioby_memory"), prof) } });
        using var r = http.PostAsync(server + "/api/profiles/writeraw", new StringContent(body, Encoding.UTF8, "application/json")).GetAwaiter().GetResult();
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
