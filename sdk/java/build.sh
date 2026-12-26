#!/bin/sh
# Builds build/prioby.jar (no dependencies, for Java 17 and newer) in a JDK container and runs the self-check
# (test/prioby/Check.java) on Java 25, 21 and 17: sh sdk/java/build.sh
set -e
cd "$(dirname "$0")"
# Start is built for Java 8: with an older Java the app must start, without the SDK. No invokedynamic for texts: it costs 10 ms at every start
docker run --rm --cpus=1 --memory=1g -v "$PWD:/w" -w /w eclipse-temurin:17-jdk sh -c '
  rm -rf build && mkdir -p build/classes/META-INF build/check &&
  javac -XDstringConcat=inline --release 17 -d build/classes src/prioby/*.java &&
  javac -Xlint:-options --release 8 -cp build/classes -d build/classes src/prioby/Start.java &&
  cp LICENSE build/classes/META-INF/LICENSE &&
  printf "Premain-Class: prioby.Start\nCan-Retransform-Classes: true\nImplementation-Title: prioby\nImplementation-Version: 1.4.0\n" > build/MANIFEST.MF &&
  jar --create --file build/prioby.jar --manifest build/MANIFEST.MF -C build/classes . &&
  javac -nowarn --release 17 -cp build/prioby.jar -d build/check test/prioby/Check.java test/shop/Shop.java &&
  javac -Xlint:-options --release 8 -d build/check test/shop/Hello.java &&
  jar --create --file build/check.jar -C build/check .'
echo "$PWD/build/prioby.jar is ready. Now its self-checks on Java 25, 21 and 17, a few minutes"
docker run --rm --cpus=1 --memory=1g -v "$PWD:/w:ro" -w /w -e PRIOBY_SDK_ENABLED=1 eclipse-temurin:11-jre sh -c '
  [ "$(java -javaagent:build/prioby.jar -cp build/check.jar shop.Hello 2>&1)" = "prioby: not started: the SDK needs Java 17 or newer, this is 11
main ends" ]' || { echo "Java 11: the app does not start, or the SDK does not say why it is off"; exit 1; }
for jdk in 25 21 17; do
  docker run --rm --cpus=1 --memory=1g --tmpfs /small:size=1m -v "$PWD/..:/sdk:ro" -w /sdk/java eclipse-temurin:$jdk-jdk java -cp build/prioby.jar:build/check.jar prioby.Check ../testdata
done
