# Prioby SDK: Java

Shows which of your methods waits for each database query (JDBC) and each HTTP call (`java.net.http.HttpClient`), how often and how long, and which code allocates memory. If you ask, it also counts the calls of your own methods. One jar for Java 17 and newer, no dependencies, no change to your code. Settings for all languages: [README](README.md).

## 1. Get the jar

On a machine with Docker, in this repository (the copy belongs next to your Dockerfile):

```sh
sh sdk/java/build.sh
cp sdk/java/build/prioby.jar /path/to/your/app/
```

The script says when the jar is ready. The rest of its time (a few minutes) are checks on Java 25, 21 and 17; the first time it also pulls four Java images.

From a registry, once the release workflow has published it: the same jar is `io.github.kalyanchowdary2000:prioby:1.4.1` on Maven Central, for example `mvn dependency:copy -Dartifact=io.github.kalyanchowdary2000:prioby:1.4.1 -DoutputDirectory=/opt/prioby` (it is saved as `prioby-1.4.1.jar`). It is an agent, not a library: do not add it to the app's dependencies.

## 2. Turn it on

In a Dockerfile, add these lines before the `CMD` or `ENTRYPOINT`, which stays as it is:

```dockerfile
COPY prioby.jar /opt/prioby/prioby.jar
ENV JAVA_TOOL_OPTIONS="-javaagent:/opt/prioby/prioby.jar" \
    PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 PRIOBY_SERVICE=shop
```

`PRIOBY_SERVER` is the Parca server and must be reachable from the app: [README](README.md#reaching-the-parca-server). `PRIOBY_SERVICE` is your name for the app.

If you set `JAVA_TOOL_OPTIONS` already, in the image, a Compose file or Kubernetes, add `-javaagent:/opt/prioby/prioby.jar` to that value: the last place that sets it replaces the others.

Your image is built without a Dockerfile (Spring Boot's `build-image`, Jib)? Write one that has only `FROM your-image` and these lines: it starts as before.

Without an image, set the same three `PRIOBY_` variables and add the jar to the JVM's options:

| How the app starts | With the SDK |
|---|---|
| `java -jar app.jar` | `java -javaagent:/opt/prioby/prioby.jar -jar app.jar` |
| Spring Boot with Maven | `mvn spring-boot:run -Dspring-boot.run.jvmArguments="-javaagent:/opt/prioby/prioby.jar"` |
| A script or server you cannot edit | `JAVA_TOOL_OPTIONS="-javaagent:/opt/prioby/prioby.jar"` in its environment. Every JVM that sees it loads the SDK, build tools too |

## 3. Look at the log

The app's error output has this line at the start:

```
prioby: sdk 1.4.1 on, sending to http://parca:7070; hooks: HttpClient, JDBC; memory: on
```

About 20 seconds later the calls are on the Prioby page: on the app's own page, and for all apps with an SDK at `/#/sdk`. While all is well the SDK writes nothing more. Otherwise:

| The log says | What it means |
|---|---|
| nothing from `prioby:` | The JVM did not get the option. With `JAVA_TOOL_OPTIONS` it prints `Picked up JAVA_TOOL_OPTIONS: …`: is the jar in that line, or has another place that sets it replaced yours? |
| `Error opening zip file or JAR manifest missing`, and the app does not start | The jar is not at that path, or the app's user may not read it, and Java itself refuses to start. So keep `JAVA_TOOL_OPTIONS` in the Dockerfile, next to the `COPY`, not in settings that other images share |
| `the SDK is loaded but off: PRIOBY_SDK_ENABLED=1 turns it on` | Set it. `PRIOBY_SDK_ENABLED=0` switches the SDK off without this line |
| `not started: …` | The rest of the line says why: Java older than 17, an address or a token it cannot use. The app runs without the SDK |
| `writeraw: no host …`, `… Connection refused`, `no answer from … in 10 s` | The app does not reach the server in `PRIOBY_SERVER` |
| `writeraw: … is not Parca …`, `… moved to …` | Something else answers at that address, for example a login page |
| `writeraw: 401 from … (is PRIOBY_TOKEN right?)` | The proxy in front of Parca wants a login: `PRIOBY_TOKEN`, or `https://name:password@host` in `PRIOBY_SERVER` |
| `writeraw: … this Java does not trust its certificate …` | [HTTPS with a private CA](#https-with-a-private-ca) |
| `memory: paused …` or `memory: off …` | [Memory](#memory). Calls are still timed |
| `PRIOBY_COUNT: …` | [Count calls of your methods](#count-calls-of-your-methods) |

The SDK never ends, blocks or changes the app: what fails is said once a minute at most, and that part of the data is missing. It writes no password and no token to the log.

## What it times

| | Calls | `kind` |
|---|---|---|
| JDBC, any driver and any pool | `execute`, `executeQuery`, `executeUpdate`, `executeBatch` and their `Large` forms; `commit`, `rollback`, `setAutoCommit`; `getConnection` | `db` |
| `java.net.http.HttpClient` | `send`, until the reply is there; `sendAsync`, until its `CompletableFuture` is done: the reply, an error or a cancel | `http` |

- **Every call counts**, however short, on virtual threads too, and one that fails as well. A pool's statement that calls the driver's is one query, a batch is one call.
- **`operation`** is the first word of the statement and its table, `SELECT orders`, never a value ([the rule](spec.md#5-labels)). A `PreparedStatement` has the one of its SQL. `COMMIT`, `ROLLBACK` and `SET` (`setAutoCommit`: Spring calls it around every transaction, and some drivers ask the server each time) stand for the calls of a `Connection`. The first 50 different ones in a process get their own label, later ones are `other`.
- **`getConnection`** is the time to get a connection, from a pool or a new one: microseconds while the pool has a free one. When one of your functions waits long for it, all are in use: give them back sooner, or make the pool larger.
- **Functions** have the names that they have in the CPU data, `long com.shop.OrderRepository.countFor(java.lang.String)`, so one function is one row on the page. With `@Transactional`, Spring gets the connection and commits in its proxy around your method: look at `OrderService$$SpringCGLIB$$0.place`, not `OrderService.place`. In a Kotlin coroutine, `Repo$load$2.invokeSuspend` is code in `Repo.load`.
- **Spring:** `RestClient`, and a `RestTemplate` from `RestTemplateBuilder`, use `HttpClient` when no other HTTP client is on the class path (Spring Boot 3.4 and newer). `new RestTemplate()` uses `HttpURLConnection`, which the SDK does not time.

**Not timed:** rows that a driver fetches later, in `ResultSet.next()`; `prepareStatement`, which few drivers send to the server; and all other clients. Those are the collector's (`prioby_net`): it names your function when the client waits in the calling platform thread (`HttpURLConnection`, Apache HttpClient, OkHttp, Jedis, MongoDB's sync driver), and shows the app and the port when the client has threads of its own (`WebClient`, gRPC, R2DBC, Lettuce). Once calls overlap on the one connection that Lettuce shares, the collector [lists it as not timed](../numbers.md#what-is-not-timed). A GraalVM native image loads no agent.

## Count calls of your methods

```sh
PRIOBY_COUNT=OrderService.priced,Repo.save
```

Sends `prioby_calls`: how often each method was called, and the time from the call until it returned or threw, with its callers. A method that returns a `CompletableFuture` is timed until that is done; other asynchronous types until they are returned.

- `Repo.save` is the method of every class with that name, nested ones too; `com.shop.Repo.save` of one class; `save` of all classes. Overloaded methods are all counted, each under its own signature. The names are those of a stack trace: in Kotlin, `ShopKt.order` is a function outside a class.
- A minute after the start, or at the end, the log names those that no class had: `PRIOBY_COUNT: no class loaded so far has Repo.svae`.
- Methods of the JDK, constructors and `native` methods cannot be counted, nor can Kotlin's `suspend` functions, which return whenever they wait: the log says `… is not counted`. `… is not timed: it is too long` names a method that Java would no longer compile with the two calls in it.
- At most 10,000 methods are counted, which only an app that makes classes while it runs should reach; the log then says so.
- While about 100,000 calls of one method wait for their `CompletableFuture`, its further calls are not counted; the log says so. That is for a method that gives every caller the same one, which never ends.
- One call costs about 0.04 µs. That is nothing for a method that takes 10 µs, and doubles the time of one that only adds two numbers.

## Memory

Bytes allocated by each stack (the allocation rate), not what is still alive, from Java's own Flight Recorder (JFR), which takes at most 150 samples a second. The totals came within 0.2% of what a test app allocated; one window of 10 s can be off by up to 10%. `PRIOBY_MEMORY=0` turns it off.

- It starts 3 seconds after the JVM, and the last seconds before the end are missing.
- While your app or `jcmd` runs a JFR recording of its own, the SDK's is off, so that yours has only your settings: `memory: paused while the app runs a JFR recording of its own`, later `on again`.
- The samples pass through a file of about 0.2 MB in the temp folder. Without 32 MB of free space there, or on a read-only file system, the log says `memory: paused: …`. For a read-only root, mount a `tmpfs` on `/tmp`.
- OpenJ9 (IBM Semeru) has no Flight Recorder: the log says `memory: off: …`.

## Faster starts: CDS and AOT caches

- **Java 25 and newer, AOT cache:** make the cache with the same `-javaagent` option. With the `ENV` lines above the `RUN java -XX:AOTCacheOutput=…` in the Dockerfile that is so. In the run that makes the cache the SDK stays off and says so. Java refuses a cache made without the option (`[error][aot] Mismatched values for property jdk.module.addmods`), and the app starts as if there were none.
- In `PRIOBY_COUNT`, name the class too: `Repo.save`. In the classes of the cache, `save` alone is not found.
- **Java 17 to 24, CDS archive:** make it without the agent, and start with it.

## HTTPS with a private CA

The SDK checks the certificate of `PRIOBY_SERVER=https://…` against Java's trust store. For a private CA (the secure Parca set-up's own, for example), add it in the image:

```dockerfile
COPY ca.pem /tmp/ca.pem
RUN keytool -importcert -cacerts -noprompt -storepass changeit -alias prioby-ca -file /tmp/ca.pem
```

`-Djavax.net.ssl.trustStore=…` works too, but replaces Java's list for the whole app.

## Good to know

- **How it works:** the SDK puts two calls into these methods as their classes load. The classes keep their members, annotations and declared exceptions, so Spring's proxies and `@Transactional` work as before. It changes no setting of the JVM and no default of the app (time zone, trust store, HTTP settings).
- **Tested on** Eclipse Temurin 17, 21 and 25 (21 on Alpine too), OpenJDK 27 and IBM Semeru 21, on arm64; it has no native code. With Spring Boot 3.5 and Quarkus 3.40 on virtual threads, Tomcat 10.1, WildFly 42, HikariCP, PostgreSQL, H2, and MySQL with its own and MariaDB's driver, where the counts are those of the server's log. Kotlin 2.5 with coroutines too.
- **Other agents:** it runs beside OpenTelemetry's Java agent (tested with 2.34.0, named before or after it): the same calls, the same spans.
- **At exit** (end of `main`, `System.exit`, `SIGTERM`) it sends what it still has, in 2 seconds at most, also when the server does not answer. A job that ends at once keeps its data. `SIGKILL` leaves no time.
- **It connects directly** to `PRIOBY_SERVER`, not through a proxy named in `https.proxyHost`.
- **Which function:** the counts and times of an operation are exact. The SDK takes the stacks of up to 100 calls a second in a process; when there are more, it shares the exact totals out by the stacks it took, and the split between functions is an estimate.

## Cost

Measured with and without the SDK in turns, on a Mac with Java 21 and 27; the last two rows in a container with 1 CPU and Java 25, a Spring Boot app with JPA and PostgreSQL:

| | Without | With the SDK |
|---|---|---|
| CPU of one JDBC query, in-memory H2 | 0.29 to 0.34 µs | +0.08 to 0.1 µs |
| CPU of one counted call | | 0.04 µs |
| 2,000 queries a second with stacks of 100 frames, CPU of one core | 0.6% | 1.2%, with memory 1.5 to 2.3% |
| Start of an empty program | 41 to 44 ms | +43 ms |
| Start of the Spring Boot app, median of 17 | 7.5 s | 7.5 s |
| Memory of its process, median of 3, with a fixed heap | 383 MB | +6 MB, with memory +21 MB |

## Self-check

`sh sdk/java/build.sh` checks the rules for names and labels against the examples of all SDKs (`sdk/testdata`), then runs a small app with the SDK in a JVM of its own for each of 21 cases, on Java 25, 21 and 17, against a stand-in for Parca that reads what arrives: known numbers of calls, a short job, servers that are silent, moved or wrong, an app that must not notice the agent. On Java 11 the app must start without the SDK and say why.
