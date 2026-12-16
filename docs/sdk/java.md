# Prioby SDK: Java

Names the method waiting on each `java.net.http.HttpClient.send` (`prioby_async`, kind `http`), and reports allocated memory by stack (`prioby_memory`, `alloc_space`). One class, no dependencies, no bytecode changes: everything comes from JFR inside the JVM. JDK 17 or newer.

```sh
sh sdk/java/build.sh   # builds sdk/java/build/prioby.jar in a JDK container and runs the self-check
PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 java -javaagent:/path/to/prioby.jar -jar app.jar
```

- Network: `HttpClient.send` parks the calling thread until the reply; the socket is read by HttpClient's own thread, so the collector sees only the app. JFR `jdk.ThreadPark` events under `HttpClientImpl.send` give the waiting method and the wait.
- Memory: JFR `jdk.ObjectAllocationSample` (throttled to 150 samples/s). This is the allocation rate, not live bytes.
- Not covered: `sendAsync` without a later wait on the same thread; database calls (JDBC waits in the calling thread, so the collector names it).
