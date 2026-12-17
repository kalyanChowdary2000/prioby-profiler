# Prioby SDK: Java

Names the method waiting on each `java.net.http.HttpClient.send` (`prioby_async`, kind `http`), and reports allocated memory by stack (`prioby_memory`, `alloc_space`). One jar, no dependencies, no bytecode changes: everything comes from JDK Flight Recorder (JFR) inside the JVM. JDK 17 or newer, with the `jdk.jfr` module. Settings, memory and cost for all languages: [README](README.md).

## Build

```sh
sh sdk/java/build.sh   # builds sdk/java/build/prioby.jar in a JDK container and runs the self-checks
```

## Turn it on

Add `-javaagent:/opt/prioby/prioby.jar` to the JVM options. Always also set `PRIOBY_SDK_ENABLED=1` and `PRIOBY_SERVER` (it must be reachable from the app: [README](README.md#reaching-the-parca-server)).

| How the app starts | With the SDK |
|---|---|
| `java -jar app.jar` (Spring Boot fat jar too) | `java -javaagent:/opt/prioby/prioby.jar -jar app.jar` |
| A start script, container entrypoint or app server you cannot edit | `JAVA_TOOL_OPTIONS="-javaagent:/opt/prioby/prioby.jar"` in the environment. The JVM prints `Picked up JAVA_TOOL_OPTIONS: …`; every JVM started with it loads the SDK (build tools too) |
| Spring Boot with Maven | `mvn spring-boot:run -Dspring-boot.run.jvmArguments="-javaagent:/opt/prioby/prioby.jar"` |

Dockerfile:

```dockerfile
COPY sdk/java/build/prioby.jar /opt/prioby/prioby.jar
ENV JAVA_TOOL_OPTIONS="-javaagent:/opt/prioby/prioby.jar" \
    PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 PRIOBY_SERVICE=shop
CMD ["java", "-jar", "/app/app.jar"]
```

Look for this line in the app's log:

```
prioby: sdk 0.1.0 on, sending to http://parca:7070; hooks: HttpClient.send; memory: on
```

A Java runtime built without the `jdk.jfr` module (some `jlink` images) prints `prioby: not started: java.lang.NoClassDefFoundError: jdk/jfr/…` and the app runs on without the SDK.

## What it covers

| What | How | Kind |
|---|---|---|
| `java.net.http.HttpClient.send` | JFR `jdk.ThreadPark` events (waits over 1 ms) whose stack holds `HttpClientImpl.send`: the calling thread parks until the reply, while HttpClient's own thread reads the socket, so the collector sees only the app | `http` |

- Not covered: `sendAsync` without a later wait on the same thread; database calls (JDBC waits in the calling thread, so the collector names it).
- Tested in the lab with JDK 21 (`eclipse-temurin`).

## Memory

JFR `jdk.ObjectAllocationSample`, at most 150 samples a second. This is the allocation rate (bytes allocated), not live bytes.

## Self-check

`sh sdk/java/build.sh` runs the encoder check, then runs the self-check program as an app with the SDK on: against an unreachable server, and on a JVM without the `jdk.jfr` module. Both must run to the end and exit.
