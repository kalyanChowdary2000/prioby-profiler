FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src
COPY TmDotnet.csproj .
RUN dotnet restore
COPY Program.cs .
RUN dotnet publish -c Release -o /out --no-restore
# Pyroscope .NET profiler, glibc arm64 build (the host is Apple Silicon).
ARG PYROSCOPE_DOTNET_VERSION=1.6.3
RUN mkdir /pyroscope && curl -fsSL https://github.com/grafana/pyroscope-dotnet/releases/download/pyroscope-${PYROSCOPE_DOTNET_VERSION}/pyroscope.${PYROSCOPE_DOTNET_VERSION}-glibc-aarch64.tar.gz | tar xz -C /pyroscope

FROM mcr.microsoft.com/dotnet/aspnet:10.0
COPY --from=build /pyroscope /dotnet
COPY --from=build /out /app
WORKDIR /app
# CLR profiler hookup, per Grafana's Linux instructions. The wrapper is named x64 in the aarch64 tarball too.
ENV CORECLR_ENABLE_PROFILING=1 \
    CORECLR_PROFILER={BD1A650D-AC5D-4896-B64F-D6FA25D6B26A} \
    CORECLR_PROFILER_PATH=/dotnet/Pyroscope.Profiler.Native.so \
    LD_PRELOAD=/dotnet/Pyroscope.Linux.ApiWrapper.x64.so \
    LD_LIBRARY_PATH=/dotnet
ENTRYPOINT ["dotnet", "TmDotnet.dll"]
