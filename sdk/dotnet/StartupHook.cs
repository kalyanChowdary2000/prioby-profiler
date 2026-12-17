// Prioby SDK for .NET (L3, docs/sdk/spec.md). DOTNET_STARTUP_HOOKS=/path/Prioby.dll; does nothing unless
// PRIOBY_SDK_ENABLED=1. The runtime calls StartupHook.Initialize (global namespace) before Main.
using System.Reflection;
using System.Runtime.Loader;

internal class StartupHook
{
    public static void Initialize()
    {
        if (Environment.GetEnvironmentVariable("PRIOBY_SDK_ENABLED") != "1") return;
        // The app's deps.json does not list our dependencies: load them from this assembly's folder.
        var dir = Path.GetDirectoryName(typeof(StartupHook).Assembly.Location)!;
        AssemblyLoadContext.Default.Resolving += (ctx, name) =>
        {
            var p = Path.Combine(dir, name.Name + ".dll");
            return File.Exists(p) ? ctx.LoadFromAssemblyPath(p) : null;
        };
        try { Prioby.Sdk.Start(); }
        catch (Exception e) { Console.Error.WriteLine($"prioby: not started: {e.Message}"); } // never stop the app
    }
}
