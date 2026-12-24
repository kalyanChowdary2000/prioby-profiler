# frozen_string_literal: true

# Prioby SDK for Ruby (docs/sdk/spec.md).
# Load with `ruby -rprioby app.rb` (RUBYLIB pointing at this lib/). Does nothing unless PRIOBY_SDK_ENABLED=1.
# Never stops the app: every failure of the SDK is rescued and logged (at most once a minute).
# Reports to Parca's WriteRaw, like the collector:
# - prioby_async: for each pg, mysql2, trilogy query, redis-client command or Net::HTTP request, the stack of the method
#   that STARTED it and the time until it completed. With blocking calls the collector already names the method; this
#   matters under a fiber scheduler, and for the `operation` label of db calls ("SELECT orders", "GET").
# - prioby_memory (only with PRIOBY_MEMORY=1), sample type window_inuse_space: bytes by allocating method, from
#   ObjectSpace allocation tracing, on for TRACE_S of every flush interval (tracing slows allocation ~3x, NOTES "P15").
#   Value: bytes of objects allocated in that window and still alive at its end, not the process's memory in use. One
#   frame per sample: ObjectSpace keeps the allocation line, not the stack. Finding those objects walks the whole heap
#   at every upload (~110 ms per 2 million live objects on one CPU, Ruby 3.3), so it is off unless asked for.
# - prioby_calls (PRIOBY_COUNT=fn1,fn2): calls and time of the methods with these names.
# At exit, one last upload of what was collected since the previous one (EXIT_TIMEOUT_S at most).
# shortcut: hooks pg, mysql2, trilogy, redis-client (and redis 5, built on it) and Net::HTTP only.
require "json"
require "net/http"
require "objspace"
require "set"
require "zlib"

module Prioby
  VERSION = "1.2.1"
  TRACE_S = 0.2 # allocation tracing on for this long per flush interval
  EXIT_TIMEOUT_S = 2 # the last upload at exit: a finished program waits at most this long per network step
  OPS_MAX = 50 # operation labels: the first 50 get their own, later ones are "other" (cardinality)
  SAMPLE = 16 # a call site's first call in each upload window, then 1 call in 16 at random, takes the full stack
  HERE = File.expand_path(__dir__)
  @lock = Mutex.new
  @agg = Hash.new { |h, k| h[k] = [0, 0] } # [kind, operation, frames, site] -> [ns, calls]
  @sites = {} # site [kind, operation, path, line] -> [ns, calls] of its calls without a stack
  @ops = Set.new
  @since = Time.now.to_f
  @warned = 0.0
  @owners = {}
  @tracing = false # allocation tracing is on because of the SDK

  module_function

  def now_ns = Process.clock_gettime(Process::CLOCK_MONOTONIC, :nanosecond)

  # Thread#[] is fiber-local: set while a recorded call runs, so its inner calls are not recorded again.
  # The operation label is Prioby.send(opf, arg) (no lambda per call). Calls and time are exact for every call; the
  # full stack (caller_locations: 10-30 us on a deep stack) only for sampled ones, keyed by the call site (the line
  # that called the library). At upload the unsampled time of a site is shared among its sampled stacks (share).
  def record(kind, opf = nil, arg = nil)
    return yield if Thread.current[:prioby_inside]
    begin
      o = opf && operation(opf, arg)
      l = caller_locations(2, 1)[0]
      site = [kind, o, l&.path, l&.lineno]
      # unlocked read: a call racing the upload samples one more or one less
      frames = caller_locations(2, 64).reject { |x| x.path&.start_with?(HERE) }.map { |x| [x.label, x.path.to_s, x.lineno] } if !@sites.key?(site) || rand(SAMPLE).zero?
    rescue StandardError => e
      warn_once("stack: #{e.message}")
      return yield
    end
    t0 = now_ns
    Thread.current[:prioby_inside] = true
    begin
      yield
    ensure
      Thread.current[:prioby_inside] = nil
      ns = now_ns - t0
      @lock.synchronize do
        e = frames ? @agg[[kind, o, frames, site]] : (@sites[site] ||= [0, 0])
        @sites[site] ||= [0, 0]
        e[0] += ns
        e[1] += 1
      end
    end
  end

  # each site's unsampled time and calls go to its sampled stacks in proportion to their time and calls, in whole parts
  # that sum exactly (as the collector's share); a site with no sampled stack (a race with the upload) gets one frame
  def share(data, sites)
    by = Hash.new { |h, k| h[k] = [] }
    data.each_key { |k| by[k[3]] << data[k] if k[3] }
    sites.each do |site, (ns, n)|
      next if n.zero?
      cells = by.fetch(site) { [data[[site[0], site[1], [["[not sampled]", site[2].to_s, site[3].to_i]], site]]] }
      calls = cells.map(&:last)
      time = cells.map(&:first)
      spread(ns, time.sum.zero? ? calls : time).zip(spread(n, calls), cells) { |x, y, c| c[0] += x; c[1] += y }
    end
    data
  end

  def spread(total, w)
    sum = w.sum.to_f
    return w.each_index.map { |i| i.zero? ? total : 0 } if sum.zero?
    cum = prev = 0
    w.each_index.map do |i|
      cum += w[i]
      at = i == w.size - 1 ? total : (total * cum / sum).floor
      part = at - prev
      prev = at
      part
    end
  end

  def operation(opf, arg)
    o = send(opf, arg)
    return o if o.nil? || @ops.include?(o)
    return "other" if @ops.size >= OPS_MAX
    @ops << o
    o
  rescue StandardError => e
    warn_once("operation: #{e.message}")
    nil
  end

  SQL_VERB = %r{\A(?:[\s(;]|--[^\n]*+|/\*(?:[^*]|\*(?!/))*+\*/)*+([A-Za-z]+)} # possessive: no backtracking
  SQL_FROM = /(?<!\.)\bFROM\s+(?:ONLY\s+)?([[:word:]$."`\[\]]+)/i
  SQL_INTO = /\bINTO\s+([[:word:]$."`\[\]]+)/i
  SQL_TABLE = { "SELECT" => SQL_FROM, "DELETE" => SQL_FROM, "INSERT" => SQL_INTO, "REPLACE" => SQL_INTO,
                "UPDATE" => /\A\s*(?:ONLY\s+)?([[:word:]$."`\[\]]+)/i }.freeze
  SQL_PART = %r{--[^\n]*(\n|\z)|/\*.*?(\*/|\z)|'[^']*('|\z)|"[^"]*("|\z)|`[^`]*(`|\z)|\$\w*\$|\bq'|#(?![>-])}mi # a comment or quoted text with its end, if it has one

  # Is the FROM after this text not the statement's? It is in a comment or a quoted value ('mail from bob'), in IS DISTINCT FROM, or in the
  # brackets of a function (extract(epoch FROM x)). After a backslash, $$, q' or MySQL's # comment it cannot be told: then no table either.
  def elsewhere?(s)
    return true if s.include?("\\")
    s = s.gsub(SQL_PART) { $~.captures.any? { |c| c && !c.empty? } ? " " : "'" }
    open = [] # the brackets open at the end: does a query start in it?
    s.scan(/(\()(\s*(?:SELECT|WITH)\b)?|\)/i) { |b, query| b ? open.push(query) : open.pop }
    s.match?(/'|\bDISTINCT\s*\z/i) || (!open.empty? && !open.last)
  end

  # "SELECT orders": the statement's first word and the table after FROM, INTO or UPDATE (as the Node and Python SDKs). No values.
  def sql_op(q)
    return unless q.is_a?(String) && (m = SQL_VERB.match(q))
    verb = m[1].upcase
    t = nil
    at = 0
    9.times do
      f = SQL_TABLE[verb]&.match(m.post_match, at) or break
      break t = f[1] unless elsewhere?(f.pre_match)
      at = f.end(0)
    end
    (t ? "#{verb} #{t.delete("\"`[]")}" : verb)[0, 80]
  end

  # "GET": the Redis command name, never its keys or values
  def redis_op(c) = (c.is_a?(Array) ? c.first : c).to_s[/\A[A-Za-z][\w.-]*/]&.upcase&.slice(0, 80)

  module PGConnection
    %i[exec exec_params async_exec query close].each do |m|
      opf = m == :close ? nil : :sql_op
      define_method(m) { |*a, **k, &b| Prioby.record("db", opf, a[0]) { super(*a, **k, &b) } }
    end
  end

  module Query # Mysql2::Client#query, Trilogy#query
    def query(*a, **k, &b) = Prioby.record("db", :sql_op, a[0]) { super(*a, **k, &b) }
  end

  module Execute # Mysql2::Statement#execute: a prepared statement, no SQL text
    def execute(*a, **k, &b) = Prioby.record("db") { super(*a, **k, &b) }
  end

  module Connect # PG.connect -> PG::Connection.new, Mysql2::Client.new, Trilogy.new: connection setup is part of the DB wait
    def new(*a, **k, &b) = Prioby.record("db") { super(*a, **k, &b) }
  end

  module RedisCommands # RedisClient (redis-client; redis 5 is built on it): method -> argument holding the command
    { call: 0, call_v: 0, call_once: 0, call_once_v: 0, blocking_call: 1, blocking_call_v: 1, pipelined: nil, multi: nil }.each do |m, i|
      opf = i && :redis_op
      define_method(m) { |*a, **k, &b| Prioby.record("db", opf, i && a[i]) { super(*a, **k, &b) } }
    end
  end

  # PRIOBY_COUNT: each listed method, as it is defined, gets its own TracePoint aimed at it (enable(target:)), so no
  # other method pays anything. shortcut: methods defined before the SDK loads, and classes whose own method_added
  # does not call super, are not counted
  module CountAdded
    private

    def method_added(name)
      Prioby.count_method(self, name, false)
      super
    end
  end

  module CountSingletonAdded
    private

    def singleton_method_added(name)
      Prioby.count_method(self, name, true)
      super
    end
  end

  MODULE_NAME = Module.instance_method(:name)

  def count_method(owner, name, singleton)
    return unless @count&.include?(".#{name}") # every method definition comes here: the cheap test first
    n = name.to_s
    cls = Module === owner ? MODULE_NAME.bind_call(owner).to_s : "" # not owner.name: a class may define its own
    return unless @count.include?(n) || @count.include?("#{cls}.#{n}") || @count.include?("#{cls.split("::").last}.#{n}")
    tp = TracePoint.new(:call, :return) { |t| counted(t.event) }
    tp.enable(target: singleton ? owner.method(name) : owner.instance_method(name))
    @count_tps << tp
  rescue StandardError, ScriptError => e
    warn_once("count #{n}: #{e.message}")
  end

  # a TracePoint block must never raise into the app; :return also comes when the method raises
  def counted(event)
    starts = (Thread.current[:prioby_count] ||= [])
    if event == :call
      starts << [caller_locations(1, 64).reject { |l| l.path&.start_with?(HERE) }.map { |l| [l.label, l.path.to_s, l.lineno] }, now_ns]
    elsif (s = starts.pop)
      ns = now_ns - s[1]
      @lock.synchronize { e = @agg[["call", nil, s[0]]]; e[0] += ns; e[1] += 1 }
    end
  rescue StandardError => e
    warn_once("count: #{e.message}")
  end

  module HTTP
    def start(*a, &b) = b ? Prioby.record("http") { super(*a, &b) } : super # block form: connect + requests + finish
    def request(*a, &b) = Prioby.record("http") { super(*a, &b) }
  end

  # Process._fork runs for every fork (Puma cluster, Unicorn, Sidekiq swarm, Resque): the child starts its own flush thread
  module Fork
    def _fork
      pid = super
      Prioby.after_fork if pid.zero?
      pid
    end
  end

  def hook
    hooked = []
    { "pg" => -> { require "pg"; PG::Connection.prepend(PGConnection); PG::Connection.singleton_class.prepend(Connect) },
      "mysql2" => -> { require "mysql2"; Mysql2::Client.prepend(Query); Mysql2::Client.singleton_class.prepend(Connect); Mysql2::Statement.prepend(Execute) },
      "trilogy" => -> { require "trilogy"; Trilogy.prepend(Query); Trilogy.singleton_class.prepend(Connect) },
      "redis-client" => -> { require "redis_client"; RedisClient.prepend(RedisCommands) },
      "net-http" => -> { Net::HTTP.prepend(HTTP) } }.each do |name, fn|
      fn.call
      hooked << name
    rescue LoadError
      nil # the app does not use it
    rescue StandardError, ScriptError => e # a library version we do not know: skip it, never stop the app
      warn_once("#{name} not hooked: #{e.message}")
    end
    names = ENV.fetch("PRIOBY_COUNT", "").split(",").map(&:strip).reject(&:empty?)
    unless names.empty?
      @count = names.to_set.merge(names.map { |x| ".#{x.split(".").last}" })
      @count_tps = []
      Module.prepend(CountAdded)
      BasicObject.prepend(CountSingletonAdded)
      hooked << "count #{names.sort.join(" ")}"
    end
    hooked
  end

  # allocation line -> the innermost method/block that owns it, from the file's compiled instruction sequences
  def owner(path, line)
    m = (@owners[path] ||= begin
      map = {}
      todo = [RubyVM::InstructionSequence.compile_file(path)]
      until todo.empty? # outer first, so blocks and inner methods overwrite the lines they own
        q = todo.shift
        q.trace_points.each { |ln, _| map[ln] = q.label }
        q.each_child { |c| todo << c }
      end
      map
    rescue StandardError, SyntaxError
      {}
    end)
    m[line] || "<main>"
  end

  def memory_cells
    by = Hash.new(0)
    ObjectSpace.each_object do |o|
      path = ObjectSpace.allocation_sourcefile(o)
      next unless path && !path.start_with?(HERE)
      line = ObjectSpace.allocation_sourceline(o)
      by[[owner(path, line), path, line]] += ObjectSpace.memsize_of(o)
    end
    by.map { |f, bytes| [[f], [bytes]] }
  end

  def labels(name, extra = {})
    l = { "__name__" => name, "comm" => read("/proc/self/comm").strip, "pid" => Process.pid.to_s, "sdk_version" => VERSION }.merge(extra)
    l["comm"] = "ruby" if l["comm"].empty?
    # cgroup v2 with a private namespace hides the id in /proc/self/cgroup; Docker's /etc/hostname mount still names it
    cid = read("/proc/self/cgroup")[/[0-9a-f]{64}/] || read("/proc/self/mountinfo")[%r{containers/([0-9a-f]{64})/}, 1]
    l["container_id"] = cid if cid
    l["version"] = ENV["PRIOBY_VERSION"] if ENV["PRIOBY_VERSION"]
    l["service"] = ENV["PRIOBY_SERVICE"] if ENV["PRIOBY_SERVICE"]
    { "labels" => l.keys.sort.map { |k| { "name" => k, "value" => l[k] } } }
  end

  def series(labels, **prof)
    { "labels" => labels, "samples" => [{ "rawProfile" => [Zlib.gzip(pprof(**prof))].pack("m0") }] }
  end

  def flush(server, timeout: 10, memory: true)
    data = start = sites = nil
    @lock.synchronize { data, sites, start, @agg, @sites, @since = @agg, @sites, @since, Hash.new { |h, k| h[k] = [0, 0] }, {}, Time.now.to_f }
    share(data, sites)
    now = Time.now.to_f
    groups = Hash.new { |h, k| h[k] = [] } # one series per kind and operation
    data.each { |(kind, op, frames), v| groups[[kind, op]] << [frames, v] }
    out = groups.map do |(kind, op), cells|
      if kind == "call"
        series(labels("prioby_calls"), types: [%w[call_time nanoseconds], %w[calls count]], period: %w[calls count], cells: cells, start: start, dur: now - start)
      else
        series(labels("prioby_async", { "kind" => kind, "operation" => op }.compact), types: [%w[async_wait nanoseconds], %w[calls count]], period: %w[calls count], cells: cells, start: start, dur: now - start)
      end
    end
    mem = memory && @memory ? memory_cells : []
    # duration 0: Parca stores it as a snapshot (gauge), not a delta. Not inuse_space: only the window's objects
    out << series(labels("prioby_memory"), types: [%w[window_inuse_space bytes]], period: %w[space bytes], cells: mem, start: now, dur: 0) unless mem.empty?
    return if out.empty?
    uri = URI("#{server}/api/profiles/writeraw")
    headers = { "content-type" => "application/json" }
    headers["authorization"] = "Bearer #{ENV["PRIOBY_TOKEN"]}" if ENV["PRIOBY_TOKEN"]
    r = Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == "https", open_timeout: timeout, read_timeout: timeout, write_timeout: timeout) do |h|
      h.post(uri.request_uri, JSON.generate("series" => out), headers)
    end
    warn_once("writeraw: #{r.code} #{r.body.to_s[0, 200]}") unless r.is_a?(Net::HTTPSuccess)
  rescue StandardError => e # drop the batch; never block the app
    warn_once("writeraw: #{e.message}")
  end

  def warn_once(msg)
    return if Time.now.to_f - @warned < 60
    @warned = Time.now.to_f
    $stderr.puts("prioby: #{msg}")
  end

  def read(p)
    File.read(p)
  rescue StandardError
    ""
  end

  def start
    @server = server_url(ENV.fetch("PRIOBY_SERVER", "http://parca:7070"))
    @every = Float(ENV.fetch("PRIOBY_FLUSH", "10").strip.delete_suffix("s"), exception: false) # "10" or "10s"
    unless @every && @every > 0 && @every <= 86_400 # unreadable, 0 or negative (0 would spin a CPU)
      $stderr.puts "prioby: PRIOBY_FLUSH=#{ENV["PRIOBY_FLUSH"]} is not seconds between 0 and 86400: using 10"
      @every = 10.0
    end
    @memory = ENV["PRIOBY_MEMORY"] == "1"
    hooked = hook
    flush_thread
    Process.singleton_class.prepend(Fork)
    at_exit do # a forked child inherits it and sends its own last batch (not after exit!)
      Thread.current[:prioby_inside] = true # our own upload is not an app call
      flush(@server, timeout: EXIT_TIMEOUT_S, memory: false)
    end
    $stderr.puts("prioby: sdk #{VERSION} on, sending to #{@server}; hooks: #{hooked.empty? ? "none" : hooked.join(", ")}; memory: #{@memory ? "on" : "off"}")
  rescue StandardError, ScriptError => e
    $stderr.puts("prioby: not started: #{e.message}")
  end

  # "parca:7070/" -> "http://parca:7070", as the collector and the page take it
  def server_url(s)
    s = s.strip.sub(%r{/+\z}, "")
    s.include?("://") ? s : "http://#{s}"
  end

  def flush_thread
    Thread.new do
      Thread.current[:prioby_inside] = true # our own WriteRaw POST is not an app call
      Thread.current.report_on_exception = false
      loop do
        sleep([@every - (@memory ? TRACE_S : 0), 0].max)
        if @memory
          @tracing = true
          ObjectSpace.trace_object_allocations_start
          sleep(TRACE_S)
          stop_tracing
        end
        flush(@server)
        ObjectSpace.trace_object_allocations_clear if @memory
      rescue StandardError, ScriptError => e # never stop the app
        stop_tracing
        warn_once("flush: #{e.message}")
      end
    end
  end

  def stop_tracing
    return unless @tracing
    @tracing = false
    ObjectSpace.trace_object_allocations_stop
  end

  def after_fork
    @lock = Mutex.new
    @agg = Hash.new { |h, k| h[k] = [0, 0] } # the parent sends what it collected
    @sites = {}
    @since = Time.now.to_f
    stop_tracing # forked inside the parent's tracing window: do not keep tracing in the child
    flush_thread
  rescue StandardError => e
    warn_once("after fork: #{e.message}")
  end

  # --- minimal pprof (profile.proto) encoder: the fields the collector writes ---
  def varint(n, o)
    while n > 127
      o << ((n & 127) | 128)
      n >>= 7
    end
    o << n
  end

  def u(no, n, o)
    return if n.zero?
    varint(no << 3, o)
    varint(n, o)
  end

  def bytes(no, b, o)
    varint((no << 3) | 2, o)
    varint(b.bytesize, o)
    o << b
  end

  def packed(no, ns, o)
    t = +"".b
    ns.each { |n| varint(n, t) }
    bytes(no, t, o)
  end

  def pprof(types:, period:, cells:, start:, dur:)
    strings = [""]
    sidx = { "" => 0 }
    s = ->(x) { sidx[x] ||= (strings << x; strings.size - 1) }
    vt = ->(t, unit) { o = +"".b; u(1, s.(t), o); u(2, s.(unit), o); o }
    out = +"".b
    funcs = {}
    locs = {}
    types.each { |t, unit| bytes(1, vt.(t, unit), out) }
    cells.each do |frames, values|
      ids = frames.map do |fn, file, line|
        fid = (funcs[[fn, file]] ||= funcs.size + 1)
        (locs[[fn, file, line]] ||= [locs.size + 1, fid, line])[0]
      end
      smp = +"".b
      packed(1, ids, smp)
      packed(2, values, smp)
      bytes(2, smp, out)
    end
    locs.each_value do |lid, fid, line|
      ln = +"".b
      u(1, fid, ln)
      u(2, line, ln)
      lo = +"".b
      u(1, lid, lo)
      bytes(4, ln, lo)
      bytes(4, lo, out)
    end
    funcs.each do |(fn, file), fid|
      fo = +"".b
      u(1, fid, fo)
      u(2, s.(fn), fo)
      u(3, s.(fn), fo)
      u(4, s.(file), fo)
      bytes(5, fo, out)
    end
    pt = vt.(*period)
    strings.each { |x| bytes(6, x.b, out) }
    u(9, (start * 1e9).to_i, out)
    u(10, (dur * 1e9).to_i, out)
    bytes(11, pt, out)
    u(12, 1, out)
    out
  end
end

if $PROGRAM_NAME == __FILE__ # self-check: ruby sdk/ruby/lib/prioby.rb
  o = +"".b
  Prioby.varint(300, o)
  raise "varint" unless o == "\xAC\x02".b
  p = Prioby.pprof(types: [%w[async_wait nanoseconds], %w[calls count]], period: %w[calls count], cells: [[[["list_products", "a.rb", 3]], [5_000_000, 2]]], start: 1.0, dur: 10.0)
  raise "pprof" unless p.include?("list_products") && p.include?("async_wait")
  raise "owner" unless Prioby.owner(__FILE__, __LINE__) == "<main>"
  raise "sql_op" unless Prioby.sql_op('/* x */ select a from "public"."orders" where id = $1') == "SELECT public.orders" && Prioby.sql_op("  UPDATE `carts` SET n = 1") == "UPDATE carts"
  raise "sql_op: a word of a value" unless Prioby.sql_op("SELECT 'hello from alice@x' AS note") == "SELECT"
  raise "sql_op" unless Prioby.sql_op("SELECT extract(epoch FROM at), count(*) FILTER (WHERE title LIKE '%from bob%') FROM posts") == "SELECT posts"
  raise "sql_op: a comment" unless Prioby.sql_op("SELECT a -- the customer's note\n, 'a gift from anna' FROM orders") == "SELECT orders"
  raise "sql_op: a comment" unless ["SELECT /* don't */ 'a gift from anna' AS note", "SELECT 1 # don't\n, 'a gift from anna' FROM orders"].all? { |q| Prioby.sql_op(q) == "SELECT" }
  raise "sql_op" unless Prioby.sql_op("SELECT b IS DISTINCT FROM 4711, substring(lower(c) from 4711) FROM ONLY größe") == "SELECT größe"
  raise "sql_op" unless Prioby.sql_op("INSERT INTO items(a) VALUES (1)") == "INSERT items" && Prioby.sql_op("BEGIN") == "BEGIN" && Prioby.sql_op(nil).nil?
  rule = "#{"-" * 60}\n-- open orders\n#{"-" * 60}\n" # a boxed comment: a pattern that backtracks takes minutes
  raise "sql_op" unless Prioby.sql_op("#{rule}(SELECT a FROM orders) UNION (SELECT 1)") == "SELECT orders" && Prioby.sql_op("#{rule}?").nil?
  raise "redis_op" unless Prioby.redis_op(:hget) == "HGET" && Prioby.redis_op("CLIENT SETNAME") == "CLIENT" && Prioby.redis_op(nil).nil?
  require "open3"
  require "socket"
  require "tmpdir"
  Dir.mktmpdir do |fake|
    # forced failures: a pg that raises on load, an unreachable server, a bad setting. The app must run to the end.
    File.write(File.join(fake, "pg.rb"), "raise 'broken pg'\n")
    run = ->(env, app) { Open3.capture3({ "PRIOBY_SDK_ENABLED" => "1", "PRIOBY_FLUSH" => "0.5" }.merge(env), RbConfig.ruby, "-I", fake, "-I", __dir__, "-rprioby", "-e", app) }
    out, err, st = run.({ "PRIOBY_SERVER" => "http://127.0.0.1:1", "PRIOBY_MEMORY" => "1" }, "sleep 1.5; puts 'app ok'")
    raise "app stopped: #{err}" unless st.success? && out.include?("app ok")
    raise "startup line: #{err}" unless err.include?("prioby: sdk #{Prioby::VERSION} on, sending to http://127.0.0.1:1; hooks: net-http; memory: on\n") && err.include?("pg not hooked")
    out, err, st = run.({ "PRIOBY_FLUSH" => "x", "PRIOBY_SERVER" => "127.0.0.1:1/" }, "puts 'app ok'")
    raise "bad PRIOBY_FLUSH: #{err}" unless st.success? && out.include?("app ok") && err.include?("PRIOBY_FLUSH=x is not seconds between 0 and 86400: using 10\n") && err.include?("on, sending to http://127.0.0.1:1;")
    _, err, = run.({ "PRIOBY_FLUSH" => "10s" }, "")
    raise "PRIOBY_FLUSH=10s: #{err}" if err.include?("PRIOBY_FLUSH") || !err.include?("prioby: sdk ")
    # fork: the child starts its own flush thread and sends; token header and labels on every series. PRIOBY_SERVER
    # without a scheme and with a trailing slash, as the collector's PARCA takes it
    srv = TCPServer.new("127.0.0.1", 0)
    got = []
    Thread.new do
      loop do
        c = srv.accept
        head = +""
        head << c.gets until head.end_with?("\r\n\r\n")
        if head.start_with?("POST") # the hooks app's Net::HTTP.get only needs an answer
          body = JSON.parse(c.read(head[/content-length: (\d+)/i, 1].to_i))
          body["series"].each do |x|
            got << [head[/^authorization: (.*)\r$/i, 1], x["labels"]["labels"].to_h { |l| [l["name"], l["value"]] }, Zlib.gunzip(x["samples"][0]["rawProfile"].unpack1("m0"))]
          end
        end
        c.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
        c.close
      end
    end
    app = "pid = fork; keep = []; t = Time.now; (keep << Time.now.to_s; sleep 0.001) while Time.now - t < 2; exit!(0) if pid.nil?; Process.wait(pid); puts pid"
    out, err, st = run.({ "PRIOBY_SERVER" => "127.0.0.1:#{srv.addr[1]}/", "PRIOBY_TOKEN" => "t0k", "PRIOBY_SERVICE" => "check", "PRIOBY_MEMORY" => "1" }, app)
    raise "fork app: #{err}" unless st.success?
    raise "labels: #{got.first}" unless !got.empty? && got.all? { |a, l| a == "Bearer t0k" && l["service"] == "check" && l["sdk_version"] == Prioby::VERSION }
    raise "forked child #{out.strip} sent nothing: #{got.map { |_, l| l["pid"] }}" unless got.any? { |_, l| l["pid"] == out.strip }
    raise "no prioby_memory" unless got.any? { |_, l, prof| l["__name__"] == "prioby_memory" && prof.include?("window_inuse_space") }
    # PRIOBY_COUNT: 1000 + 1 + 1 + 3 + 1 calls (a top-level method, a slow one, one that raises, an instance method of a
    # class, a singleton method), at least 20 ms; nothing for a name that is never defined or a method not listed
    got.clear
    app = <<~APP
      def priced(n) = n * 2
      def slow = sleep(0.02)
      def fails = raise("no")
      def other = 1
      module Shop; class Repo; def save = 1; def self.find = 1; end; end
      def run
        1000.times { |i| priced(i) }
        slow
        begin; fails; rescue; end
        3.times { Shop::Repo.new.save }
        Shop::Repo.find
        other
      end
      run
      agg = Prioby.instance_variable_get(:@agg).select { |(k, _, _), _| k == "call" }
      by = Hash.new(0)
      agg.each { |(_, _, fs), (_, n)| raise "caller: \#{fs.map(&:first)}" unless fs.any? { |f| f[0].end_with?("run") }; by[fs[0][0].sub(/^.*[#.]/, "")] += n }
      ns = agg.sum { |_, (t, _)| t }
      puts by.sort.to_h, ns >= 20_000_000
    APP
    # PRIOBY_FLUSH=60: what is sent comes from the last upload at exit
    out, err, st = run.({ "PRIOBY_SERVER" => "http://127.0.0.1:#{srv.addr[1]}", "PRIOBY_FLUSH" => "60", "PRIOBY_COUNT" => "priced, slow,fails,Repo.save,Repo.find,nothere" }, app)
    raise "count app: #{err}" unless st.success? && err.include?("hooks: net-http, count Repo.find Repo.save fails nothere priced slow; memory: off\n")
    want = { "fails" => 1, "find" => 1, "priced" => 1000, "save" => 3, "slow" => 1 }
    raise "count: #{out}" unless out == "#{want}\ntrue\n"
    raise "no prioby_calls sent: #{got.map { |_, l| l["__name__"] }}" unless got.any? { |_, l| l["__name__"] == "prioby_calls" && !l.key?("kind") }
    raise "memory sent while off" if got.any? { |_, l| l["__name__"] == "prioby_memory" }
    # each hook's recording path, with fake pg, mysql2, trilogy and redis-client and a real Net::HTTP: callers, calls
    # and operation labels (60 more statements: 50 labels in all, then "other"), sent by the last upload at exit.
    # 200 calls from one site: stacks sampled, calls and time exact after share
    got.clear
    Dir.mktmpdir do |libs|
      File.write(File.join(libs, "pg.rb"), "module PG; class Connection; def exec(*) = sleep(0.002); alias exec_params exec; alias async_exec exec; alias query exec; def close = nil; end; def self.connect = Connection.new; end\n")
      File.write(File.join(libs, "mysql2.rb"), "module Mysql2; class Client; def initialize(opts = {}) = nil; def query(sql, opts = {}) = sleep(0.002); end; class Statement; def execute(*) = sleep(0.002); end; end\n")
      File.write(File.join(libs, "trilogy.rb"), "class Trilogy; def initialize(opts = {}) = nil; def query(sql) = sleep(0.002); end\n")
      File.write(File.join(libs, "redis_client.rb"), "class RedisClient; def call(*c, **k) = sleep(0.002); def call_v(c) = sleep(0.002); def pipelined = (yield self; sleep(0.002)); end\n")
      app = <<~'APP'
        def list_orders(c) = c.exec('SELECT * FROM "orders" WHERE id = $1', [1])
        def save_item(m) = m.query("INSERT INTO items VALUES (1)", symbolize_keys: true)
        def visits(t) = t.query("select count(*) from visits")
        def cached_cart(r) = (r.call("GET", "cart:1"); r.call_v([:hget, "h", "f"]); r.pipelined { |p| p.call("SET", "a", 1) })
        def shipping_quote = Net::HTTP.get(URI("#{ENV["PRIOBY_SERVER"]}/quote"))
        c = PG.connect
        list_orders(c); save_item(Mysql2::Client.new(host: "x")); visits(Trilogy.new); cached_cart(RedisClient.new); shipping_quote
        def hot(c) = c.exec("SELECT * FROM hot")
        def hot_a(c) = hot(c)
        def hot_b(c) = hot(c)
        t = Prioby.now_ns
        100.times { hot_a(c); hot_b(c) }
        t = Prioby.now_ns - t
        60.times { |i| c.exec("select * from t#{i}") }
        agg = Prioby.instance_variable_get(:@agg)
        sampled = agg.count { |(_, op), _| op == "SELECT hot" }
        raise "hot: #{sampled} stacks sampled of 200 calls" unless sampled.between?(2, 60)
        Prioby.share(agg, Prioby.instance_variable_get(:@sites))
        hot = agg.select { |(_, op), _| op == "SELECT hot" }
        raise "hot: #{hot.values}" unless hot.values.sum(&:last) == 200 && hot.values.sum(&:first).between?(400_000_000, t) && hot.keys.all? { |k| k[2].any? { |f| f[0].end_with?("hot") } }
        by = Hash.new { |h, k| h[k] = [0, []] }
        agg.each { |(kind, op, fs), (_, n)| e = by[[kind, op].compact.join(" ")]; e[0] += n; e[1] |= fs.map(&:first) }
        { "db SELECT orders" => "list_orders", "db INSERT items" => "save_item", "db SELECT visits" => "visits", "db GET" => "cached_cart",
          "db HGET" => "cached_cart", "http" => "shipping_quote" }.each do |k, fn|
          raise "#{k}: #{by[k]}" unless by[k][0] == 1 && by[k][1].any? { |l| l.end_with?(fn) }
        end
        raise "db: #{by["db"]}" unless by["db"][0] == 4 && by["db"][1].any? { |l| l.end_with?("cached_cart") } # 3 connects, the pipeline
        ops = by.keys.select { |k| k.start_with?("db ") }
        raise "ops: #{ops}" unless ops.size == Prioby::OPS_MAX + 1 && by["db other"][0] == 16
        puts "hooks ok"
      APP
      out, err, st = Open3.capture3({ "PRIOBY_SDK_ENABLED" => "1", "PRIOBY_FLUSH" => "60", "PRIOBY_SERVER" => "http://127.0.0.1:#{srv.addr[1]}" },
                                    RbConfig.ruby, "-I", libs, "-I", __dir__, "-rprioby", "-e", app)
      raise "hooks app: #{out} #{err}" unless st.success? && out.include?("hooks ok") && err.include?("hooks: pg, mysql2, trilogy, redis-client, net-http;")
      sent = got.map { |_, l| [l["__name__"], l["kind"], l["operation"]].compact.join(" ") }
      raise "hooks sent: #{sent}" unless (["prioby_async db SELECT orders", "prioby_async db GET", "prioby_async http", "prioby_async db"] - sent).empty?
    end
  end
  puts "self-check ok"
elsif ENV["PRIOBY_SDK_ENABLED"] == "1"
  Prioby.start
end
