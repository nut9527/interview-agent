ARG DOCKER_REGISTRY=public.ecr.aws/docker/library
ARG JAR_SOURCE=build

FROM ${DOCKER_REGISTRY}/maven:3.9-eclipse-temurin-21 AS jdk
WORKDIR /app

FROM jdk AS healthcheck
COPY docker/Healthcheck.java ./healthcheck/Healthcheck.java
RUN javac --release 21 -d ./healthcheck ./healthcheck/Healthcheck.java

FROM jdk AS build
COPY pom.xml .
COPY .mvn/project-parent/pom.xml .mvn/project-parent/pom.xml
COPY src/main ./src/main
RUN --mount=type=cache,id=zhizhida-backend-m2,target=/root/.m2/repository,sharing=locked \
    mvn -B -Dmaven.test.skip=true -Djacoco.skip=true package && cp target/*.jar /app.jar

# CI supplies backend/target as a named context after Maven verify.
FROM ${JAR_SOURCE} AS artifact

FROM ${DOCKER_REGISTRY}/eclipse-temurin:21-jre
WORKDIR /app
COPY --from=artifact /*.jar app.jar
COPY --from=healthcheck /app/healthcheck/Healthcheck.class healthcheck/Healthcheck.class
EXPOSE 8080
ENTRYPOINT ["java", "-jar", "app.jar"]
