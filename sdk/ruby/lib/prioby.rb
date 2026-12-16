# frozen_string_literal: true

# Prioby SDK for Ruby (L3, docs/sdk-spec.md).
# Load with `ruby -rprioby app.rb` (RUBYLIB pointing at this lib/). Does nothing unless PRIOBY_SDK_ENABLED=1.
# Reports to Parca's WriteRaw, like the collector:
# - prioby_async: for each pg query or Net::HTTP request, the stack of the method that STARTED it and the time until it
#   completed. With blocking calls the collector already names the method; this matters under a fiber scheduler.
# - prioby_memory: live bytes by allocating method, from ObjectSpace allocation tracing, on for TRACE_S of every flush
#   interval (tracing slows allocation ~3x, NOTES "P15"). Value: bytes of objects allocated in that window and still
#   alive at its end. One frame per sample: ObjectSpace keeps the allocation line, not the stack.
# shortcut: hooks pg and Net::HTTP only; no call counts yet (spec §6).
require "json"
require "net/http"
require "objspace"
require "zlib"

module Prioby
  TRACE_S = 0.2 # allocation tracing on for this long per flush interval
  HERE = File.expand_path(__dir__)
  @lock = Mutex.new
  @agg = Hash.new { |h, k| h[k] = [0, 0] } # [kind, frames] -> [ns, calls]
  @since = Time.now.to_f
  @warned = 0.0
  @owners = {}

  module_function

  def now_ns = Process.clock_gettime(Process::CLOCK_MONOTONIC, :nanosecond)

  # Thread#[] is fiber-local: set while a recorded call runs, so its inner calls are not recorded again
  def record(kind)
    return yield if Thread.current[:prioby_inside]
    frames = caller_locations(2, 64).reject { |l| l.path&.start_with?(HERE) }.map { |l| [l.label, l.path.to_s, l.lineno] }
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

  module HTTP
    def start(*a, &b) = b ? Prioby.record("http") { super(*a, &b) } : super # block form: connect + requests + finish
    def request(*a, &b) = Prioby.record("http") { super(*a, &b) }
  end

  def hook
    begin
      require "pg"
      PG::Connection.prepend(PGConnection)
      PG::Connection.singleton_class.prepend(PGConnect)
    rescue LoadError
      nil # app does not use pg
    end
    Net::HTTP.prepend(HTTP)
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
    l = { "__name__" => name, "comm" => read("/proc/self/comm").strip, "pid" => Process.pid.to_s }.merge(extra)
    l["comm"] = "ruby" if l["comm"].empty?
    # cgroup v2 with a private namespace hides the id in /proc/self/cgroup; Docker's /etc/hostname mount still names it
    cid = read("/proc/self/cgroup")[/[0-9a-f]{64}/] || read("/proc/self/mountinfo")[%r{containers/([0-9a-f]{64})/}, 1]
    l["container_id"] = cid if cid
    l["version"] = ENV["PRIOBY_VERSION"] if ENV["PRIOBY_VERSION"]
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
      series(labels("prioby_async", "kind" => kind), types: [%w[async_wait nanoseconds], %w[calls count]], period: %w[calls count], cells: cells, start: start, dur: now - start)
    end
    mem = memory_cells
    # duration 0: Parca stores it as a snapshot (gauge), not a delta
    out << series(labels("prioby_memory"), types: [%w[inuse_space bytes]], period: %w[space bytes], cells: mem, start: now, dur: 0) unless mem.empty?
    return if out.empty?
    uri = URI("#{server}/api/profiles/writeraw")
    r = Net::HTTP.post(uri, JSON.generate("series" => out), "content-type" => "application/json")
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
    server = ENV.fetch("PRIOBY_SERVER", "http://parca:7070")
    every = Float(ENV.fetch("PRIOBY_FLUSH", "10"))
    hook
    Thread.new do
      Thread.current[:prioby_inside] = true # our own WriteRaw POST is not an app call
      loop do
        sleep([every - TRACE_S, 0].max)
        ObjectSpace.trace_object_allocations_start
        sleep(TRACE_S)
        ObjectSpace.trace_object_allocations_stop
        flush(server)
        ObjectSpace.trace_object_allocations_clear
      end
    end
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
  puts "self-check ok"
elsif ENV["PRIOBY_SDK_ENABLED"] == "1"
  Prioby.start
end
