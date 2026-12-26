// The app that run.sh starts with the SDK on, and for `shapes` without it too: check.dll self|shapes|busy|memory|broken|threads|job|server
using System.Diagnostics;
using System.IO.Compression;
using System.Net;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Loader;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

// an app may close its error output: the SDK must neither fail on it nor fall silent
var closed = new StringWriter();
closed.Dispose();
Console.SetError(closed);
var sdk = AppDomain.CurrentDomain.GetAssemblies().FirstOrDefault(a => AssemblyLoadContext.GetLoadContext(a)?.Name == "prioby" && a.GetName().Name == "Prioby.Sdk");
object Sdk(string type, string method, params object[] args) => sdk!.GetType(type)!.GetMethod(method)!.Invoke(null, args)!;
object? Inside(string field) => sdk!.GetType("Prioby.Sdk")!.GetField(field, BindingFlags.Static | BindingFlags.NonPublic)!.GetValue(null);
FieldInfo Local(string name) => ((Action)Inside("drain")!).Target!.GetType().GetField(name)!; // a variable of the SDK's Memory()
List<(string[] Frames, long[] Values)> Take() => (List<(string[], long[])>)Sdk("Prioby.Sdk+Count", "Take");
static int Priced(int n) => n * 2;
static void Big() { for (var i = 0; i < 90; i++) { var t = new Thread(() => { for (var n = 0; n < 256; n++) Shop.Job.Big(n, 8); }); t.Start(); t.Join(); } }

switch (args[0])
{
    case "self":
        Console.WriteLine($"the hook needs {string.Join(' ', AppDomain.CurrentDomain.GetAssemblies().First(a => a.GetName().Name == "Prioby").GetReferencedAssemblies().Select(r => r.Name))}");
        Sdk("Prioby.Sdk", "SelfCheck", args[1]);
        break;

    case "shapes": // what counted methods do and give back: the output must be the same with and without the SDK
        foreach (var (what, run) in new (string, Func<object?>)[]
        {
            ("1000 calls", () => Enumerable.Range(0, 1000).Sum(Priced)),
            ("a small one in a counted caller", () => Enumerable.Range(0, 10).Sum(Shop.Repo.Outer)),
            ("static constructor on first use", () => Shop.Late.Get()),
            ("handler", () => Shop.Late.Handler().Result),
            ("exception", () => { try { return Shop.Repo.Fails(); } catch (InvalidOperationException e) { return e.Message + Regex.Match(e.StackTrace!, @"Shop\.Repo\.Fails\(\)"); } }),
            ("lock", Shop.Repo.Locked),
            ("catch when", () => Shop.Repo.When(1) + Shop.Repo.When(2)),
            ("ref", () => { Shop.Repo.Cell() = 41; return Shop.Repo.Cell(); }),
            ("span", () => Shop.Repo.Slice("hello").ToString()),
            ("generic", () => Shop.Repo.Kind(1) + Shop.Repo.Kind("x")),
            ("interface", () => ((Shop.IRepo)new Shop.Repo()).Full() + ((Shop.IRepo)new Shop.Repo()).Own()),
            ("type by its name", () => Shop.Repo.ByName()?.FullName),
            ("calling assembly", Shop.Repo.Caller),
            ("current method", Shop.Repo.Current),
            ("the same task", () => ReferenceEquals(Shop.Repo.Same(), Shop.Repo.Never)),
            ("task", () => Shop.Repo.LoadAsync().Result),
            ("value task", () => Shop.Repo.GetAsync().AsTask().Result),
            ("value task that fails", () => { try { return Shop.Repo.Late().AsTask().Result; } catch (AggregateException e) { return e.InnerException!.Message; } }),
            ("plugin", () => Plugin.Run(out var context) + (Plugin.Gone(context) ? " unloaded" : " still there")),
        })
            Console.WriteLine($"{what}: {run()}");
        if (sdk == null) break;
        File.WriteAllLines("counts", Take().GroupBy(x => x.Frames[0], x => x.Values).OrderBy(x => x.Key, StringComparer.Ordinal)
            .Select(x => $"{x.Key} {x.Sum(v => v[1])}{(x.Key.Contains("Async") ? x.Sum(v => v[0]) is var ns && ns >= 29_000_000 ? ", 30 ms" : $", {ns} ns" : "")}"));
        break;

    case "busy": // the first counted call; millions of calls 40 methods deep, 3 of 4 from A, then 50 from C; a method that calls itself 8,000 times; one that gives every caller the same Task
        Shop.Busy.First();
        var made = 0L;
        void Rush(int depth, double seconds)
        {
            if (depth > 0) { Rush(depth - 1, seconds); return; }
            for (var t = Stopwatch.StartNew(); t.Elapsed.TotalSeconds < seconds; made += 4000, Thread.Sleep(1)) { for (var i = 0; i < 1000; i++) Shop.Busy.A(); for (var i = 0; i < 1000; i++) Shop.Busy.B(); }
        }
        static long Sum(List<(string[] Frames, long[] Values)> got, int what, string leaf, string under) => got.Where(x => x.Frames[0] == leaf && x.Frames.Contains(under)).Sum(x => x.Values[what]);
        Rush(40, 1.2);
        var burst = Take(); // the split between callers is rough in the first second
        Rush(40, 2);
        Thread.Sleep(1100);
        for (var i = 0; i < 50; i++, made++) Shop.Busy.C();
        var then = Take();
        var deep = Stopwatch.StartNew();
        var down = new Thread(() => Shop.Busy.Down(8000), 64 << 20);
        down.Start();
        down.Join();
        var took = deep.Elapsed.TotalSeconds;
        const string save = "Shop.Busy.Save";
        long all = Sum(burst, 1, save, save) + Sum(then, 1, save, save), fromA = 100 * Sum(then, 1, save, "Shop.Busy.A") / Sum(then, 1, save, save), fromC = Sum(then, 1, save, "Shop.Busy.C");
        long levels = Sum(Take(), 1, "Shop.Busy.Down", "Shop.Busy.Down"), first = Sum(burst, 0, "Shop.Busy.First", "Shop.Busy.First");
        var heap = GC.GetTotalMemory(true);
        for (var i = 0; i < 1_000_000; i++) _ = Shop.Host.Never();
        var grown = (GC.GetTotalMemory(true) - heap) / 1_000_000;
        Console.WriteLine($"{all} of {made} calls, {fromA}% of them from A and {fromC} from C; {levels} levels in {took:F2} s; the first call {first} ns; {grown} MB on a Task that never ends");
        if (all == made && made > 500_000 && fromA is > 60 and < 90 && fromC is > 30 and < 70 && levels == 8001 && took < 3 && first < 50_000 && grown < 30) Console.WriteLine("busy ok");
        break;

    case "memory": // 200 MB in small pieces, and 2.5 GB in big ones: 256 stacks on each of 90 threads, more than the SDK keeps before it begins again
        Shop.Job.Make(200);
        Big();
        long Bytes(string under) { lock (Inside("Lock")!) return ((Dictionary<string[], long>)Inside("alloc")!).Where(x => x.Key.Any(f => f.StartsWith(under))).Sum(x => x.Value) / 1_000_000; }
        for (var i = 0; i < 100 && Bytes("Shop.Job.Big") < 2500; i++) Thread.Sleep(100); // events arrive with a delay
        var stacks = ((Dictionary<string[], long>)Inside("alloc")!).Count;
        int threads = ((dynamic)Local("source").GetValue(((Action)Inside("drain")!).Target)!).TraceLog.Threads.Count;
        Console.WriteLine($"{Bytes("Shop.Job.Make")} MB and {Bytes("Shop.Job.Big")} MB, {Bytes("0x")} without a name, {Bytes("[")} without a stack; {stacks} stacks; {threads} threads kept");
        if (Bytes("Shop.Job.Make") is > 190 and < 210 && Bytes("Shop.Job.Big") is > 2500 and < 2600 && Bytes("0x") + Bytes("[") == 0 && stacks is > 256 and < 400 && threads < 50) Console.WriteLine("memory ok");
        break;

    case "broken": // the thread that reads the runtime's events fails, and .NET ends an app only when its last events are read
        Local("known").SetValue(((Action)Inside("drain")!).Target, null);
        Shop.Job.Make(200);
        break;

    case "threads": // one more than .NET up to 10 has room for
        var memory = ((Action)Inside("drain")!).Target!;
        Local("ended").SetValue(memory, 100_000);
        Big();
        Console.WriteLine(((Thread)Local("reader").GetValue(memory)!).Join(10_000) == Environment.Version.Major < 11 ? "threads ok" : "the session does not end, or for no reason");
        break;

    case "job": // ends at once: all of it must be in the upload at exit
        Shop.Job.Make(50);
        for (var i = 0; i < 7; i++) Shop.Job.Save();
        await Shop.Repo.LoadAsync();
        Console.WriteLine("job done");
        break;

    case "server": // a stand-in for Parca: prints each series with the methods in it. Under /slow it never answers
        var srv = new HttpListener();
        srv.Prefixes.Add("http://*:18080/");
        srv.Start();
        Console.WriteLine("listening");
        while (true)
        {
            var c = srv.GetContext();
            if (c.Request.Url!.AbsolutePath.StartsWith("/slow")) continue;
            foreach (var s in JsonDocument.Parse(c.Request.InputStream).RootElement.GetProperty("series").EnumerateArray())
            {
                using var z = new GZipStream(new MemoryStream(s.GetProperty("samples")[0].GetProperty("rawProfile").GetBytesFromBase64()), CompressionMode.Decompress);
                var labels = s.GetProperty("labels").GetProperty("labels").EnumerateArray().Select(l => $"{l.GetProperty("name")}={l.GetProperty("value")}").Where(l => !l.StartsWith("container_id="));
                Console.WriteLine($"{string.Join(' ', labels)} auth={c.Request.Headers["Authorization"]}: {string.Join(' ', Regex.Matches(new StreamReader(z, Encoding.Latin1).ReadToEnd(), @"Shop\.[\w.<>/]+").Select(m => m.Value))}");
            }
            c.Response.Close("{}"u8.ToArray(), true);
        }
}

static class Plugin
{
    [MethodImpl(MethodImplOptions.NoInlining)]
    public static string Run(out WeakReference context)
    {
        var c = new AssemblyLoadContext("plugin", isCollectible: true);
        context = new(c);
        var r = c.LoadFromAssemblyPath(typeof(Plugin).Assembly.Location).GetType("Shop.Repo")!.GetMethod("Kept")!.Invoke(null, null);
        c.Unload();
        return $"{r}";
    }
    public static bool Gone(WeakReference context)
    {
        for (var i = 0; i < 20 && context.IsAlive; i++) { GC.Collect(); GC.WaitForPendingFinalizers(); }
        return !context.IsAlive;
    }
}

namespace Shop
{
    static class Late
    {
        static readonly string v = Environment.CommandLine;
        public static bool Get() => v != "";
        public static readonly Func<Task<int>> Handler = async () => { await Task.Delay(1); return 3; };
    }
    interface IRepo { int Full(); int Own() => 7; }
    class Repo : IRepo
    {
        static int cell;
        public static readonly Task Never = new TaskCompletionSource().Task;
        static int Inner(int n) => n + 1;
        public static int Outer(int n) => Inner(n) * 2;
        public static int Fails() => throw new InvalidOperationException("boom ");
        [MethodImpl(MethodImplOptions.Synchronized)] public static object Locked() => Monitor.IsEntered(typeof(Repo));
        public static string When(int n) { try { throw new Exception("e" + n); } catch (Exception e) when (e.Message == "e1") { return "one "; } catch { return "other"; } }
        public static ref int Cell() => ref cell;
        public static ReadOnlySpan<char> Slice(string s) => s.AsSpan(1, 3);
        public static string Kind<T>(T t) => typeof(T).Name + t;
        int IRepo.Full() => 5;
        public static Type? ByName() => Type.GetType("Shop.Job");
        [MethodImpl(MethodImplOptions.NoInlining)] static string Who() => Assembly.GetCallingAssembly().GetName().Name!;
        public static object Caller() => Who();
        public static object Current() => MethodBase.GetCurrentMethod()!.Name;
        public static Task Same() => Never;
        public static async Task<int> LoadAsync() { await Task.Delay(30); return 4; }
        [AsyncMethodBuilder(typeof(PoolingAsyncValueTaskMethodBuilder<>))] public static async ValueTask<int> GetAsync() { await Task.Delay(30); return 6; } // awaited twice, it throws
        public static async ValueTask<int> Late() { await Task.Delay(1); throw new FormatException("late"); }
        public static int Kept() => 8;
    }
    static class Busy
    {
        static int x;
        [MethodImpl(MethodImplOptions.NoInlining)] public static void A() { Save(); Save(); Save(); x++; }
        [MethodImpl(MethodImplOptions.NoInlining)] public static void B() { Save(); x++; }
        [MethodImpl(MethodImplOptions.NoInlining)] public static void C() { Save(); x++; }
        static void Save() => x++;
        public static void First() => x++;
        public static void Down(int n) { if (n > 0) Down(n - 1); x++; }
    }
    static class Host // not in Busy: the first call there would make the Task
    {
        static readonly Task never = new TaskCompletionSource().Task;
        public static Task Never() => never;
    }
    static class Job
    {
        static object? sink;
        public static void Make(int mb) { for (var i = 0; i < mb * 500; i++) sink = new string('x', 989); } // 2,000 bytes each, in the framework's own code
        [MethodImpl(MethodImplOptions.NoInlining)] public static void Big(int n, int left) { if (left == 0) sink = GC.AllocateUninitializedArray<byte>(110_000); else if (n % 2 == 0) Big(n / 2, left - 1); else Odd(n / 2, left - 1); GC.KeepAlive(sink); }
        [MethodImpl(MethodImplOptions.NoInlining)] static void Odd(int n, int left) { Big(n, left); GC.KeepAlive(sink); }
        public static int Save() => 1;
    }
}
