# Spring Boot apps

pairrun works with Spring Boot the same way as with Node: it builds and starts base and the PR, runs your flows on both, and compares. This page is what's different.

`npx pairrun init` recognises a Spring Boot app built with Maven or Gradle, in Java or Kotlin, also when it has a `package.json`, and fills in `pairrun.yml`: the build, the start command, the database's address and the health route. In a build with several parts it finds the one that is the app; if there are more, run `init` in the folder of the one your users open. With a Next.js or other JavaScript app at the top and Spring in a folder below it, `init` sets up the JavaScript app; run it in the Spring app's folder for that one. A complete example is in [`examples/spring-trails`](../examples/spring-trails).

```yaml
app:
  build: ./mvnw --batch-mode --no-transfer-progress package -DskipTests
  start: SERVER_PORT=$PORT SPRING_DATASOURCE_URL="${SPRING_DATASOURCE_URL:?}" SPRING_DATASOURCE_HIKARI_JDBCURL="${SPRING_DATASOURCE_URL:?}" SPRING_FLYWAY_URL="${SPRING_DATASOURCE_URL:?}" SPRING_LIQUIBASE_URL="${SPRING_DATASOURCE_URL:?}" java -jar target/*.jar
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
- **The same address four times:** Hikari, Flyway and Liquibase can each have one of their own. `init` always sets all of them, even when your files name none, because a variable wins over every settings file. Where a library isn't there, nothing reads its variable. For an in-memory database they are `'${spring.datasource.url}'`, which Spring fills in.
- **`:?`** stops the start command when pairrun gave no address, so the one in your settings is never used by accident.
- **`unset`** keeps variables of your own shell or workflow away from the app. Spring lets them win over its settings, and one could lead the app to another database. To give the app one of them on purpose, set it in `app.start`.
- **The tables:** Flyway and Liquibase make them when the app starts. If the app has neither and leaves it to you, `init` adds `SPRING_JPA_HIBERNATE_DDL_AUTO=update`, which makes them from your entities in pairrun's own database.
- **Rows:** `init` uses a file such as `db/seed.sql` if there is one. It should make the same rows every time, so no `random()`. For a `data.sql`, add `SPRING_SQL_INIT_MODE=always` to `app.start`.
- **`ready`:** `/actuator/health` if you have the actuator. With Spring Security, let everybody see it: `requestMatchers("/actuator/health").permitAll()`.
- **An app that opens several ports:** pairrun gives one, `$PORT`, and runs two copies side by side. Work the others out from it, so the copies don't clash: `ADMIN_PORT=$((PORT + 1000))`.
- **`git-commit-id-plugin`** in an old version can't read the way pairrun checks a commit out (a git worktree), and the build stops with "Missing unknown" and a commit's number. Add `-Dmaven.gitcommitid.skip=true` to `build`.
- **HTTPS:** pairrun opens the app on `http://localhost`. `init` turns off `server.ssl` and secure session cookies in `app.start`. A redirect to `https://` in your code has to depend on a setting of yours.
- **Java's version:** GitHub's machines have several. pairrun's Action takes the oldest one that is new enough for what `.java-version`, `.sdkmanrc`, `.tool-versions`, `mise.toml`, the `pom.xml` or the Gradle files say (with `gradle.properties` and `gradle/libs.versions.toml`), for both base and the PR; 17 when they say nothing. When they name one in a way pairrun can't read, the machine's default Java stays, and the run says so. A Java that `actions/setup-java` set up before it stays. pairrun downloads none: for another version, use that step.

## Which database the app uses

Many apps change their tables as soon as they start: Flyway and Liquibase do, `ddl-auto: create` empties them, and `schema.sql` can too. So a wrong address in the start command is dangerous. `init` looks for other databases in the settings of all profiles, the build files and the code, and writes no start command when it finds a sign of one, or something it can't read. It says what it found. Without a `pairrun.yml` the run stops with the same message, also when only the PR has the sign.

**This is a search for the usual ways, not a guarantee.** Your code or a library can open a connection in a way pairrun doesn't know. So look at `app.start` before the first run, and don't run pairrun on a machine that can reach a database you can't lose.

What it looks at:

- **settings:** every `application*` and `bootstrap*` file, the files these import (with their `-profile` variants), and those your code names with `@PropertySource`;
- **the build:** dependencies, plugins, version catalogs and scripts in the repository. It doesn't run Maven or Gradle, and it stops at a dependency whose name it can't work out. It can't see what a library does: it stops at libraries with your app's own group, and at public ones known to bring settings or connections. **A library it doesn't know passes**, so check those yourself;
- **the code:** a `DataSource` or connection of its own, Flyway or Liquibase set up in code, default settings (`setDefaultProperties`), a prefix for its variables (`setEnvironmentPrefix`), and starting `psql` and the like.

What it finds, and what to do:

- **A second database, or a `DataSource` your code makes itself.** Give each address a variable, and set it in `app.start` to a database that pairrun starts, for example the same one: `REPORTS_URL="${SPRING_DATASOURCE_URL:?}"`.
- **Settings from a config server, a secrets service or a file outside the repository.** Turn that off in `app.start`, for example with `SPRING_CLOUD_CONFIG_ENABLED=false`, and check that nothing else names an address.
- **Redis, MongoDB, Kafka and others.** Add them to the Compose file in `services`, and set their addresses in `app.start`.
- **A library or parent `pom.xml` of your company's, or a Gradle plugin pairrun doesn't know.** It isn't in the repository, so pairrun can't read it. If it sets up no database, nothing has to change.
- **MySQL, MariaDB, SQL Server, Oracle.** For a Java app `init` sets up only Postgres with plain commands. Use Docker Compose (below).

Then write `app.start` yourself; the message has the command to begin with. Keep the `:?` and `unset`.

### Another profile

pairrun uses the profile your settings switch on by themselves. When that one has an in-memory database (H2) and production has Postgres, measure Postgres: put `SPRING_PROFILES_ACTIVE=postgres` in `app.start`, and add `services`, `database` and the `:?` address as at the top. First check what else that profile sets.

## The line behind a finding

Without any setup, pairrun counts the queries in Postgres's log and finds an N+1. It can't tell which line of Java sent them, so the cause is a guess from the words a query shares with your diff.

For the exact line:

1. copy one file, [`Tracing.java`](../examples/spring-trails/src/main/java/dev/example/trails/Tracing.java), next to your application class, and change its `package`;
2. in `pairrun.yml`, set `app.database.queries: false`, so the queries are counted from its spans.

It needs no library that a Spring MVC app doesn't have already. It needs Spring Boot 3 or later and Java 17 or later, and was tried with 3.5 on Java 17 and 4.2 on Java 21. WebFlux isn't covered.

It sees the queries of the thread that answers the request, also when Spring MVC moves the answer to another one (a method that returns a `Callable`, `WebAsyncTask` or `StreamingResponseBody`). It doesn't see those on threads your app starts itself: `@Async`, a `CompletableFuture`, a `DeferredResult`. If your pages use these, leave `queries: false` out, so the queries are counted in Postgres's log.

**In production it does nothing:** Spring only makes the bean when `PAIRRUN_OTEL_URL` is set, which only pairrun does. If you change that, know what it would send: every query's text and the line behind it, for every request.

With it:

- an **N+1 query** names the line that sent it. With Spring Data that is often the repository's method, because an `@EntityGraph` or `join fetch` went missing there, so pairrun looks at that line, the controller's and the template's caller;
- a **slower page** names the code that got slower: "🐢 **list** · slower on the server: `GET /` (`TrailController.index`) 11 ms → 80 ms", and the changed line nearest to it.

Query plans and slower queries (`EXPLAIN`) come from Postgres's log, so they're off with `queries: false`.

## Docker Compose

A Compose file that builds your `Dockerfile`, with the database as a second service, works too, and gives each side a database of its own, MySQL included. `init` takes it only when every address it finds there is one of the file's own services, and nothing brings other settings into the container: a mounted file, a secret, an argument such as `--spring.datasource.url`, or a settings file copied in the `Dockerfile`. One that runs `spring-boot:run` isn't a fair thing to measure, so `init` leaves it alone.

**For the exact line** (above), `Tracing.java` looks the code up in the sources, and the last stage of most Dockerfiles holds only the jar. Then a problem is still found, but often without its line. Copy the sources into the app's folder too, best in a `Dockerfile` of its own for pairrun, so the image you ship stays small:

```dockerfile
FROM eclipse-temurin:21-jre
WORKDIR /app
COPY . .
COPY --from=build /src/target/*.jar app.jar
```

## H2 and SQLite

Both work, but what a flow writes stays for the next run. A SQLite file is put back when you name it in [`app.sqlite`](real-apps.md#mysql-mariadb-and-sqlite); an H2 database isn't. `init` writes the in-memory address into `app.start`, so a variable can't change it. For a file, it does so only when the file is in the app's folder.
