# tm-java notes

Start: `docker compose -f apps/java/compose.yml up -d --build` (from the lab folder). Host port 9101.
Wall-clock mode: `JAVA_EVENT=wall docker compose -f apps/java/compose.yml up -d`.

## Stack and versions
- JDK: Eclipse Temurin 21.0.13.1 (`eclipse-temurin:21-jre`, linux/arm64); built with `maven:3.9-eclipse-temurin-21`.
- HTTP server: JDK `com.sun.net.httpserver.HttpServer`, fixed pool of 16 threads.
- DB: PostgreSQL JDBC 42.7.15, blocking, one connection per worker thread (ThreadLocal).
- Network: `java.net.http.HttpClient.send` (blocking). JSON: Jackson databind 2.23.1.
- Pyroscope Java agent **2.9.2** (latest release at build time; `ADD .../releases/latest/download/pyroscope.jar`, read back from the jar's `Implementation-Version`). Bundles async-profiler (`libasyncProfiler-linux-arm64.so`).
- Agent env: `PYROSCOPE_FORMAT=jfr`, `PYROSCOPE_PROFILER_EVENT=${JAVA_EVENT:-itimer}`, `PYROSCOPE_PROFILER_ALLOC=512k`, `PYROSCOPE_PROFILER_LOCK=1ms`, `PYROSCOPE_UPLOAD_INTERVAL=10s`. The agent log confirms `profilingEvent=ITIMER ... uploadInterval=PT10S, format=JFR`.

## Functions (camelCase, class `App`)
`scoreOrders` (/cpu), `renderCatalogRows` (/memory), `saveReceiptSync` (/disk), `listProducts` (/db), `getShippingQuote` (/net).
`scoreOrders` runs 4,000,000 iterations. That measured about 10 to 10.5 ms per call (fastest /cpu latency minus about 1 ms of HTTP overhead). The host was busy with other lab containers (load average about 12 on 15 CPUs), so `/stats` averages under concurrent load come out higher (about 12 to 24 ms).

## Profile types Pyroscope received for `tm-java`
Queried with `LabelValues(__profile_type__)` and matcher `{service_name="tm-java"}`.

Default (`itimer`):
- `process_cpu:cpu:nanoseconds:cpu:nanoseconds`
- `memory:alloc_in_new_tlab_bytes:bytes:space:bytes`
- `memory:alloc_in_new_tlab_objects:count:space:bytes`
- `mutex:contentions:count:mutex:count`
- `mutex:delay:nanoseconds:mutex:count`
- `block:contentions:count:block:count`
- `block:delay:nanoseconds:block:count`

With `JAVA_EVENT=wall` (tested briefly, then switched back to itimer), this type also arrived:
- `wall:wall:nanoseconds:wall:nanoseconds`

Spot check (CPU flame graph, self time): `App.scoreOrders` is the top frame, and alloc bytes are dominated by `App.renderCatalogRows`.

## Problems / deviations
- Nothing failed. The JVM prints the harmless warning `OpenJDK 64-Bit Server VM warning: Sharing is only supported for boot loader classes because bootstrap classpath has been appended`, caused by the agent injecting classes into the bootstrap classpath.
- The `/stats` JSON key order inside each entry is not fixed (`Map.of`). The values are correct.
