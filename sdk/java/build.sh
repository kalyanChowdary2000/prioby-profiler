#!/bin/sh
# Builds build/prioby.jar (no dependencies) in a JDK container and runs the self-checks: sh sdk/java/build.sh
# Agent runs on Java 17+; Jdbc (java.lang.classfile) is built for Java 25 and loaded only there.
set -e
cd "$(dirname "$0")"
docker run --rm -v "$PWD:/w" -w /w eclipse-temurin:25-jdk sh -c '
  rm -rf build && mkdir -p build/classes/META-INF &&
  javac --release 17 -d build/classes src/prioby/Agent.java &&
  javac --release 25 -cp build/classes -d build/classes src/prioby/Jdbc.java &&
  cp LICENSE build/classes/META-INF/LICENSE &&
  printf "Premain-Class: prioby.Agent\nImplementation-Title: prioby\nImplementation-Version: 0.1.0\n" > build/MANIFEST.MF &&
  jar --create --file build/prioby.jar --manifest build/MANIFEST.MF -C build/classes . &&
  java -cp build/prioby.jar prioby.Agent'
# the app with the SDK on, on Java 25 (JDBC wrapped, PRIOBY_COUNT) and Java 21 (JDBC from jdk.SocketRead, no counts)
for jdk in 25 21; do
docker run --rm -v "$PWD:/w" -w /w -e JDK=$jdk eclipse-temurin:$jdk-jdk sh -c '
  export PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://127.0.0.1:1 PRIOBY_FLUSH=0.3 &&
  # forced failures, the app must still run: unreachable server; a JVM without the jdk.jfr module
  java -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent 2>build/err1 | grep -q "self-check ok" &&
  grep -q "^prioby: sdk 0.1.0 on, sending to http://127.0.0.1:1; hooks: HttpClient.send, JDBC; memory: on" build/err1 && grep -q "^prioby: flush: " build/err1 &&
  # JDBC: Statements called from loadOrders are timed as kind db under it (Java 25: every call, with its operation)
  PRIOBY_FLUSH=60 java -Dprioby.check.jdbc -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent 2>build/err1 | grep -q "jdbc ok" &&
  if [ $JDK = 25 ]; then
    PRIOBY_FLUSH=60 PRIOBY_COUNT="priced,slow, fails,Repo.save,nothere" java -Dprioby.check.count -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent 2>build/err1 | grep -q "count ok" &&
    grep -q "hooks: HttpClient.send, JDBC, count Repo.save fails nothere priced slow; memory: on" build/err1
  else
    PRIOBY_COUNT=priced java -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent 2>build/err1 | grep -q "self-check ok" &&
    grep -q "^prioby: PRIOBY_COUNT needs Java 25 or newer" build/err1
  fi &&
  java --limit-modules java.base,java.instrument -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent 2>build/err2 | grep -q "self-check ok" &&
  grep -q "^prioby: not started: java.lang.NoClassDefFoundError: jdk/jfr" build/err2 &&
  rm build/err1 build/err2 && echo "forced failures ok (java $JDK)"' || { cat build/err1 build/err2 2>/dev/null; exit 1; }
done
