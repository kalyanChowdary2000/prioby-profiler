#!/bin/sh
# Builds build/prioby.jar (no dependencies) in a JDK container: sh sdk/java/build.sh
set -e
cd "$(dirname "$0")"
docker run --rm -v "$PWD:/w" -w /w eclipse-temurin:21-jdk sh -c '
  rm -rf build && mkdir -p build/classes &&
  javac --release 17 -d build/classes src/prioby/Agent.java &&
  printf "Premain-Class: prioby.Agent\n" > build/MANIFEST.MF &&
  jar --create --file build/prioby.jar --manifest build/MANIFEST.MF -C build/classes . &&
  java -cp build/prioby.jar prioby.Agent'
