using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Npgsql;

var app = WebApplication.CreateBuilder(args).Build();

app.MapGet("/cpu", () => new { score = Stats.Timed("ScoreOrders", Shop.ScoreOrders) });
app.MapPost("/memory", () => new { count = Stats.Timed("RenderCatalogRows", Shop.RenderCatalogRows) });
app.MapPost("/disk", () => { Stats.Timed("SaveReceiptSync", () => { Shop.SaveReceiptSync(); return 0; }); return new { saved = true }; });
app.MapGet("/db", async () => new { rows = await Stats.TimedAsync("ListProducts", Shop.ListProducts) });
app.MapGet("/net", async () => await Stats.TimedAsync("GetShippingQuote", Shop.GetShippingQuote));
app.MapGet("/db-sync", () => new { rows = Stats.Timed("ListProductsSync", Shop.ListProductsSync) });
app.MapGet("/net-sync", () => Stats.Timed("GetShippingQuoteSync", Shop.GetShippingQuoteSync));
app.MapGet("/stats", () => Stats.Snapshot());
app.MapPost("/stats/reset", () => { Stats.Reset(); return new { reset = true }; });
app.MapGet("/health", () => "ok");

app.Run("http://0.0.0.0:8080");

static class Shop
{
    // Calibrated in the container (Apple Silicon, min latency on a busy host): ~10 ms per call.
    const int CpuIterations = 4_400_000;
    const string Sql = "SELECT p.id, p.name, p.price_cents, p.stock, p.description FROM products p, (SELECT pg_sleep(0.03)) s ORDER BY p.id LIMIT 200";
    const string ShippingUrl = "http://tm-shipping:8080/quote?items=3";

    static readonly NpgsqlDataSource Db = NpgsqlDataSource.Create("Host=tm-db;Port=5432;Database=shop;Username=postgres;Password=shop");
    static readonly HttpClient Http = new();
    static readonly Queue<List<string>> CatalogCache = new();

    public static double ScoreOrders()
    {
        double s = 0;
        for (int i = 0; i < CpuIterations; i++) s += Math.Sqrt(i * 7.3) % 3;
        return s;
    }

    public static int RenderCatalogRows()
    {
        var rows = new List<string>(10_000);
        for (int i = 0; i < 10_000; i++)
            rows.Add($"{i},Product {i},variant-{i % 7},{100 + (i * 37) % 9900},A sturdy everyday item.");
        lock (CatalogCache)
        {
            CatalogCache.Enqueue(rows);
            while (CatalogCache.Count > 60) CatalogCache.Dequeue();
        }
        return rows.Count;
    }

    public static void SaveReceiptSync()
    {
        using var fs = new FileStream("/tmp/receipts.log", FileMode.Append, FileAccess.Write);
        fs.Write(Encoding.UTF8.GetBytes($"receipt {Stopwatch.GetTimestamp()}\n"));
        fs.Flush(flushToDisk: true); // fsync
    }

    public static async Task<int> ListProducts()
    {
        await using var cmd = Db.CreateCommand(Sql);
        await using var r = await cmd.ExecuteReaderAsync();
        int n = 0;
        while (await r.ReadAsync()) n++;
        return n;
    }

    public static int ListProductsSync()
    {
        using var cmd = Db.CreateCommand(Sql);
        using var r = cmd.ExecuteReader();
        int n = 0;
        while (r.Read()) n++;
        return n;
    }

    public static async Task<JsonElement> GetShippingQuote()
    {
        var body = await Http.GetStringAsync(ShippingUrl);
        return JsonDocument.Parse(body).RootElement;
    }

    public static JsonElement GetShippingQuoteSync()
    {
        using var resp = Http.Send(new HttpRequestMessage(HttpMethod.Get, ShippingUrl));
        resp.EnsureSuccessStatusCode();
        using var stream = resp.Content.ReadAsStream();
        return JsonDocument.Parse(stream).RootElement.Clone();
    }
}

static class Stats
{
    // name -> [calls, totalTicks]
    static readonly Dictionary<string, long[]> Data = new[]
    {
        "ScoreOrders", "RenderCatalogRows", "SaveReceiptSync", "ListProducts", "GetShippingQuote", "ListProductsSync", "GetShippingQuoteSync",
    }.ToDictionary(n => n, _ => new long[2]);

    static void Record(string name, long start)
    {
        var s = Data[name];
        Interlocked.Increment(ref s[0]);
        Interlocked.Add(ref s[1], Stopwatch.GetTimestamp() - start);
    }

    public static T Timed<T>(string name, Func<T> fn)
    {
        var t0 = Stopwatch.GetTimestamp();
        try { return fn(); } finally { Record(name, t0); }
    }

    public static async Task<T> TimedAsync<T>(string name, Func<Task<T>> fn)
    {
        var t0 = Stopwatch.GetTimestamp();
        try { return await fn(); } finally { Record(name, t0); }
    }

    public static Dictionary<string, object> Snapshot() => Data.ToDictionary(
        kv => kv.Key,
        kv => (object)new { calls = Interlocked.Read(ref kv.Value[0]), totalMs = Interlocked.Read(ref kv.Value[1]) * 1000.0 / Stopwatch.Frequency });

    public static void Reset()
    {
        foreach (var s in Data.Values) { Interlocked.Exchange(ref s[0], 0); Interlocked.Exchange(ref s[1], 0); }
    }
}
