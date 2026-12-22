# Spring Boot apps

pairrun works with Spring Boot the same way as with Node: it builds and starts base and the PR, runs your flows on both, and compares. This page is what's different.

`npx pairrun init` recognises a Spring Boot app built with Maven or Gradle, in Java or Kotlin, also when it has a `package.json`, and fills in `pairrun.yml`: the build, the start command, the database's address and the health route. In a build with several parts it finds the one that is the app; if there are more, run `init` in the folder of the one your users open. A complete example is in [`examples/spring-trails`](../examples/spring-trails).

```yaml
app:
  build: ./mvnw --batch-mode --no-transfer-progress package -DskipTests
  start: SERVER_PORT=$PORT SPRING_DATASOURCE_URL="${SPRING_DATASOURCE_URL:?}" java -jar target/*.jar
  ready: /actuator/health
  services: docker-compose.db.yml
  seed: psql "${PAIRRUN_DATABASE_URL:?}" --quiet --set ON_ERROR_STOP=1 --file db/seed.sql
  unset: [SPRING*, JAVA_TOOL_OPTIONS, JDK_JAVA_OPTIONS, _JAVA_OPTIONS]
  database:
    service: db
    url_env: SPRING_DATASOURCE_URL
    queries: false # count them from the app's spans, which know the line (below)
```

- **The jar, not `spring-boot:run` or `bootRun`:** those compile first, and Maven or Gradle stays around the app. With Gradle the build is `./gradlew --no-daemon bootJar` and the jar is in `build/libs`.
- **The database's address:** Java wants `jdbc:postgresql://…`. When the variable in `url_env` is `SPRING_DATASOURCE_URL`, or has `JDBC` in its name, pairrun writes the address that way, with the user and password in it. `PAIRRUN_DATABASE_URL` always has the usual form, for `psql`.
- **`:?`** stops the start command when pairrun gave no address, so the one in your settings is never used by accident.
- **`unset`** keeps variables of your own shell or workflow away from the app. Spring lets them win over its settings, and one could lead the app to another database. To give the app one of them on purpose, set it in `app.start`.
- **The tables:** Flyway and Liquibase make them when the app starts. If the app has neither and leaves it to you, `init` adds `SPRING_JPA_HIBERNATE_DDL_AUTO=update`, which makes them from your entities in pairrun's own database.
- **Rows:** `init` uses a file such as `db/seed.sql` if there is one. It should make the same rows every time, so no `random()`. For a `data.sql`, add `SPRING_SQL_INIT_MODE=always` to `app.start`.
- **`ready`:** `/actuator/health` if you have the actuator. With Spring Security, let everybody see it: `requestMatchers("/actuator/health").permitAll()`.
- **HTTPS:** pairrun opens the app on `http://localhost`. `init` turns off `server.ssl` and secure session cookies in `app.start`. A redirect to `https://` in your code has to depend on a setting of yours.
- **Java's version:** GitHub's machines have several. pairrun's Action takes the oldest one that is new enough for what `.java-version`, `.sdkmanrc`, `.tool-versions`, `mise.toml`, the `pom.xml` or the Gradle files say, for both base and the PR; else 17. A Java that a step before it set up stays. It downloads none: for another version, use `actions/setup-java`.

## Which database the app uses

Many apps change their tables as soon as they start: Flyway and Liquibase do, `ddl-auto: create` empties them, and `schema.sql` can too. So a wrong address in the start command is dangerous, and `init` writes that command only when it is sure that pairrun decides every address. It reads the settings of all profiles, the build and the code. Otherwise it says what it found and writes nothing, and without a `pairrun.yml` the run stops with the same message.

What it finds, and what to do:

- **A second database, or a `DataSource` your code makes itself.** Give each address a variable, and set it in `app.start` to a database that pairrun starts, for example the same one: `REPORTS_URL="${SPRING_DATASOURCE_URL:?}"`.
- **Settings from a config server, a secrets service or a file outside the repository.** Turn that off in `app.start`, for example with `SPRING_CLOUD_CONFIG_ENABLED=false`, and check that nothing else names an address.
- **Redis, MongoDB, Kafka and others.** Add them to the Compose file in `services`, and set their addresses in `app.start`.
- **A library or parent `pom.xml` of your company's.** It isn't in the repository, so pairrun can't read it. If it sets up no database, nothing has to change.
- **MySQL, MariaDB, SQL Server, Oracle.** With plain commands pairrun starts only Postgres. Use Docker Compose (below).

Then write `app.start` yourself; the message has the command to begin with. Keep the `:?` and `unset`.

`init` can't see everything. It reads your code for the usual ways to connect to a database, not what a library does by itself. If the app's libraries can reach something real from the machine it runs on, check that before the first run.

### Another profile

pairrun uses the profile your settings switch on by themselves. When that one has an in-memory database (H2) and production has Postgres, measure Postgres: put `SPRING_PROFILES_ACTIVE=postgres` in `app.start`, and add `services`, `database` and the `:?` address as at the top. First check what else that profile sets.

## The line behind a finding

Without any setup, pairrun counts the queries in Postgres's log and finds an N+1. It can't tell which line of Java sent them, so the cause is a guess from the words a query shares with your diff.

For the exact line:

1. copy one file, [`Tracing.java`](../examples/spring-trails/src/main/java/dev/example/trails/Tracing.java), next to your application class, and change its `package`;
2. in `pairrun.yml`, set `app.database.queries: false`, so the queries are counted from its spans.

It needs no library that a Spring MVC app doesn't have already. It needs Spring Boot 3 or later and Java 17 or later, and was tried with 3.5 on Java 17 and 4.2 on Java 21. WebFlux isn't covered.

**In production it does nothing:** Spring only makes the bean when `PAIRRUN_OTEL_URL` is set, which only pairrun does. If you change that, know what it would send: every query's text and the line behind it, for every request.

With it:

- an **N+1 query** names the line that sent it. With Spring Data that is often the repository's method, because an `@EntityGraph` or `join fetch` went missing there, so pairrun looks at that line, the controller's and the template's caller;
- a **slower page** names the code that got slower: "🐢 **list** · slower on the server: `GET /` (`TrailController.index`) 11 ms → 80 ms", and the changed line nearest to it.

Query plans and slower queries (`EXPLAIN`) come from Postgres's log, so they're off with `queries: false`.

## Docker Compose

A Compose file that builds your `Dockerfile`, with the database as a second service, works too, and gives each side a database of its own, MySQL included. `init` takes it only when every address in it is one of its own services. One that runs `spring-boot:run` isn't a fair thing to measure, so `init` leaves it alone.

## H2 and SQLite

Both work. What a flow writes stays for the next run, because pairrun can only put Postgres back. `init` writes the in-memory address into `app.start`, so a variable can't change it. For a file, it does so only when the file is in the app's folder.
