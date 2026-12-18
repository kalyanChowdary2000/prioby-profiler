# frozen_string_literal: true

# Prioby SDK for Ruby (docs/sdk/spec.md).
# Load with `ruby -rprioby app.rb` (RUBYLIB pointing at this lib/). Does nothing unless PRIOBY_SDK_ENABLED=1.
# Never stops the app: every failure of the SDK is rescued and logged (at most once a minute).
# Reports to Parca's WriteRaw, like the collector:
# - prioby_async: for each pg query or Net::HTTP request, the stack of the method that STARTED it and the time until it
#   completed. With blocking calls the collector already names the method; this matters under a fiber scheduler.
# - prioby_memory: live bytes by allocating method, from ObjectSpace allocation tracing, on for TRACE_S of every flush
#   interval (tracing slows allocation ~3x, NOTES "P15"). Value: bytes of objects allocated in that window and still
#   alive at its end. One frame per sample: ObjectSpace keeps the allocation line, not the stack.
# - prioby_calls (PRIOBY_COUNT=fn1,fn2): calls and time of the methods with these names.
# shortcut: hooks pg and Net::HTTP only.
require "json"
require "net/http"
require "objspace"
require "set"
require "zlib"

module Prioby
  VERSION = "0.1.0"
  TRACE_S = 0.2 # allocation tracing on for this long per flush interval
  HERE = File.expand_path(__dir__)
  @lock = Mutex.new
  @agg = Hash.new { |h, k| h[k] = [0, 0] } # [kind, frames] -> [ns, calls]
  @since = Time.now.to_f
  @warned = 0.0
  @owners = {}
  @tracing = false # allocation tracing is on because of the SDK

  module_function

  def now_ns = Process.clock_gettime(Process::CLOCK_MONOTONIC, :nanosecond)

  # Thread#[] is fiber-local: set while a recorded call runs, so its inner calls are not recorded again
  def record(kind)
    return yield if Thread.current[:prioby_inside]
    frames = begin
      caller_locations(2, 64).reject { |l| l.path&.start_with?(HERE) }.map { |l| [l.label, l.path.to_s, l.lineno] }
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
      @lock.synchronize { e = @agg[[kind, frames]]; e[0] += ns; e[1] += 1 }
    end
  end

  module PGConnection
    %i[exec exec_params async_exec query close].each { |m| define_method(m) { |*a, **k, &b| Prioby.record("db") { super(*a, **k, &b) } } }
  end

  module PGConnect # PG.connect -> PG::Connection.new: connection setup is part of the DB wait
    def new(*a, **k, &b) = Prioby.record("db") { super(*a, **k, &b) }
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
      @lock.synchronize { e = @agg[["call", s[0]]]; e[0] += ns; e[1] += 1 }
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
    { "pg" => -> { require "pg"; PG::Connection.prepend(PGConnection); PG::Connection.singleton_class.prepend(PGConnect) },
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

  def flush(server)
    data = start = nil
    @lock.synchronize { data, start, @agg, @since = @agg, @since, Hash.new { |h, k| h[k] = [0, 0] }, Time.now.to_f }
    now = Time.now.to_f
    by_kind = Hash.new { |h, k| h[k] = [] }
    data.each { |(kind, frames), v| by_kind[kind] << [frames, v] }
    out = by_kind.map do |kind, cells|
      if kind == "call"
        series(labels("prioby_calls"), types: [%w[call_time nanoseconds], %w[calls count]], period: %w[calls count], cells: cells, start: start, dur: now - start)
      else
        series(labels("prioby_async", "kind" => kind), types: [%w[async_wait nanoseconds], %w[calls count]], period: %w[calls count], cells: cells, start: start, dur: now - start)
      end
    end
    mem = memory_cells
    # duration 0: Parca stores it as a snapshot (gauge), not a delta
    out << series(labels("prioby_memory"), types: [%w[inuse_space bytes]], period: %w[space bytes], cells: mem, start: now, dur: 0) unless mem.empty?
    return if out.empty?
    uri = URI("#{server}/api/profiles/writeraw")
    headers = { "content-type" => "application/json" }
    headers["authorization"] = "Bearer #{ENV["PRIOBY_TOKEN"]}" if ENV["PRIOBY_TOKEN"]
    r = Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == "https", open_timeout: 10, read_timeout: 10, write_timeout: 10) do |h|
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
    @server = ENV.fetch("PRIOBY_SERVER", "http://parca:7070")
    @every = Float(ENV.fetch("PRIOBY_FLUSH", "10"))
    hooked = hook
    flush_thread
    Process.singleton_class.prepend(Fork)
    $stderr.puts("prioby: sdk #{VERSION} on, sending to #{@server}; hooks: #{hooked.empty? ? "none" : hooked.join(", ")}; memory: on")
  rescue StandardError, ScriptError => e
    $stderr.puts("prioby: not started: #{e.message}")
  end

  def flush_thread
    Thread.new do
      Thread.current[:prioby_inside] = true # our own WriteRaw POST is not an app call
      Thread.current.report_on_exception = false
      loop do
        sleep([@every - TRACE_S, 0].max)
        @tracing = true
        ObjectSpace.trace_object_allocations_start
        sleep(TRACE_S)
        stop_tracing
        flush(@server)
        ObjectSpace.trace_object_allocations_clear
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
  require "open3"
  require "socket"
  require "tmpdir"
  Dir.mktmpdir do |fake|
    # forced failures: a pg that raises on load, an unreachable server, a bad setting. The app must run to the end.
    File.write(File.join(fake, "pg.rb"), "raise 'broken pg'\n")
    run = ->(env, app) { Open3.capture3({ "PRIOBY_SDK_ENABLED" => "1", "PRIOBY_FLUSH" => "0.5" }.merge(env), RbConfig.ruby, "-I", fake, "-I", __dir__, "-rprioby", "-e", app) }
    out, err, st = run.({ "PRIOBY_SERVER" => "http://127.0.0.1:1" }, "sleep 1.5; puts 'app ok'")
    raise "app stopped: #{err}" unless st.success? && out.include?("app ok")
    raise "startup line: #{err}" unless err.include?("prioby: sdk #{Prioby::VERSION} on, sending to http://127.0.0.1:1; hooks: net-http; memory: on") && err.include?("pg not hooked")
    out, err, st = run.({ "PRIOBY_FLUSH" => "x" }, "puts 'app ok'")
    raise "app stopped: #{err}" unless st.success? && out.include?("app ok") && err.include?("prioby: not started")
    # fork: the child starts its own flush thread and sends; token header and labels on every series
    srv = TCPServer.new("127.0.0.1", 0)
    got = []
    Thread.new do
      loop do
        c = srv.accept
        head = +""
        head << c.gets until head.end_with?("\r\n\r\n")
        body = JSON.parse(c.read(head[/content-length: (\d+)/i, 1].to_i))
        body["series"].each { |x| got << [head[/^authorization: (.*)\r$/i, 1], x["labels"]["labels"].to_h { |l| [l["name"], l["value"]] }] }
        c.write("HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
        c.close
      end
    end
    app = "pid = fork; keep = []; t = Time.now; (keep << Time.now.to_s; sleep 0.001) while Time.now - t < 2; exit!(0) if pid.nil?; Process.wait(pid); puts pid"
    out, err, st = run.({ "PRIOBY_SERVER" => "http://127.0.0.1:#{srv.addr[1]}", "PRIOBY_TOKEN" => "t0k", "PRIOBY_SERVICE" => "check" }, app)
    raise "fork app: #{err}" unless st.success?
    raise "labels: #{got.first}" unless !got.empty? && got.all? { |a, l| a == "Bearer t0k" && l["service"] == "check" && l["sdk_version"] == Prioby::VERSION }
    raise "forked child #{out.strip} sent nothing: #{got.map { |_, l| l["pid"] }}" unless got.any? { |_, l| l["pid"] == out.strip }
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
      agg = Prioby.instance_variable_get(:@agg).select { |(k, _), _| k == "call" }
      by = Hash.new(0)
      agg.each { |(_, fs), (_, n)| raise "caller: \#{fs.map(&:first)}" unless fs.any? { |f| f[0].end_with?("run") }; by[fs[0][0].sub(/^.*[#.]/, "")] += n }
      ns = agg.sum { |_, (t, _)| t }
      puts by.sort.to_h, ns >= 20_000_000
      Prioby.flush(Prioby.instance_variable_get(:@server)) # PRIOBY_FLUSH=60: a timed flush would empty @agg before it is read
    APP
    out, err, st = run.({ "PRIOBY_SERVER" => "http://127.0.0.1:#{srv.addr[1]}", "PRIOBY_FLUSH" => "60", "PRIOBY_COUNT" => "priced, slow,fails,Repo.save,Repo.find,nothere" }, app)
    raise "count app: #{err}" unless st.success? && err.include?("hooks: net-http, count Repo.find Repo.save fails nothere priced slow;")
    want = { "fails" => 1, "find" => 1, "priced" => 1000, "save" => 3, "slow" => 1 }
    raise "count: #{out}" unless out == "#{want}\ntrue\n"
    raise "no prioby_calls sent: #{got.map { |_, l| l["__name__"] }}" unless got.any? { |_, l| l["__name__"] == "prioby_calls" && !l.key?("kind") }
  end
  puts "self-check ok"
elsif ENV["PRIOBY_SDK_ENABLED"] == "1"
  Prioby.start
end
