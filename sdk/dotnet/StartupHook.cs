// Prioby SDK for .NET (L3, docs/sdk/spec.md). DOTNET_STARTUP_HOOKS=/path/Prioby.dll; does nothing unless
// PRIOBY_SDK_ENABLED=1. The runtime calls StartupHook.Initialize (global namespace) before Main, and a hook it cannot load
// ends the app. So this one refers to System.Private.CoreLib alone (Prioby.csproj): older runtimes and apps published
// trimmed, which lack the rest, get as far as a line that says so. The SDK itself is in the folder net8.0 beside it.
using System;
using System.IO;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Runtime.Loader;
using System.Text;

internal static class StartupHook
{
    // never stops the app: what a trimmed app lacks fails where it is used, and each step is compiled on its own, inside the try
    public static void Initialize()
    {
        try { if (Enabled()) Start(); }
        catch (Exception e) { try { Failed(e); } catch { } }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static bool Enabled()
    {
        var on = Environment.GetEnvironmentVariable("PRIOBY_SDK_ENABLED");
        if (on != null && on != "" && on != "0" && on != "1") Say("off: PRIOBY_SDK_ENABLED is " + on + ", want 1");
        return on == "1";
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static void Start()
    {
        if (Environment.Version.Major < 8) throw new Exception("this is .NET " + Environment.Version.ToString() + ", the SDK needs .NET 8 or newer");
        Load();
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static void Load()
    {
        var dir = Path.Combine(Path.GetDirectoryName(typeof(StartupHook).Assembly.Location)!, "net8.0");
        if (!Directory.Exists(dir)) throw new Exception(dir + " is missing: copy the SDK's whole folder");
        // own load context (SDK and its dependencies, from its folder): on .NET 8 and 9 the framework's System.Text.Json is
        // older than the one TraceEvent needs and would win in the default context, and an app's own TraceEvent would clash
        new Context(dir).LoadFromAssemblyPath(Path.Combine(dir, "Prioby.Sdk.dll")).GetType("Prioby.Sdk")!.GetMethod("Start")!.Invoke(null, null);
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static void Failed(Exception e)
    {
        e = e.InnerException ?? e;
        Say("not started: " + e.Message + (e is IOException || e is TypeLoadException || e is MissingMemberException ? " The SDK's folder is not complete, or the app was published trimmed (PublishTrimmed) and lacks parts of .NET." : ""));
    }

    // not Console.Error, which a trimmed app may lack
    [MethodImpl(MethodImplOptions.NoInlining)]
    static unsafe void Say(string m)
    {
        var b = Encoding.UTF8.GetBytes("prioby: " + m + "\n");
        fixed (byte* p = b) write(2, p, b.Length);
    }

    [DllImport("libc")]
    static extern unsafe nint write(int fd, byte* b, nint n);

    sealed class Context : AssemblyLoadContext
    {
        readonly string dir;
        public Context(string dir) : base("prioby") => this.dir = dir;
        // the SDK's own copy first; null: the framework's
        protected override Assembly? Load(AssemblyName n) => Path.Combine(dir, n.Name + ".dll") is var f && File.Exists(f) ? LoadFromAssemblyPath(f) : null;
    }
}
