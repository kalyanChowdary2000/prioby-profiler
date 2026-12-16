FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /src
COPY pom.xml .
RUN mvn -q dependency:go-offline
COPY src src
RUN mvn -q package

FROM eclipse-temurin:21-jre
# Latest pyroscope-java release at build time.
ADD https://github.com/grafana/pyroscope-java/releases/latest/download/pyroscope.jar /opt/pyroscope.jar
WORKDIR /app
COPY --from=build /src/target/app.jar ./
COPY --from=build /src/target/lib/ ./lib/
ENTRYPOINT ["java", "-javaagent:/opt/pyroscope.jar", "-cp", "/app/app.jar:/app/lib/*", "App"]
