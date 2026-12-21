// Prioby SDK for .NET (L3, docs/sdk/spec.md). DOTNET_STARTUP_HOOKS=/path/Prioby.dll; does nothing unless
// PRIOBY_SDK_ENABLED=1. The runtime calls StartupHook.Initialize (global namespace) before Main.
using System.Reflection;
using System.Runtime.Loader;

internal class StartupHook
{
    public static void Initialize()
    {
        if (Environment.GetEnvironmentVariable("PRIOBY_SDK_ENABLED") != "1") return;
        try
        {
            // Prioby runs in its own load context with its dependencies from this folder: they are newer than the ones
            // .NET 8 and 9 ship (System.Text.Json 10), which the app's own context would refuse to load
            var self = typeof(StartupHook).Assembly.Location;
            new Context(Path.GetDirectoryName(self)!).LoadFromAssemblyPath(self).GetType("Prioby.Sdk")!.GetMethod("Start")!.Invoke(null, null);
        }
        catch (Exception e) { Console.Error.WriteLine($"prioby: not started: {(e as TargetInvocationException)?.InnerException?.Message ?? e.Message}"); } // never stop the app
    }

    class Context(string dir) : AssemblyLoadContext("prioby")
    {
        protected override Assembly? Load(AssemblyName name)
        {
            var p = Path.Combine(dir, name.Name + ".dll");
            return File.Exists(p) ? LoadFromAssemblyPath(p) : null; // null: the framework's copy
        }
    }
}
