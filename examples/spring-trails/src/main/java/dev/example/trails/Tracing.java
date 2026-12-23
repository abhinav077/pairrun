package dev.example.trails;

import jakarta.servlet.AsyncEvent;
import jakarta.servlet.AsyncListener;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.lang.annotation.Annotation;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.sql.CallableStatement;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ThreadLocalRandom;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import javax.sql.DataSource;
import org.aopalliance.intercept.MethodInterceptor;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.aop.framework.ProxyFactory;
import org.springframework.asm.ClassReader;
import org.springframework.asm.ClassVisitor;
import org.springframework.asm.Label;
import org.springframework.asm.MethodVisitor;
import org.springframework.asm.SpringAsmInfo;
import org.springframework.asm.Type;
import org.springframework.beans.factory.config.BeanPostProcessor;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.core.Ordered;
import org.springframework.core.PriorityOrdered;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.util.ClassUtils;
import org.springframework.web.context.request.NativeWebRequest;
import org.springframework.web.context.request.RequestAttributes;
import org.springframework.web.context.request.async.CallableProcessingInterceptor;
import org.springframework.web.filter.OncePerRequestFilter;
import org.springframework.web.method.HandlerMethod;
import org.springframework.web.servlet.HandlerMapping;
import org.springframework.web.servlet.config.annotation.AsyncSupportConfigurer;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

/**
 * OpenTelemetry spans for this app: one for each request and one for each database query, each with
 * the line of this app's code behind it.
 *
 * <p>It needs no library. OpenTelemetry's Java agent says <em>what</em> ran, not <em>where</em>;
 * this adds the where, in OpenTelemetry's own attributes (code.stacktrace, code.file.path,
 * code.line.number, code.function.name). pairrun reads them to name the line behind a finding. It
 * sends them to PAIRRUN_OTEL_URL, a variable only pairrun sets: anywhere else, production too,
 * Spring doesn't even create this class.
 *
 * <p>For Spring Boot 3 or later with Spring MVC, Java 17 or later, and any database with a JDBC
 * driver. For Spring Boot 2, write javax.servlet for jakarta.servlet.
 *
 * <p>Queries count for the thread that answers the request, and for one that Spring MVC answers it
 * on instead (a method that returns a Callable, a WebAsyncTask or a StreamingResponseBody). Those on
 * threads the app starts itself aren't seen: `@Async`, a CompletableFuture, a DeferredResult. Such a
 * request still has its status and its time, up to the end of its answer.
 */
@Component
@ConditionalOnProperty("PAIRRUN_OTEL_URL")
@Order(Ordered.HIGHEST_PRECEDENCE)
class Tracing extends OncePerRequestFilter
    implements BeanPostProcessor, PriorityOrdered, WebMvcConfigurer {
  /** At most this many queries are kept per request, and this many lines per query. */
  private static final int MAX_QUERIES = 2000;

  private static final int MAX_LINES = 8;

  /** Where a request keeps what is known about it, for the next thread that works on it. */
  private static final String REQUEST = Tracing.class.getName();

  /** At most this many requests wait to be sent; what comes on top is dropped. */
  private static final int MAX_WAITING = 200;

  private static final Map<String, String> SYSTEMS =
      Map.of("PostgreSQL", "postgresql", "MySQL", "mysql", "MariaDB", "mariadb", "H2", "h2database");

  private static final Logger log = LoggerFactory.getLogger(Tracing.class);

  /** The request this thread answers; none in a job, or while the app starts. */
  private final ThreadLocal<Request> current = new ThreadLocal<>();

  private final BlockingQueue<Request> waiting = new ArrayBlockingQueue<>(MAX_WAITING);
  private final Sources sources = new Sources();
  private volatile boolean failed;

  private record Line(String path, int number) {}

  private record Query(
      long start, long end, String system, String sql, Set<Line> lines, boolean failed) {}

  private static class Request {
    /** Only for the thread that answers: the server uses it again for the next request. */
    final HttpServletRequest http;

    final String method;
    final String path;
    final long start = now();
    final List<Query> queries = new ArrayList<>();

    /** The lines that led to the queries of the request's own method, newest first. */
    final List<Line> handlerLines = new ArrayList<>();

    /** A query is running: one made of another (a pool around a pool) counts once. */
    boolean inQuery;

    boolean thrown;
    long end;
    int status;
    String route;
    Line line;
    String function;

    Request(HttpServletRequest http) {
      this.http = http;
      this.method = http.getMethod();
      this.path = http.getRequestURI();
    }
  }

  Tracing() {
    var sender = new Thread(this::sendAll, "tracing");
    sender.setDaemon(true);
    sender.start();
  }

  // -------------------------------------------------------------------------------------------
  // Requests
  // -------------------------------------------------------------------------------------------

  /** Called again for the same request when another thread is done with its answer. */
  @Override
  protected void doFilterInternal(
      HttpServletRequest http, HttpServletResponse response, FilterChain chain)
      throws IOException, ServletException {
    var before = http.getAttribute(REQUEST) instanceof Request request ? request : null;
    var traced = before == null ? new Request(http) : before;
    http.setAttribute(REQUEST, traced);
    current.set(traced);
    var thrown = true;
    try {
      chain.doFilter(http, response);
      thrown = false;
    } finally {
      current.remove();
      try {
        traced.thrown |= thrown;
        describe(traced);
        if (!http.isAsyncStarted()) {
          // After a second call, the listener of the first one sends it.
          if (before == null) finish(traced, response);
        } else if (before == null) {
          http.getAsyncContext().addListener(new WhenComplete(traced, response));
        }
      } catch (Throwable error) {
        failed(error);
      }
    }
  }

  @Override
  protected boolean shouldNotFilterAsyncDispatch() {
    return false;
  }

  private void finish(Request traced, HttpServletResponse response) {
    traced.end = now();
    traced.status = traced.thrown ? 500 : response.getStatus();
    // Full: whoever receives the spans is too slow or gone. Then this one is dropped.
    waiting.offer(traced);
  }

  /** Another thread answers: the request is over when that one is done. */
  private class WhenComplete implements AsyncListener {
    private final Request traced;
    private final HttpServletResponse response;

    WhenComplete(Request traced, HttpServletResponse response) {
      this.traced = traced;
      this.response = response;
    }

    @Override
    public void onComplete(AsyncEvent event) {
      try {
        finish(traced, response);
      } catch (Throwable error) {
        failed(error);
      }
    }

    @Override
    public void onStartAsync(AsyncEvent event) {
      event.getAsyncContext().addListener(this);
    }

    @Override
    public void onTimeout(AsyncEvent event) {}

    @Override
    public void onError(AsyncEvent event) {}
  }

  /** On the other thread, the queries belong to the request too. */
  @Override
  public void configureAsyncSupport(AsyncSupportConfigurer async) {
    async.registerCallableInterceptors(
        new CallableProcessingInterceptor() {
          @Override
          public <T> void preProcess(NativeWebRequest web, Callable<T> task) {
            if (web.getAttribute(REQUEST, RequestAttributes.SCOPE_REQUEST)
                instanceof Request request) current.set(request);
          }

          @Override
          public <T> void postProcess(NativeWebRequest web, Callable<T> task, Object result) {
            current.remove();
          }
        });
  }

  /** The route (`/trails/{id}`) and the method that answered it. */
  private void describe(Request request) {
    if (!(request.http.getAttribute(HandlerMapping.BEST_MATCHING_HANDLER_ATTRIBUTE)
        instanceof HandlerMethod handler)) return;
    var pattern = request.http.getAttribute(HandlerMapping.BEST_MATCHING_PATTERN_ATTRIBUTE);
    if (pattern != null) request.route = request.http.getContextPath() + pattern;
    var type = handler.getMethod().getDeclaringClass();
    request.function = type.getSimpleName() + "." + handler.getMethod().getName();
    request.line = sources.firstLine(handler.getMethod());
  }

  // -------------------------------------------------------------------------------------------
  // Queries: every connection pool gets a wrapper that times what goes through it
  // -------------------------------------------------------------------------------------------

  /** First of all post-processors: a pool made before this one exists never gets its wrapper. */
  @Override
  public int getOrder() {
    return Ordered.HIGHEST_PRECEDENCE;
  }

  @Override
  public Object postProcessAfterInitialization(Object bean, String name) {
    if (!(bean instanceof DataSource)) return bean;
    try {
      var factory = new ProxyFactory(bean);
      // A subclass of the pool's own class, so code that asks for a HikariDataSource gets one.
      factory.setProxyTargetClass(true);
      factory.addAdvice((MethodInterceptor) call -> wrapConnection(call.proceed()));
      return factory.getProxy(bean.getClass().getClassLoader());
    } catch (Throwable error) {
      failed(error);
      return bean;
    }
  }

  private Object wrapConnection(Object result) {
    if (!(result instanceof Connection connection)) return result;
    return wrap(
        connection,
        Connection.class,
        (method, args, value) -> {
          var sql = args != null && args.length > 0 && args[0] instanceof String text ? text : null;
          return value instanceof Statement statement
              ? wrapStatement(statement, sql, connection)
              : value;
        });
  }

  private Object wrapStatement(Statement statement, String prepared, Connection connection) {
    var type =
        statement instanceof CallableStatement
            ? CallableStatement.class
            : statement instanceof PreparedStatement ? PreparedStatement.class : Statement.class;
    return Proxy.newProxyInstance(
        type.getClassLoader() == null ? Tracing.class.getClassLoader() : type.getClassLoader(),
        new Class<?>[] {type},
        (proxy, method, args) -> {
          var request = current.get();
          if (request == null || request.inQuery || !method.getName().startsWith("execute")) {
            return call(statement, proxy, method, args);
          }
          var sql = args != null && args.length > 0 && args[0] instanceof String text ? text : prepared;
          request.inQuery = true;
          var start = now();
          var done = false;
          try {
            var result = call(statement, proxy, method, args);
            done = true;
            return result;
          } finally {
            request.inQuery = false;
            record(request, connection, sql, start, !done);
          }
        });
  }

  private interface After {
    Object apply(Method method, Object[] args, Object result);
  }

  private static Object wrap(Object target, Class<?> type, After after) {
    InvocationHandler handler =
        (proxy, method, args) -> after.apply(method, args, call(target, proxy, method, args));
    return Proxy.newProxyInstance(Tracing.class.getClassLoader(), new Class<?>[] {type}, handler);
  }

  private static Object call(Object target, Object proxy, Method method, Object[] args)
      throws Throwable {
    if (method.getName().equals("equals") && method.getParameterCount() == 1) {
      return proxy == args[0];
    }
    try {
      return method.invoke(target, args);
    } catch (InvocationTargetException error) {
      throw error.getCause();
    }
  }

  private void record(
      Request request, Connection connection, String sql, long start, boolean failure) {
    try {
      if (request.queries.size() >= MAX_QUERIES) return;
      var end = now();
      request.queries.add(
          new Query(start, end, system(connection), sql == null ? "" : sql, lines(request), failure));
    } catch (Throwable error) {
      failed(error);
    }
  }

  /** The driver knows this without asking the database. */
  private static String system(Connection connection) throws SQLException {
    var name = connection.getMetaData().getDatabaseProductName();
    return SYSTEMS.getOrDefault(name, "other_sql");
  }

  // -------------------------------------------------------------------------------------------
  // Lines
  // -------------------------------------------------------------------------------------------

  /**
   * This app's own lines on the stack, innermost first.
   *
   * <p>With JPA, a list's details are often loaded while the page is written: by then the
   * controller has returned, and its lines aren't on the stack. So those of the queries it sent
   * itself come after them, newest first. That's how a fetch join that went missing is found.
   */
  private Set<Line> lines(Request request) {
    var handler =
        request.http.getAttribute(HandlerMapping.BEST_MATCHING_HANDLER_ATTRIBUTE)
                instanceof HandlerMethod method
            ? method.getMethod().getDeclaringClass()
            : null;
    var lines = new LinkedHashSet<Line>();
    // From here outwards. Stops at the filters around the code that sent the query: every query
    // passes through those, so they say nothing. So do the app's aspects.
    var inHandler =
        StackWalker.getInstance(StackWalker.Option.RETAIN_CLASS_REFERENCE)
            .walk(
                frames -> {
                  var found = false;
                  for (var frame : (Iterable<StackWalker.StackFrame>) frames::iterator) {
                    var type = frame.getDeclaringClass();
                    if (type == Tracing.class) continue;
                    if (FilterChain.class.isAssignableFrom(type)) break;
                    found |= type == handler;
                    if (lines.size() >= MAX_LINES || (!lines.isEmpty() && isAspect(type))) continue;
                    var line =
                        Proxy.isProxyClass(type)
                            ? sources.repositoryLine(type, frame.getMethodName())
                            : sources.line(type, frame.getFileName(), frame.getLineNumber());
                    if (line != null) lines.add(line);
                  }
                  return found;
                });
    if (inHandler) {
      request.handlerLines.removeAll(lines);
      request.handlerLines.addAll(0, lines);
    } else {
      lines.addAll(request.handlerLines);
    }
    return lines;
  }

  private static boolean isAspect(Class<?> type) {
    for (Annotation annotation : type.getAnnotations()) {
      if (annotation.annotationType().getSimpleName().equals("Aspect")) return true;
    }
    return false;
  }

  /** Where the app's classes were written. A stack only has names like `TrailController.java`. */
  private static class Sources {
    /** The `src/main/java` and `src/main/kotlin` folders of this checkout. */
    private final List<Path> roots = new ArrayList<>();

    private final Map<Class<?>, Optional<String>> files = new ConcurrentHashMap<>();
    private final Map<Object, Optional<Line>> found = new ConcurrentHashMap<>();

    Sources() {
      var here = Path.of("").toAbsolutePath();
      // The app may be one part of a build with several.
      var top = here;
      while (top != null && !Files.exists(top.resolve(".git"))) top = top.getParent();
      if (top == null) top = here;
      try {
        Files.walkFileTree(top, Set.of(), 8, new Folders());
      } catch (IOException | RuntimeException error) {
        // Without the sources, `file` goes by the package.
      }
    }

    private class Folders extends SimpleFileVisitor<Path> {
      @Override
      public FileVisitResult preVisitDirectory(Path folder, BasicFileAttributes attributes) {
        var name = String.valueOf(folder.getFileName());
        if (folder.endsWith("src/main/java") || folder.endsWith("src/main/kotlin")) {
          roots.add(folder);
          return FileVisitResult.SKIP_SUBTREE;
        }
        return name.startsWith(".") || Set.of("node_modules", "target", "build").contains(name)
            ? FileVisitResult.SKIP_SUBTREE
            : FileVisitResult.CONTINUE;
      }

      @Override
      public FileVisitResult visitFileFailed(Path file, IOException error) {
        return FileVisitResult.CONTINUE;
      }
    }

    Line line(Class<?> type, String fileName, int number) {
      if (fileName == null || number <= 0) return null;
      var file = file(type, fileName);
      return file == null ? null : new Line(file, number);
    }

    /** The file of one of the app's classes; null for any other. */
    private String file(Class<?> type, String fileName) {
      return files.computeIfAbsent(type, key -> find(key.getPackageName(), fileName)).orElse(null);
    }

    private Optional<String> find(String packageName, String fileName) {
      var folders = packageName.isEmpty() ? new String[0] : packageName.split("\\.");
      for (var root : roots) {
        // Kotlin files may leave out the folders that all of them share.
        for (var from = 0; from <= (root.endsWith("kotlin") ? folders.length : 0); from++) {
          var path = root;
          for (var at = from; at < folders.length; at++) path = path.resolve(folders[at]);
          if (Files.isRegularFile(path.resolve(fileName))) {
            return Optional.of(path.resolve(fileName).toString());
          }
        }
      }
      // In a container the sources are mostly not there.
      return roots.isEmpty() && (packageName + ".").startsWith(Tracing.class.getPackageName() + ".")
          ? Optional.of(
              "src/main/%s/%s/%s"
                  .formatted(
                      fileName.endsWith(".kt") ? "kotlin" : "java",
                      packageName.replace('.', '/'),
                      fileName))
          : Optional.empty();
    }

    /**
     * A Spring Data repository is an interface: Spring makes the code behind it, which has no line.
     * So this looks the method up in the source.
     */
    Line repositoryLine(Class<?> proxy, String method) {
      for (var type : proxy.getInterfaces()) {
        var line = found.computeIfAbsent(type.getName() + "#" + method, key -> search(type, method));
        if (line.isPresent()) return line.get();
      }
      return null;
    }

    private Optional<Line> search(Class<?> type, String method) {
      if (type.getName().startsWith("org.springframework.")) return Optional.empty();
      var top = ClassUtils.getUserClass(type);
      while (top.getEnclosingClass() != null) top = top.getEnclosingClass();
      for (var extension : List.of(".java", ".kt")) {
        var file = find(top.getPackageName(), top.getSimpleName() + extension).orElse(null);
        if (file == null || !Files.isRegularFile(Path.of(file))) continue;
        try {
          var text = Files.readAllLines(Path.of(file));
          var declared = Pattern.compile("\\b" + Pattern.quote(method) + "\\s*\\(");
          for (var at = 0; at < text.size(); at++) {
            if (declared.matcher(text.get(at)).find()) return Optional.of(new Line(file, at + 1));
          }
        } catch (IOException | RuntimeException error) {
          return Optional.empty();
        }
      }
      return Optional.empty();
    }

    /** The first line of a method's code; null when a library wrote it. */
    Line firstLine(Method method) {
      return found.computeIfAbsent(method, key -> readFirstLine(method)).orElse(null);
    }

    private Optional<Line> readFirstLine(Method method) {
      var type = method.getDeclaringClass();
      var place = new Object[2];
      try (var code = type.getResourceAsStream("/" + type.getName().replace('.', '/') + ".class")) {
        if (code == null) return Optional.empty();
        new ClassReader(code)
            .accept(
                new ClassVisitor(SpringAsmInfo.ASM_VERSION) {
                  @Override
                  public void visitSource(String source, String debug) {
                    place[0] = source;
                  }

                  @Override
                  public MethodVisitor visitMethod(
                      int access, String name, String descriptor, String signature, String[] errors) {
                    if (!name.equals(method.getName())
                        || !descriptor.equals(Type.getMethodDescriptor(method))) return null;
                    return new MethodVisitor(SpringAsmInfo.ASM_VERSION) {
                      @Override
                      public void visitLineNumber(int line, Label start) {
                        if (place[1] == null) place[1] = line;
                      }
                    };
                  }
                },
                ClassReader.SKIP_FRAMES);
      } catch (IOException error) {
        return Optional.empty();
      }
      return place[0] instanceof String source && place[1] instanceof Integer line
          ? Optional.ofNullable(line(type, source, line))
          : Optional.empty();
    }
  }

  // -------------------------------------------------------------------------------------------
  // Sending, as OTLP JSON, from a thread of its own: a page never waits for it
  // -------------------------------------------------------------------------------------------

  private void sendAll() {
    while (true) {
      try {
        send(json(waiting.take()));
      } catch (InterruptedException stop) {
        return;
      } catch (Throwable error) {
        failed(error);
      }
    }
  }

  private static void send(String body) throws IOException {
    var url = System.getenv("PAIRRUN_OTEL_URL").replaceAll("/$", "") + "/v1/traces";
    var http = (HttpURLConnection) URI.create(url).toURL().openConnection(java.net.Proxy.NO_PROXY);
    http.setConnectTimeout(2000);
    http.setReadTimeout(2000);
    http.setRequestMethod("POST");
    http.setRequestProperty("content-type", "application/json");
    // pairrun freezes the app while it measures the other one, and a connection doesn't survive that.
    http.setRequestProperty("connection", "close");
    http.setDoOutput(true);
    try (var out = http.getOutputStream()) {
      out.write(body.getBytes(StandardCharsets.UTF_8));
    }
    http.getResponseCode();
  }

  private static String json(Request request) {
    var trace = id() + id();
    var root = id();
    var server =
        span(
            trace,
            root,
            null,
            2, // SERVER
            request.route == null ? request.method : request.method + " " + request.route,
            request.start,
            request.end,
            request.status >= 500,
            Stream.of(
                text("http.request.method", request.method),
                text("url.path", request.path),
                number("http.response.status_code", request.status),
                text("http.route", request.route),
                text("code.function.name", request.function),
                text("code.file.path", request.line == null ? null : request.line.path()),
                request.line == null ? "" : number("code.line.number", request.line.number())));
    var queries =
        request.queries.stream()
            .map(
                query ->
                    span(
                        trace,
                        id(),
                        root,
                        3, // CLIENT
                        query.sql().strip().split("\\W", 2)[0],
                        query.start(),
                        query.end(),
                        query.failed(),
                        Stream.of(
                            text("db.system.name", query.system()),
                            text("db.query.text", query.sql()),
                            text("code.stacktrace", stack(query.lines())))));
    return "{\"resourceSpans\":[{\"resource\":{\"attributes\":[%s]},\"scopeSpans\":[{\"scope\":{\"name\":\"app.tracing\"},\"spans\":[%s]}]}]}"
        .formatted(
            text("service.name", Tracing.class.getPackageName()),
            String.join(",", Stream.concat(Stream.of(server), queries).toList()));
  }

  private static String stack(Set<Line> lines) {
    if (lines.isEmpty()) return null;
    return String.join(
        "\n",
        lines.stream()
            .limit(MAX_LINES)
            .map(line -> "File \"%s\", line %d".formatted(line.path(), line.number()))
            .toList());
  }

  private static String span(
      String trace,
      String id,
      String parent,
      int kind,
      String name,
      long start,
      long end,
      boolean failed,
      Stream<String> attributes) {
    return "{\"traceId\":\"%s\",\"spanId\":\"%s\",%s\"kind\":%d,\"name\":%s,\"startTimeUnixNano\":\"%d\",\"endTimeUnixNano\":\"%d\",\"status\":{\"code\":%d},\"attributes\":[%s]}"
        .formatted(
            trace,
            id,
            parent == null ? "" : "\"parentSpanId\":\"" + parent + "\",",
            kind,
            quote(name),
            start,
            end,
            failed ? 2 : 0,
            String.join(",", attributes.filter(text -> !text.isEmpty()).toList()));
  }

  private static String text(String key, String value) {
    return value == null
        ? ""
        : "{\"key\":\"%s\",\"value\":{\"stringValue\":%s}}".formatted(key, quote(value));
  }

  private static String number(String key, long value) {
    return "{\"key\":\"%s\",\"value\":{\"intValue\":\"%d\"}}".formatted(key, value);
  }

  private static String quote(String text) {
    var quoted = new StringBuilder("\"");
    for (var at = 0; at < text.length(); at++) {
      var letter = text.charAt(at);
      if (letter == '"' || letter == '\\') quoted.append('\\').append(letter);
      else if (letter < ' ' || Character.isSurrogate(letter)) {
        quoted.append("\\u%04x".formatted((int) letter));
      } else quoted.append(letter);
    }
    return quoted.append('"').toString();
  }

  private static String id() {
    return "%016x".formatted(ThreadLocalRandom.current().nextLong() | 1);
  }

  /** Nanoseconds since 1970. */
  private static long now() {
    var now = Instant.now();
    return now.getEpochSecond() * 1_000_000_000 + now.getNano();
  }

  /** Tracing must never break the app: an error here only gets a line in the log, the first time. */
  private void failed(Throwable error) {
    if (!failed) log.warn("Tracing: {}", error.toString());
    failed = true;
  }
}
