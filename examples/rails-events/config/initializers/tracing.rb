# OpenTelemetry spans for this app: one for each request and one for each database query, each with
# the line of this app's code behind it.
#
# It needs no gem. OpenTelemetry's own gems say *what* ran, not *where*; this adds the where, in
# OpenTelemetry's own attributes (code.stacktrace, code.file.path, code.line.number,
# code.function.name). pairrun reads them to name the line behind a finding. It sends them to
# PAIRRUN_OTEL_URL, a variable only pairrun sets: anywhere else, production too, this file does
# nothing. With OTEL_SDK_DISABLED=true it does nothing either.
#
# For Rails 6.1 and Ruby 3.1 or later, and any database Active Record talks to.
require "json"
require "net/http"

class Tracing
  # At most this many queries are kept per request, and this many lines per query.
  MAX_QUERIES = 2000
  MAX_LINES = 8
  # At most this many requests wait to be sent; what comes on top is dropped.
  MAX_WAITING = 200
  SYSTEMS = {
    "PostgreSQL" => "postgresql", "PostGIS" => "postgresql", "Mysql2" => "mysql", "Trilogy" => "mysql", "SQLite" => "sqlite"
  }.freeze

  Request = Struct.new(:queries, :relations)
  Query = Struct.new(:start, :end, :system, :sql, :lines, :failed)

  class << self
    def endpoint
      return if ENV["OTEL_SDK_DISABLED"].to_s.downcase == "true"

      ENV["PAIRRUN_OTEL_URL"].presence&.then { |url| "#{url.chomp("/")}/v1/traces" }
    end

    # The request being answered; nil in a job, a console or a rake task. Kept where Rails keeps its
    # own state: `Thread.current[]` would lose it inside an Enumerator, which has a fiber of its own.
    def current
      STATE ? STATE[:tracing_request] : Thread.current.thread_variable_get(:tracing_request)
    end

    def current=(request)
      return STATE[:tracing_request] = request if STATE

      Thread.current.thread_variable_set(:tracing_request, request)
    end

    def record(event)
      payload = event.payload
      # Rails answers a repeated query from its own cache (no trip to the database), and asks the
      # database about its tables once per process.
      return if current.nil? || payload[:cached] || payload[:name] == "SCHEMA"
      return if current.queries.size >= MAX_QUERIES

      finish = now
      connection = payload[:connection]
      current.queries << Query.new(
        finish - (event.duration * 1_000_000).to_i, finish,
        SYSTEMS[connection&.adapter_name] || "other_sql", payload[:sql], lines, payload.key?(:exception)
      )
    rescue StandardError => error
      failed(error)
    end

    # The line that starts a relation (`Event.order(:id)`), kept for `lines`.
    def built_relation
      return if current.nil? || current.relations.size >= 50

      line = app_stack(1).first
      current.relations << line if line && !view?(line.first)
    rescue StandardError => error
      failed(error)
    end

    # This app's own lines on the stack, innermost first.
    #
    # A relation runs its query where it's first used, which is mostly a view, and by then the
    # action has returned: its lines aren't on the stack. So after a view's lines come those where
    # this request built its relations, newest first. That's how an `includes` that went missing in
    # a controller is found.
    def lines
      stack = app_stack(MAX_LINES)
      stack += current.relations.reverse if stack.any? && stack.all? { |path, _| view?(path) }
      stack.uniq.first(MAX_LINES)
    end

    def view?(path)
      path.start_with?(*VIEWS)
    end

    def app_stack(count)
      found = []
      # From this method outwards. Stops at the action or its filters: what is around those (the
      # app's middleware, an around_action) is passed by every query, so it says nothing.
      each_location do |location|
        path = location.path
        break if path.end_with?(ACTION) && location.base_label == "process_action"
        break if path.end_with?(DISPATCH) && location.base_label == "dispatch"

        found << [ path, location.lineno ] if app_file?(path)
        break if found.size >= count
      end
      found
    end

    def each_location(&)
      # Ruby 3.2 and later can stop early, so a deep stack costs little.
      return Thread.each_caller_location(&) if Thread.respond_to?(:each_caller_location)

      caller_locations.each(&)
    end

    def app_file?(path)
      path.start_with?(ROOT) && path != __FILE__ && !path.start_with?(*NOT_OURS)
    end

    # The code that answers a request: the action's method; the controller itself when the method
    # comes from a gem (Devise's) or there is only a view.
    def handler(controller)
      name = controller.action_name
      path, line = controller.method(name).source_location if controller.respond_to?(name, true)
      function = "#{controller.class.name}##{name}"
      unless path && app_file?(path)
        path, line = Object.const_source_location(controller.class.name)
        function = controller.class.name
      end
      return {} unless path && app_file?(path)

      { "code.file.path" => path, "code.line.number" => line, "code.function.name" => function }
    rescue StandardError => error
      failed(error)
      {}
    end

    # The spans of one request, for the thread that sends them. Only what needs the request itself
    # happens here.
    def finish(env, request, status, start)
      controller = env["action_controller.instance"]
      http = ActionDispatch::Request.new(env)
      # `/events/:id(.:format)`, from Rails 7.1 on. Without it pairrun takes the ids out of the path.
      pattern = http.route_uri_pattern if http.respond_to?(:route_uri_pattern)
      route = "#{http.script_name}#{pattern.delete_suffix("(.:format)")}" if pattern
      spans = [ {
        "http.request.method" => http.request_method, "url.path" => http.path,
        "http.response.status_code" => status, "http.route" => route,
        **(controller ? handler(controller) : {})
      }.compact, start, now, status, request.queries ]
      begin
        sender.push(spans, true)
      rescue ThreadError
        nil # Full: whoever receives the spans is too slow or gone.
      end
    rescue StandardError => error
      failed(error)
    end

    # Sends from a thread of its own, so a page never waits for it. One per process: Puma's workers
    # are copies of the first process, and a copy has none of its threads.
    def sender
      LOCK.synchronize do
        if @pid != Process.pid
          @pid = Process.pid
          queue = @queue = SizedQueue.new(MAX_WAITING)
          Thread.new { loop { send_spans(*queue.pop) } }
        end
        @queue
      end
    end

    def send_spans(attributes, start, finish, status, queries)
      trace = SecureRandom.hex(16)
      root = SecureRandom.hex(8)
      server = {
        traceId: trace, spanId: root, kind: 2, # SERVER
        name: "#{attributes["http.request.method"]} #{attributes["http.route"]}".strip,
        startTimeUnixNano: start.to_s, endTimeUnixNano: finish.to_s,
        attributes: attributes(attributes), status: { code: status >= 500 ? 2 : 0 }
      }
      spans = queries.map do |query|
        {
          traceId: trace, spanId: SecureRandom.hex(8), parentSpanId: root, kind: 3, # CLIENT
          name: utf8(query.sql)[/\w+/] || "query",
          startTimeUnixNano: query.start.to_s, endTimeUnixNano: query.end.to_s,
          attributes: attributes({
            "db.system.name" => query.system, "db.query.text" => query.sql,
            "code.stacktrace" => query.lines.map { |path, line| %(File "#{path}", line #{line}) }.join("\n").presence
          }.compact),
          status: { code: query.failed ? 2 : 0 }
        }
      end
      body = { resourceSpans: [ {
        resource: { attributes: attributes("service.name" => Rails.application.class.module_parent_name) },
        scopeSpans: [ { scope: { name: "app.tracing" }, spans: [ server, *spans ] } ]
      } ] }
      uri = URI(endpoint)
      Net::HTTP.start(uri.host, uri.port, nil, use_ssl: uri.scheme == "https", open_timeout: 2, read_timeout: 2) do |http|
        http.post(uri.request_uri, JSON.generate(body), "content-type" => "application/json")
      end
    rescue StandardError => error
      failed(error)
    end

    # Tracing must never break the app: an error here only gets a line in the log, the first time.
    def failed(error)
      Rails.logger&.warn("tracing.rb: #{error.class}: #{error.message}") unless @failed
      @failed = true
      nil
    end

    def attributes(values)
      values.map do |key, value|
        { key: key, value: value.is_a?(Integer) ? { intValue: value.to_s } : { stringValue: utf8(value.to_s) } }
      end
    end

    # JSON takes only valid UTF-8, and a query can hold any bytes.
    def utf8(text) = text.dup.force_encoding(Encoding::UTF_8).scrub

    # Nanoseconds since 1970.
    def now = Process.clock_gettime(Process::CLOCK_REALTIME, :nanosecond)
  end

  LOCK = Mutex.new
  # From Rails 7.0 on.
  STATE = defined?(ActiveSupport::IsolatedExecutionState) ? ActiveSupport::IsolatedExecutionState : nil
  ROOT = "#{Rails.root}/".freeze
  VIEWS = [ "#{ROOT}app/views/", "#{ROOT}app/components/" ].freeze
  NOT_OURS = %w[vendor/ node_modules/ bin/ tmp/ config.ru].map { |path| "#{ROOT}#{path}" }.freeze
  ACTION = "/abstract_controller/base.rb"
  DISPATCH = "/action_controller/metal.rb"

  # The outermost middleware: from the first line of Rails that sees a request to the last.
  class Middleware
    def initialize(app)
      @app = app
    end

    def call(env)
      start = Tracing.now
      request = Tracing.current = Request.new([], [])
      status, headers, body = @app.call(env)
      Tracing.finish(env, request, status, start)
      [ status, headers, body ]
    ensure
      Tracing.current = nil
    end
  end

  module RelationLines
    def initialize(...)
      super
      Tracing.built_relation
    end
  end
end

if Tracing.endpoint
  Rails.application.config.middleware.unshift Tracing::Middleware
  ActiveSupport::Notifications.subscribe("sql.active_record") { |event| Tracing.record(event) }
  ActiveSupport.on_load(:active_record) { ActiveRecord::Relation.prepend Tracing::RelationLines }
end
