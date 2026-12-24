#!/bin/sh
# Builds build/prioby.jar (no dependencies) in a JDK container and runs the self-checks: sh sdk/java/build.sh
# Agent runs on Java 17+; Jdbc and Http (java.lang.classfile) are built for Java 25 and loaded only there; HttpAsm
# (the JDK's internal ASM, Java 17-24 only) is built by a JDK 17 javac, as --release cannot reach internal packages.
set -e
cd "$(dirname "$0")"
docker run --rm --cpus=1 -v "$PWD:/w" -w /w eclipse-temurin:17-jdk sh -c '
  rm -rf build && mkdir -p build/classes/META-INF &&
  javac --add-exports java.base/jdk.internal.org.objectweb.asm=ALL-UNNAMED -d build/classes src/prioby/Agent.java src/prioby/HttpAsm.java'
docker run --rm --cpus=1 -v "$PWD:/w" -w /w eclipse-temurin:25-jdk sh -c '
  javac --release 25 -cp build/classes -d build/classes src/prioby/Jdbc.java src/prioby/Http.java &&
  cp LICENSE build/classes/META-INF/LICENSE &&
  printf "Premain-Class: prioby.Agent\nImplementation-Title: prioby\nImplementation-Version: 1.2.1\n" > build/MANIFEST.MF &&
  jar --create --file build/prioby.jar --manifest build/MANIFEST.MF -C build/classes . &&
  java -cp build/prioby.jar prioby.Agent'
# the app with the SDK on, on Java 25 (JDBC and sendAsync wrapped, PRIOBY_COUNT), and Java 21 and 17 (sendAsync wrapped
# with ASM, JDBC from jdk.SocketRead, no counts)
for jdk in 25 21 17; do
docker run --rm --cpus=1 -v "$PWD:/w" -w /w -e JDK=$jdk eclipse-temurin:$jdk-jdk sh -c '
  export PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://127.0.0.1:1 PRIOBY_FLUSH=0.3 &&
  if [ $JDK = 25 ]; then hooks="HttpClient.send, HttpClient.sendAsync, JDBC"; else hooks="HttpClient.send, HttpClient.sendAsync, JDBC (reads over 1 ms)"; fi &&
  # forced failures, the app must still run: unreachable server (given as host:port/, and PRIOBY_FLUSH with a unit);
  # an unreadable PRIOBY_FLUSH (10 s); a JVM without the jdk.jfr module
  PRIOBY_SERVER=127.0.0.1:1/ PRIOBY_FLUSH=0.3s java -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent 2>build/err1 | grep -q "self-check ok" &&
  grep -q "^prioby: sdk 1.2.1 on, sending to http://127.0.0.1:1; hooks: $hooks; memory: on" build/err1 && grep -q "^prioby: flush: " build/err1 &&
  ! grep -q PRIOBY_FLUSH build/err1 &&
  PRIOBY_FLUSH=x java -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent 2>build/err1 | grep -q "self-check ok" &&
  grep -q "^prioby: PRIOBY_FLUSH=x is not seconds between 0 and 86400: using 10" build/err1 && grep -q "^prioby: sdk 1.2.1 on" build/err1 &&
  # JDBC: Statements called from loadOrders are timed as kind db under it (Java 25: every call, with its operation);
  # HttpClient: send under fetchOne, and sendAsync under fetchQuotes; memory under fill. PRIOBY_FLUSH=60:
  # only the upload at exit is tried (it fails: unreachable server)
  PRIOBY_FLUSH=60 java -Dprioby.check.jdbc -Dprioby.check.http -Dprioby.check.memory -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent >build/out1 2>build/err1 &&
  grep -q "jdbc ok" build/out1 && grep -q "http ok" build/out1 && grep -q "memory ok" build/out1 && grep -q "^prioby: flush: " build/err1 &&
  if [ $JDK = 25 ]; then
    PRIOBY_FLUSH=60 PRIOBY_MEMORY=0 PRIOBY_COUNT="priced,slow, fails,Repo.save,nothere" java -Dprioby.check.count -Dprioby.check.memory -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent >build/out1 2>build/err1 &&
    grep -q "count ok" build/out1 && grep -q "memory off ok" build/out1 &&
    grep -q "hooks: $hooks, count Repo.save fails nothere priced slow; memory: off (PRIOBY_MEMORY=0)" build/err1
  else
    PRIOBY_COUNT=priced PRIOBY_MEMORY=0 java -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent 2>build/err1 | grep -q "self-check ok" &&
    grep -q "^prioby: PRIOBY_COUNT needs Java 25 or newer" build/err1 && grep -q "hooks: $hooks; memory: off (PRIOBY_MEMORY=0)" build/err1
  fi &&
  # a jlink-like JVM: JFR but no java.sql or java.net.http, so no hooks; then one without jdk.jfr
  java --limit-modules java.base,java.instrument,jdk.jfr -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent 2>build/err2 | grep -q "self-check ok" &&
  grep -q "^prioby: sdk 1.2.1 on, sending to http://127.0.0.1:1; hooks: none; memory: on" build/err2 &&
  java --limit-modules java.base,java.instrument -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent 2>build/err2 | grep -q "self-check ok" &&
  grep -q "^prioby: not started: java.lang.NoClassDefFoundError: jdk/jfr" build/err2 &&
  rm build/out1 build/err1 build/err2 && echo "forced failures ok (java $JDK)"' || { cat build/out1 build/err1 build/err2 2>/dev/null; exit 1; }
done
