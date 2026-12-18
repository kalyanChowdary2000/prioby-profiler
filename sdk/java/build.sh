#!/bin/sh
# Builds build/prioby.jar (no dependencies) in a JDK container and runs the self-checks: sh sdk/java/build.sh
set -e
cd "$(dirname "$0")"
docker run --rm -v "$PWD:/w" -w /w eclipse-temurin:21-jdk sh -c '
  rm -rf build && mkdir -p build/classes/META-INF &&
  javac --release 17 -d build/classes src/prioby/Agent.java &&
  cp LICENSE build/classes/META-INF/LICENSE &&
  printf "Premain-Class: prioby.Agent\nImplementation-Title: prioby\nImplementation-Version: 0.1.0\n" > build/MANIFEST.MF &&
  jar --create --file build/prioby.jar --manifest build/MANIFEST.MF -C build/classes . &&
  java -cp build/prioby.jar prioby.Agent &&
  # forced failures, the app must still run: unreachable server; a JVM without the jdk.jfr module
  export PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://127.0.0.1:1 PRIOBY_FLUSH=0.3 &&
  java -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent 2>build/err1 | grep -q "self-check ok" &&
  grep -q "^prioby: sdk 0.1.0 on, sending to http://127.0.0.1:1; hooks: HttpClient.send, JDBC; memory: on" build/err1 && grep -q "^prioby: flush: " build/err1 &&
  # JDBC: a Statement whose execute* waits on a socket is timed as kind db under its caller
  PRIOBY_FLUSH=60 java -Dprioby.check.jdbc -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent 2>build/err1 | grep -q "jdbc ok" &&
  java --limit-modules java.base,java.instrument -javaagent:build/prioby.jar -cp build/prioby.jar prioby.Agent 2>build/err2 | grep -q "self-check ok" &&
  grep -q "^prioby: not started: java.lang.NoClassDefFoundError: jdk/jfr" build/err2 &&
  rm build/err1 build/err2 && echo "forced failures ok"' || { cat build/err1 build/err2 2>/dev/null; exit 1; }
