# Prioby SDK: Java

Names the method waiting on each `java.net.http.HttpClient.send` (`prioby_async`, kind `http`) and each JDBC query (kind `db`), reports allocated memory by stack (`prioby_memory`, `alloc_space`), and, if you ask, counts calls of your own methods exactly (`prioby_calls`, Java 25+). One jar, no dependencies; the data comes from JDK Flight Recorder (JFR) inside the JVM. JDK 17 or newer, with the `jdk.jfr` module. On Java 25 and newer the SDK also changes the bytecode of JDBC `execute*` methods as their classes load, so every query is timed (below). Settings, memory and cost for all languages: [README](README.md).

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
prioby: sdk 1.1.0 on, sending to http://parca:7070; hooks: HttpClient.send, JDBC; memory: on
```

With `PRIOBY_COUNT` (Java 25+) the hooks end with `, count Repo.save priced`.

A Java runtime built without the `jdk.jfr` module (some `jlink` images) prints `prioby: not started: java.lang.NoClassDefFoundError: jdk/jfr/…` and the app runs on without the SDK.

## What it covers

| What | How | Kind |
|---|---|---|
| `java.net.http.HttpClient.send` | JFR `jdk.ThreadPark` events (waits over 1 ms) whose stack holds `HttpClientImpl.send`: the calling thread parks until the reply, while HttpClient's own thread reads the socket, so the collector sees only the app | `http` |
| JDBC, Java 25+: `execute`, `executeQuery`, `executeUpdate`, `executeLargeUpdate`, `executeBatch`, `executeLargeBatch` of any class that implements `java.sql.Statement` (the driver's `PreparedStatement` and `CallableStatement`, pool proxies such as HikariCP's) | Each such class is changed as it loads (the JDK's own `java.lang.classfile`): the method's body moves to a private method and the method becomes a wrapper that times every call, however short, as a JFR event with the caller's stack. A statement that calls another (a pool proxy calling the driver) is counted once | `db`, with `operation` |
| JDBC, Java 17 to 24 | JFR `jdk.SocketRead` events (reads over 1 ms) whose stack holds an `execute*` method of a class that implements `java.sql.Statement`: the driver reads the reply in the calling thread, as PostgreSQL's and MySQL's do | `db` |

- `operation` (Java 25+): `SELECT orders`, the statement's first word and the table after `FROM`, `INTO` or `UPDATE`, never values, as in Node and Python. A `PreparedStatement` gets the SQL it was prepared with (`Connection.prepareStatement` and `prepareCall` are wrapped too). The first 50 different operations in a process get their own label, later ones `other`.
- Why Java 17 to 24 is approximate: JFR does not see the SQL, and its socket events have a 1 ms threshold, so `calls` there are the reads that waited 1 ms or more (about the number of queries that took 1 ms or more); faster ones are not seen and there is no `operation`. Changing bytecode without a dependency needs `java.lang.classfile`, final in Java 25.
- The collector also names blocking JDBC waits (per port, `prioby_net`); the SDK adds them as `prioby_async` under the calling method.
- Not covered: `sendAsync` without a later wait on the same thread.
- Tested with the PostgreSQL driver 42.7.4 against PostgreSQL 16: on Java 25, 45 `SELECT orders` and 30 `INSERT orders` (a `PreparedStatement`) gave exactly 45 and 30 calls under the calling method; on Java 21 the same run gave 66 reads of 1 ms or more for 76 queries.

## Count calls of your methods

```sh
PRIOBY_COUNT=priced,Repo.save java -javaagent:/opt/prioby/prioby.jar -jar app.jar
```

Java 25 or newer. Sends `prioby_calls` with `calls` (exact count) and `call_time` (nanoseconds from the call until it returns or throws), per stack: the method is the leaf, its callers above it.

- A name is a method name (`save`: every method of that name), a class and method (`Repo.save`, the class's simple name, nested classes too) or a full name (`com.shop.Repo.save`).
- How: JFR's `jdk.MethodTrace` event (JEP 520) with a filter naming the methods; the JVM instruments only those. Methods inlined by the JIT are still counted. The SDK waits for JFR to start (1 to 3 s) before `main` runs, so no call is missed.
- Java 17 to 24 print `prioby: PRIOBY_COUNT needs Java 25 or newer` and count nothing.

## Memory

JFR `jdk.ObjectAllocationSample`, at most 150 samples a second. This is the allocation rate (bytes allocated), not live bytes.

## Self-check

`sh sdk/java/build.sh` runs the encoder and `operation` checks, then runs the self-check program as an app with the SDK on, on Java 25 and on Java 21: against an unreachable server; with a `java.sql.Statement` whose `execute` of `SELECT * FROM orders` waits 30 ms on a local socket (three calls must be recorded as `db` under the calling method), and on Java 25 also 100 instant `UPDATE carts`, 2 `INSERT items` through `prepareStatement` and 60 different tables (50 labels and `other`), each counted exactly; with `PRIOBY_COUNT` (Java 25: 1005 calls of a static method, a slow one, one that throws and a nested class's method; Java 21: the message); and on a JVM without the `jdk.jfr` module. All must run to the end and exit.
