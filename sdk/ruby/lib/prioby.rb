# frozen_string_literal: true

# Prioby SDK for Ruby (docs/sdk/ruby.md, docs/sdk/spec.md): this one file.
# Load with `ruby -r/opt/prioby/prioby.rb app.rb`, or with RUBYOPT=-r/opt/prioby/prioby.rb and any start command. Does nothing unless PRIOBY_SDK_ENABLED=1.
# Never stops the app: every failure of the SDK is rescued and logged (at most once a minute).
# Loads nothing before it has data to send, and hooks a library when the app has loaded it: a default gem (uri, json) loaded before Bundler,
# in another version than Gemfile.lock has, stops the app.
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
# At exit, one last upload of what was collected since the previous one (EXIT_S at most).
# shortcut: hooks pg, mysql2, trilogy, redis-client (and redis 5, built on it) and Net::HTTP only.
if __FILE__ != "<internal:prioby>" && !defined?(Prioby) # it may come twice: from RUBYOPT and from the Gemfile
  if ENV["PRIOBY_SDK_ENABLED"] == "1" && (RUBY_ENGINE != "ruby" || RUBY_VERSION < "3.1") # Ruby 2.7 must be able to parse this file to get here
    STDERR.puts("prioby: not started: the SDK needs CRuby 3.1 or newer, this is #{RUBY_ENGINE} #{RUBY_VERSION}") rescue nil # say, below
  elsif ENV["PRIOBY_SDK_ENABLED"] == "1" || $PROGRAM_NAME == __FILE__
    # Runs itself once more under this name: in a stack such a file is nobody's app code, neither for the Prioby page (a wait belongs to
    # the deepest function in the app's own files) nor for a gem that looks for the file that required it (Sinatra). In a copy of the
    # binding: variables of this file must not become those of the app's main program
    eval(File.read(__FILE__, encoding: "UTF-8"), TOPLEVEL_BINDING.dup, "<internal:prioby>")
    Prioby.start unless $PROGRAM_NAME == __FILE__
  elsif !ENV["PRIOBY_SDK_ENABLED"].to_s.match?(/\A(0|false|no|off|)\z/i)
    STDERR.puts("prioby: off: PRIOBY_SDK_ENABLED=#{ENV["PRIOBY_SDK_ENABLED"].inspect}, only 1 switches the SDK on") rescue nil
  end
end

module Prioby
  VERSION = "1.3.0"
  TRACE_S = 0.2 # allocation tracing on for this long per flush interval
  UPLOAD_S = 30 # an upload's time limit: most of it can be the wait for the app's threads (gzip, below)
  EXIT_S = 2 # the last upload at exit: a finished program waits at most this long
  STACKS_S = 100.0 # stacks a second for the whole process (3 us at 10 frames, 50 to 80 in a Rails app's 150); every call is timed and counted
  FRAMES = 256 # a query in a Rails view or callback has its controller's action more than 64 frames up
  STACKS_MAX = 1000 # different stacks per series and upload: a long PRIOBY_FLUSH does not fill the memory
  OPS_MAX = 50 # operation labels: the first 50 get their own, later ones are "other" (cardinality)
  KNOWN_MAX = 1000 # statements whose series is remembered, and prepared statements per connection
  COUNT_MAX = 5000 # series, with a counted method each: 7 MB, and 3 ms a second
  # What the SDK's own code could raise in the app's threads (in a Ractor always: Ractor::Error, nothing is recorded there). Not
  # StandardError: that is also what Timeout or Thread#raise throws into the app's thread at that moment, and it must arrive
  FAULTS = [NameError, TypeError, ArgumentError, IndexError, RangeError, EncodingError, RegexpError, ThreadError, FrozenError, Ractor::Error].freeze
  RANDOM = Random.new # its own: the app's rand after srand(42) stays what it was
  SERIES = {} # [kind, operation] or [:call, id of a method's code] => Series
  KNOWN = {} # hash of an SQL text, a Redis command, or a kind => Series
  LIBRARY = %r{/gems/|/lib/ruby/|\A<|\A\z} # files that are not the app's
  OWN = Hash.new { |h, path| h[path] = !LIBRARY.match?(path.to_s) }.compare_by_identity # file => is it the app's? For one upload

  # The calls of one kind and operation, or of one counted method. There is no lock (a Mutex cannot be taken in a signal handler): Ruby
  # changes threads and runs signal handlers only at a method call's return or a jump back, so between two of those nothing else runs.
  class Series
    attr_reader :kind, :op, :calls

    def initialize(kind, op)
      @kind = kind
      @op = op
      @ns = @n = @calls = 0
      @stacks = {} # hash of the frames => [ns, calls, frames]; ns and calls times the calls it stands for, in thousandths
      @chance = 1.0
      @most = STACKS_S
    end

    # Take this call's stack? nil, or [how many calls it stands for, in thousandths, the stack from the caller of the hooked method on, its
    # hash]. The chance comes from the last second's calls, and falls with this second's when they pass the series' share: a burst from two
    # places is split between both.
    def pick
      n = @calls += 1
      p = n > @most ? [@chance, @most / n].min : @chance
      p = 1 if p >= 1 || (@stacks.empty? && n <= @most.ceil) # one at least for each upload; it is there only when its call has ended
      return if p < 1 && RANDOM.rand >= p
      stack = caller_locations(3, FRAMES) || []
      names = []
      stack.each do |l| # here and not after the call: by then it is out of the CPU's caches
        names << l.base_label << (path = l.path)
        names << l.lineno if OWN[path] # to find a line is a quarter of a stack's cost: a library's frame shows that of its first call
      end
      [(1000 / p).round, stack, names.hash]
    end

    # the next second's share of the stacks: `most` of them; `rate`: the calls of the last second
    def share(rate, most)
      @calls = 0
      @most = most
      @chance = rate > most ? most / rate : 1.0
    end

    def add(ns, n, picked)
      @ns += ns
      @n += n
      return unless picked
      weight, stack, key = picked
      e = @stacks[key] || (@stacks[key] = [0, 0, stack] if @stacks.size < STACKS_MAX) or return
      e[0] += ns * weight
      e[1] += n * weight
    end

    # What was added since the last time, as [stack, [ns, calls]]. The totals are exact; they are split as the stacks taken say, which is
    # exact too when every call's was.
    def take
      ns, n, stacks = @ns, @n, @stacks
      @ns = @n = 0
      @stacks = {}
      return [] if n.zero? && ns.zero?
      times, calls, taken = stacks.empty? ? [[1], [1], [nil]] : stacks.values.transpose
      taken.zip(Prioby.spread(ns, times.sum.zero? ? calls : times).zip(Prioby.spread(n, calls)))
    end
  end

  module_function

  def now_ns
    Process.clock_gettime(Process::CLOCK_MONOTONIC, :nanosecond)
  end

  # Runs a library's call and records it: `what` is its SQL text, Redis command or Series, `b` the block the app gave it, `n` the calls to
  # count (nil: 1 if it fails, else 0). Called by the hooked method itself, whose caller is the first frame of the stack.
  # Thread#[] is fiber-local: set while a recorded call runs, so its inner calls are not recorded again.
  def record(kind, what = nil, b = nil, n = 1)
    fiber = Thread.current
    return yield(b) if fiber[:prioby]
    begin
      t0 = now_ns
      s = series(kind, what)
      share_out(t0) if t0 >= @second
      t0 = now_ns if (picked = s.pick)
    rescue *FAULTS => e
      s = nil
      warn_once("record: #{e.message}")
    end
    return yield(b) unless s
    begin
      fiber[:prioby] = true
      r = yield(b && app(b, own = [0]))
      done = true
      r
    ensure
      fiber[:prioby] = nil # the first call here: a Timeout can hit after each, and set for ever it would hide all later calls
      s.add(now_ns - t0 - (own ? own[0] : 0), n || (done ? 0 : 1), picked)
    end
  end

  # The app's own block, called by the library: its time (added to `own`) is not the library's, and the calls it makes are recorded
  def app(b, own)
    proc do |*x|
      fiber = Thread.current
      t = now_ns
      outside = fiber[:prioby]
      fiber[:prioby] = nil
      b.call(*x)
    ensure
      if outside
        fiber[:prioby] = true
        own[0] += now_ns - t
      end
    end
  end

  # [name, file, line] of each frame, without the SDK's own; the same object for the same frame. Not before the upload: Ruby 3.4 makes a
  # name anew each time, half a stack's cost
  def frames(stack)
    found = stack.to_a.filter_map do |l|
      next if (file = l.path) == __FILE__
      names = ((@frames[file] ||= {})[l.lineno] ||= {})
      names[name = l.label] ||= [name, file.to_s, l.lineno]
    end
    found.empty? ? [["[no stack]", "", 0]] : found # Parca drops a sample without a frame: Thread.new(sql, &db.method(:exec)) has none
  end

  # Once a second: the stacks of the next one. A series with few calls gets them all, the busy ones the same number each.
  def share_out(now)
    secs = 1 + (now - @second) / 1e9 # since the last time
    @second = now + 1_000_000_000
    all = SERIES.values.map { |s| [s, secs < 2 ? s.calls / secs : 0] }.sort_by(&:last)
    left = STACKS_S
    busy = all.size
    all.each { |_, rate| rate > left / busy ? break : (left -= rate; busy -= 1) }
    all.each { |s, rate| s.share(rate, busy.zero? ? STACKS_S : left / busy) }
  end

  # total in whole parts in proportion to the weights; the parts sum exactly
  def spread(total, weights)
    sum = weights.sum
    return weights.each_index.map { |i| i.zero? ? total : 0 } if sum.zero?
    seen = given = 0
    weights.map do |w|
      seen += w
      part = total * seen / sum - given
      given += part
      part
    end
  end

  def series(kind, what = nil)
    key = case what
          when String then what.hash if what.bytesize <= 1000
          when nil then kind
          when Array then what[0] # a Redis command
          when Series then return what
          end
    KNOWN[key] || begin
      op = what.is_a?(Array) ? redis_op(what) : sql_op(what)
      op = "other" if op && !SERIES.key?([kind, op]) && SERIES.keys.count { |k, o| k == kind && o } >= OPS_MAX
      s = Series.new(kind, op)
      s = (SERIES[[kind, op]] ||= s) # another thread may have made it meanwhile
      KNOWN.clear if KNOWN.size >= KNOWN_MAX
      KNOWN[key] = s if key
      s
    end
  end

  # The table of an SQL statement, after its verb (docs/sdk/spec.md, section 5), as patterns that never go back (possessive), so a long
  # statement costs its length once. What can be read in two ways, or does not end, is part of none of them: the search stops there.
  # `key` is the word before the table, `skip` the words between them. A `(` after the key is a query: its own first key counts.
  WORD = /[\p{ID_Continue}$]/u
  GAP = %r{[[:space:]]++|--[^\n]*+|/\*(?:[^*]++|\*(?!/))*+\*/}u
  SQL_TABLE = begin
    quoted = ->(q) { /#{q}(?:[^#{q}\\]++|\\\\|\\(?![#{q}\\]))*+#{q}/u }
    sign = %r{[^[:space:]\p{ID_Continue}$'"`()\[\];\#/.-]++|/(?!\*)|\#(?=[>-])|-(?!-)}u
    name = /(?<name>(?:`[^`]*+`|#{quoted.('"')}|\[[^\]]*+\]|\.|(?<!#{WORD}|["`\]])#{WORD}++)++)(?!["`\[]|(?!#{quoted.("'")})')/u
    table = lambda do |key, skip|
      skip = /(?i:#{skip})(?!#{WORD})/u
      first = /(?:#{GAP}|#{sign}|#{skip})*+#{name}/u
      next /\G#{first}/u unless key
      other = "[\\p{ID_Continue}&&[^dq#{key[0]}DQ#{key[0].upcase}]]" # the first letter of a word that is none of those looked at below
      key = /(?i:#{key})(?!#{WORD})/u
      part = [/`[^`]*+`/u, /\.(?:#{GAP})*+(?:#{key})?+/u, sign, /#{other}#{WORD}*+/u, quoted.('"'), GAP, quoted.("'"),
              /(?!#{key}|q(?:#{GAP})*+'|\$(?!\d)\w*+\$)(?:distinct(?:#{GAP})*+#{key}|#{WORD}++)/ui, '\g<dollars>', '\g<brackets>'].join("|")
      /(?<dollars>(?<tag>\$(?!\d)\w*+\$)(?m:.*?)\k<tag>){0}(?<brackets>[(\[](?>(?:#{part}|#{key}){0,2000})[)\]]){0}
       \G(?<rest>(?>(?:#{part}){0,2000})#{key}(?:(?:#{GAP}|#{skip})*+\((?:#{GAP}|\()*+\g<rest>|#{first}))/xu
    end
    from = table.("from", "only")
    into = table.("into", "(?!)")
    { "SELECT" => from, "DELETE" => from, "INSERT" => into, "REPLACE" => into,
      "UPDATE" => table.(nil, "only|low_priority|ignore|or|rollback|abort|fail|replace") }.freeze
  end
  SQL_VERB = /\A\uFEFF?(?:#{GAP}|[(;])*+(?<verb>[A-Za-z]++)/u

  # "SELECT orders": the statement's first word and its table, as in the other SDKs. No values.
  def sql_op(q)
    return unless q.is_a?(String) && q.encoding.ascii_compatible?
    q = "#{q.byteslice(0, 20_000)}'" if q.bytesize > 20_000 # cut inside a quoted text, for the rule: half a name is no name
    unless q.ascii_only? || (q.encoding == Encoding::UTF_8 && q.valid_encoding?)
      q = q.dup.force_encoding("UTF-8") if q.encoding == Encoding::BINARY
      q = q.encode("UTF-8", invalid: :replace, undef: :replace, replace: "_")
    end
    m = SQL_VERB.match(q) or return
    verb = m[:verb].upcase
    table = SQL_TABLE[verb]&.match(q, m.end(0))&.[](:name)&.delete("\"`[]")
    (table && !table.match?(/\A\d*\z/) ? "#{verb} #{table}" : verb)[0, 80]
  end

  # "GET": the Redis command name, never its keys or values
  def redis_op(c)
    c.first.to_s[/\A[A-Za-z][\w.-]*/]&.upcase&.slice(0, 80)
  end

  # The file an app requires => the constant it brings, and how that library is hooked. To prepare a statement is time without a call (a
  # call when it fails): the calls are the queries
  LIBS = {
    "pg" => ["PG::Connection", lambda {
      wrap(PG::Connection.singleton_class, %i[new connect open setdb setdblogin async_connect sync_connect], ":db, nil, b")
      wrap(PG::Connection, %i[exec query exec_params copy_data async_exec async_query async_exec_params sync_exec sync_exec_params], ":db, a[0], b")
      wrap(PG::Connection, %i[prepare async_prepare sync_prepare], ":db, Prioby.prepared(self, a[0], a[1]), b, nil")
      wrap(PG::Connection, %i[exec_prepared async_exec_prepared sync_exec_prepared], ":db, @prioby && @prioby[a[0]], b")
    }],
    "mysql2" => ["Mysql2::Client", lambda {
      wrap(Mysql2::Client, %i[initialize], ":db, nil, b")
      wrap(Mysql2::Client, %i[query], ":db, a[0], b")
      wrap(Mysql2::Client, %i[prepare], nil, "Prioby.record(:db, a[0], b, nil) { |x| original(*a, &x).tap { |s| Prioby.prepared(s, nil, a[0]) } }")
      wrap(Mysql2::Statement, %i[execute], ":db, @prioby && @prioby[nil], b")
    }],
    "trilogy" => ["Trilogy", lambda {
      wrap(Trilogy, %i[initialize], ":db, nil, b")
      wrap(Trilogy, %i[query], ":db, a[0], b")
    }],
    "redis_client" => ["RedisClient", -> { RedisClient.register(RedisCalls) }],
    # One request is one call: its connection is time without a call (a call when it fails: no request follows), and so is a body the app
    # reads in the block it gave to `request`
    "net/http" => ["Net::HTTP", lambda {
      wrap(Net::HTTP, %i[connect], ":http, nil, b, nil")
      wrap(Net::HTTP, %i[request], ":http, nil, b")
      wrap(Net::HTTPResponse, %i[read_body], nil, "@read ? original(*a, &b) : Prioby.record(:http, nil, b, 0) { |x| original(*a, &x) }")
    }]
  }.freeze
  LIB = %r{(?:\A|/)(?<!mysql2/)(#{LIBS.keys.join("|")})(?:\.rb)?\z} # mysql2 loads its mysql2/mysql2 first, which is only half of it

  module RedisCalls # a middleware, redis-client's own way in; the app's blocks run outside it
    def connect(*)
      Prioby.record(:db) { super }
    end

    def call(command, *)
      Prioby.record(:db, command) { super }
    end

    def call_pipelined(*)
      Prioby.record(:db) { super }
    end
  end

  # Puts `code` in the place of the class's own method, which stays as prioby_NAME. In the class itself, not in a module before it: a gem
  # that patches the method with alias calls what it found there, and a module in front of both would be called by it again, for ever.
  def wrap(cls, names, args, code = "Prioby.record(#{args}) { |x| original(*a, &x) }")
    names.each do |m|
      hidden = cls.private_method_defined?(m)
      next unless hidden || cls.method_defined?(m)
      cls.define_method(:"prioby_#{m}", own_method(cls, m))
      cls.class_eval("ruby2_keywords def #{m}(*a, &b) = #{code.gsub("original", "prioby_#{m}")}", __FILE__, __LINE__)
      cls.send(:private, :"prioby_#{m}", *(m if hidden))
    end
  end

  # the class's own method, not the one of a module that is put before it (prepend)
  def own_method(cls, name)
    front = cls.ancestors.take_while { |m| m != cls }
    own = cls.instance_method(name)
    own = own.super_method while front.include?(own.owner)
    own
  end

  # remembers what a prepared statement does, for the calls that name only the statement
  def prepared(owner, name, sql)
    s = series(:db, sql)
    known = owner.instance_variable_get(:@prioby) || owner.instance_variable_set(:@prioby, {})
    known.shift if known.size >= KNOWN_MAX
    known[name] = s
  rescue *FAULTS
    nil
  end

  # is the constant there? Without loading it (autoload)
  def there?(name)
    name.split("::").inject(Object) do |m, c|
      return false if m.autoload?(c) || !m.const_defined?(c, false)
      m.const_get(c, false)
    end
  end

  def hook(file)
    const, how = LIBS[file]
    return if @hooked.include?(file) || !there?(const)
    @hooked << file
    how.call
    true
  rescue StandardError, ScriptError => e # a library version we do not know: skip it, never stop the app
    say("#{title(file)} not hooked: #{e.message}")
    false
  end

  # the app has loaded a file
  def loaded(path)
    file = path.to_s[LIB, 1]
    say("hooked #{title(file)}") if file && hook(file)
  rescue *FAULTS => e
    warn_once("require: #{e.message}")
  end

  # Kernel#require as the app has it, then the hooks. With alias, as RubyGems, Bundler, bootsnap and Zeitwerk do it before and after us
  def watch_requires
    [Kernel, Kernel.singleton_class].each do |k|
      k.alias_method(:prioby_require, :require)
      k.class_eval do
        def require(path)
          new = prioby_require(path)
          Prioby.loaded(path) if new
          new
        end
      end
    end
    Kernel.send(:private, :require, :prioby_require)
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

  def watch_methods(names)
    @count = @not_found = names
    return if names.empty?
    @last_names = names.to_h { |x| [x.split(".").last.to_sym, true] }
    Module.prepend(CountAdded)
    BasicObject.prepend(CountSingletonAdded)
  end

  def count_method(owner, name, singleton)
    return unless @last_names.key?(name) # every method definition comes here: the cheap test first
    cls = Module === owner ? MODULE_NAME.bind_call(owner).to_s : "" # not owner.name: a class may define its own
    names = [name.to_s, "#{cls}.#{name}", "#{cls.split("::").last}.#{name}"] & @count
    return if names.empty?
    method = own_method(singleton ? class << owner; self; end : owner, name) # not owner.method: a request has its own
    code = RubyVM::InstructionSequence.of(method)
    s = Series.new(:call, nil)
    # A `def` that runs for many owners (module_function, a concern, one object's own method) is one code: a second TracePoint on it would
    # count each call twice. The block of a define_method has one for each method. Only the id: the code would keep a reloaded class
    key = [:call, (code.nil? || code.label.start_with?("block ") ? s : code).object_id]
    unless SERIES.key?(key)
      if SERIES.size >= COUNT_MAX # an app that makes them all the time: each costs memory, and YJIT its compiled code
        @last_names, @not_found = {}, []
        return say("PRIOBY_COUNT: too many methods of these names: those defined from now on are not counted")
      end
      trace(s).enable(target: method) # raises for an attr_reader and other methods without Ruby code
      SERIES[key] = s
    end
    @not_found -= names
  rescue StandardError, ScriptError => e
    warn_once("count #{name}: #{e.message}")
  end

  # Not in count_method, whose variables it would keep, the app's object among them. Ruby keeps it as long as the method (one on a block for ever)
  def trace(s)
    TracePoint.new(:call, :return) { |t| counted(s, t.event) }
  end

  # a TracePoint block must never raise into the app; :return also comes when the method raises
  def counted(s, event)
    now = now_ns
    starts = (Thread.current[:prioby_count] ||= [])
    if event == :call
      share_out(now) if now >= @second
      picked = s.pick
      starts.push(picked, picked ? now_ns : now)
    elsif starts.size > 1
      picked, start = starts.pop(2)
      s.add(now - start, 1, picked)
    end
  rescue *FAULTS => e
    warn_once("count: #{e.message}")
  end

  # names of PRIOBY_COUNT that no method has, said once
  def not_found
    return if @not_found.empty?
    say("PRIOBY_COUNT: nothing counted for #{@not_found.join(", ")}: this process has defined no such method in Ruby code since the SDK loaded")
    @not_found = []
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
    m[line] || (path.start_with?("<") ? path : "<main>") # "<internal:array>": Ruby's own code
  end

  def memory_cells
    by = Hash.new(0)
    ObjectSpace.each_object do |o|
      path = ObjectSpace.allocation_sourcefile(o)
      next if path.nil? || path == __FILE__
      line = ObjectSpace.allocation_sourceline(o)
      by[[owner(path, line), path, line]] += ObjectSpace.memsize_of(o)
    end
    by.map { |f, bytes| [[f], [(bytes * TRACE_S / @window).ceil]] } # as for TRACE_S: beside computing threads the window ends late
  end

  # Which container this is, so its series join the collector's (docs/sdk/spec.md, section 5)
  def identity(cgroup, mounts, pod_name, host, namespace)
    id = cgroup.scan(/[0-9a-f]{64}/).last
    if id.nil? && (name = mounts[%r{/pods/[^/\s]+/containers/([^/\s]+)/}, 1])
      return { "pod" => pod_name.empty? ? host : pod_name, "namespace" => namespace, "container" => name }.transform_values(&:strip).reject { |_, v| v.empty? }
    end
    # outside a container: its systemd service, or the user who started it
    id ||= mounts[%r{containers/([0-9a-f]{64})/}, 1] || cgroup.scan(%r{(?<=/)(?!user@)[^/\s]+\.service(?=[/\s])}).last || cgroup[/user-\d+\.slice/]
    id ? { "container_id" => id } : {}
  end

  def labels(name, extra = {})
    @identity ||= identity(read("/proc/self/cgroup"), read("/proc/self/mountinfo"), env("POD_NAME").to_s, env("HOSTNAME") || read("/proc/sys/kernel/hostname"),
                           read("/var/run/secrets/kubernetes.io/serviceaccount/namespace"))
    { "__name__" => name, "comm" => @comm.empty? ? "ruby" : @comm, "pid" => Process.pid, "sdk_version" => VERSION,
      "version" => env("PRIOBY_VERSION"), "service" => env("PRIOBY_SERVICE"), **@identity, **extra }.compact
  end

  def json(s)
    %("#{s.to_s.b.force_encoding("UTF-8").scrub.gsub(/["\\\x00-\x1f]/) { |c| format("\\u%04x", c.ord) }}")
  end

  def profile(labels, **prof)
    pairs = labels.sort.map { |k, v| %({"name":#{json(k)},"value":#{json(v)}}) }
    %({"labels":{"labels":[#{pairs.join(",")}]},"samples":[{"rawProfile":"#{[gzip(pprof(**prof))].pack("m0")}"}]})
  end

  # An upload in a process that computes all the time: at every step that gives up Ruby's lock (a file, the network, zlib) it waits 100 ms
  # for each computing thread. So few such steps: one for a profile here (Zlib.gzip has three and more), and none for one that fits into a
  # single block of a gzip file when the upload is slow already: it goes uncompressed
  def gzip(raw)
    n = raw.bytesize
    return ["\x1F\x8B\b\0\0\0\0\0\0\xFF\1".b, n, n ^ 65_535, raw, Zlib.crc32(raw), n].pack("a*vva*VV") if n < 65_536 && Time.now.to_f - @since > 0.5
    z = Zlib::Deflate.new(nil, 31) # 31: with the header of a gzip file
    z.avail_out = n + 100
    z.deflate(raw, Zlib::FINISH).tap { z.close }
  end

  # For the network. Beside a computing thread openssl takes 45 s, more than an upload's time limit
  def load_libs
    load_lib("socket")
    load_lib("resolv") if RUBY_VERSION < "3.3"
    load_lib("openssl") if @tls
  end

  # A standard library without RubyGems, which looks through its folders first: more than 100 such steps
  def load_lib(name)
    gem_original_require(name)
  rescue NameError, LoadError # no RubyGems here, or a gem by now
    require(name)
  end

  def flush(limit: UPLOAD_S, memory: @memory)
    @busy = true
    now = Time.now.to_f
    start, @since = @since, now
    @frames = {} # file => line => name => frame, for this upload
    OWN.clear
    parts = Hash.new { |h, k| h[k] = [] } # one profile per kind and operation
    SERIES.values.each { |s| parts[[s.kind, s.op]].concat(s.take.map { |stack, values| [frames(stack), values] }) }
    parts.reject! { |_, cells| cells.empty? }
    mem = memory ? memory_cells : []
    return if parts.empty? && mem.empty?
    load_lib("zlib")
    load_libs unless @exit # there within the time limit, in post
    @comm = read("/proc/self/comm").strip
    calls = { period: %w[calls count], start: start, dur: now - start }
    out = parts.map do |(kind, op), cells|
      next profile(labels("prioby_calls"), types: [%w[call_time nanoseconds], %w[calls count]], cells: cells, **calls) if kind == :call
      profile(labels("prioby_async", { "kind" => kind, "operation" => op }), types: [%w[async_wait nanoseconds], %w[calls count]], cells: cells, **calls)
    end
    # duration 0: Parca stores it as a snapshot (gauge), not a delta. Not inuse_space: only the window's objects
    out << profile(labels("prioby_memory"), types: [%w[window_inuse_space bytes]], period: %w[space bytes], cells: mem, start: now, dur: 0) unless mem.empty?
    upload(%({"series":[#{out.join(",")}]}), limit)
  rescue StandardError, ScriptError, SystemStackError => e # drop the batch; never block the app
    warn_once("flush: #{e.message}")
  ensure
    @busy = false
  end

  # in a thread of its own: the time limit holds for the name look-up too. It ends without an exception: Thread.abort_on_exception may be on
  def upload(body, limit)
    t = Thread.new do
      post(body)
    rescue StandardError, ScriptError => e
      e.message + (e.message.match?(/get local issuer|self.signed/) ? " (a private CA: set SSL_CERT_FILE to a file with its certificate)" : "")
    end
    problem = t.join(limit) ? t.value : "no answer in #{limit.round(1)} s"
    t.kill
    warn_once("writeraw: #{@server}: #{problem}") if problem
  end

  # Sends it; nil when Parca took it, else why not. Over a socket of its own: the app's Net::HTTP may not be loaded, or be patched (a mock
  # refuses the upload, a tracer makes a span of it, a request log prints the token). A redirect is not followed: the token is for this host.
  def post(body)
    load_libs
    host = @host
    if RUBY_VERSION < "3.3" # there the system's look-up cannot be stopped: with a dead name server it holds the end of the program for 10 s
      host = Resolv.getaddresses(host).min_by { |a| a.count(":") } || raise("no address for #{host}") # IPv4 first: Parca is often on 127.0.0.1 only
    end
    TCPSocket.open(host, @port) do |io|
      if @tls
        io = OpenSSL::SSL::SSLSocket.new(io, OpenSSL::SSL::SSLContext.new.tap(&:set_params))
        io.hostname = @host unless @host.match?(/\A[\d.]+\z|:/)
        io.connect
        io.post_connection_check(@host)
      end
      io.write("POST #{@path}/api/profiles/writeraw HTTP/1.1\r\nhost: #{@server[%r{//([^/]+)}, 1]}\r\n#{@auth}content-type: application/json\r\n" \
               "content-length: #{body.bytesize}\r\nconnection: close\r\n\r\n", body)
      answer = "".b
      begin
        answer << io.readpartial(4096) until answer.bytesize > 8192 || answer.match?(/\r\n\r\n.*\{\}/mn)
      rescue StandardError # its end: an EOFError, or an error of OpenSSL's when the server just hangs up
        raise if answer.empty?
      end
      refused(answer)
    end
  end

  # Parca answers a write with {}. A login page or another server's port says 200 too
  def refused(answer)
    head, body = answer.split("\r\n\r\n", 2)
    status = head.to_s[%r{\AHTTP/\S+ (\d+)}, 1] or return "the answer is not HTTP"
    return if status == "200" && body.to_s.match?(/\A(?:\h+\r\n)?\s*\{\}/)
    return "200, but not from Parca: PRIOBY_SERVER must be the address of Parca" if status == "200"
    to = head[/^location: *([^\s?#]+)/i, 1]&.sub(%r{//[^/]*@}, "//")
    to ? "#{status} moved to #{to}: set PRIOBY_SERVER to the new address" : "#{status} #{body.to_s[0, 200]}"
  end

  def warn_once(msg)
    return if Time.now.to_f - @warned < 60
    @warned = Time.now.to_f
    say(msg)
  rescue *FAULTS # in a Ractor
    nil
  end

  def say(msg)
    STDERR.puts("prioby: #{msg.to_s.gsub(/\s+/, " ")}")
  rescue IOError, SystemCallError, *FAULTS # closed, or nobody reads it any more
    nil
  end

  def read(p)
    File.read(p)
  rescue StandardError
    ""
  end

  def env(name)
    v = ENV[name].to_s.strip
    v unless v.empty? # set to nothing is not set
  end

  # PRIOBY_SERVER as the collector's PARCA takes it ("parca:7070/" is http://parca:7070), its password and PRIOBY_TOKEN for that host only
  def address(s)
    m = %r{\A(?:(https?)://)?(?:([^/]*)@)?(\[[\h:.]+\]|[^\s/:@\[\]]+)(?::(\d+))?(/[^\s?#]*)?\z}i.match(s) or raise "PRIOBY_SERVER is not an address like http://parca:7070"
    @tls = m[1].to_s.downcase == "https"
    @host = m[3].delete("[]")
    @port = (m[4] || (@tls ? 443 : 80)).to_i
    @path = m[5].to_s.sub(%r{/+\z}, "")
    @server = "http#{"s" if @tls}://#{m[3]}#{":#{m[4]}" if m[4]}#{@path}"
    login = m[2]&.gsub(/%(\h\h)/) { $1.hex.chr }
    login = "Basic #{[login.include?(":") ? login : "#{login}:"].pack("m0")}" if login
    login = "Bearer #{env("PRIOBY_TOKEN").delete("\r\n")}" if env("PRIOBY_TOKEN")
    @auth = "authorization: #{login}\r\n" if login
  end

  def start
    @since = @started = Time.now.to_f
    @warned = @second = 0
    @hooked = []
    @owners = {} # file => its lines' methods, for the memory profile
    @methods = {} # file => its methods
    address(env("PRIOBY_SERVER") || "http://parca:7070")
    @every = Float((env("PRIOBY_FLUSH") || "10").delete_suffix("s"), exception: false) # "10" or "10s"
    unless @every && @every > 0 && @every <= 86_400 # unreadable, 0 or negative (0 would spin a CPU)
      say("PRIOBY_FLUSH=#{ENV["PRIOBY_FLUSH"]} is not seconds between 0 and 86400: using 10")
      @every = 10.0
    end
    @memory = ENV["PRIOBY_MEMORY"] == "1"
    require "objspace" if @memory
    now = LIBS.keys.select { |file| hook(file) }.map { |f| title(f) } # those loaded before the SDK
    watch_requires
    watch_methods(env("PRIOBY_COUNT").to_s.tr("#", ".").split(",").map(&:strip).reject(&:empty?).uniq)
    Process.singleton_class.prepend(Fork)
    flush_thread
    at_exit { last_flush } # a forked child inherits it and sends its own last batch (not after exit!)
    now << "count #{@not_found.sort.join(" ")}" unless @not_found.empty?
    later = (LIBS.keys - @hooked).map { |f| title(f) }
    say("sdk #{VERSION} on, sending to #{@server}; hooks: #{now.empty? ? "none yet" : now.join(", ")}" \
        "#{" (#{later.join(", ")} when the app loads them)" unless later.empty?}; memory: #{@memory ? "on" : "off"}")
  rescue StandardError, ScriptError => e
    say("not started: #{e.message}")
  end

  def title(file)
    file.tr("/_", "-") # "net/http" -> "net-http"
  end

  def flush_thread
    t = Thread.new do
      Thread.current.report_on_exception = false
      loop do
        sleep([@every - (@memory ? TRACE_S : 0), 0].max)
        if @memory
          @tracing = true
          t = now_ns
          ObjectSpace.trace_object_allocations_start
          sleep(TRACE_S)
          stop_tracing
          @window = (now_ns - t) / 1e9
        end
        flush
        ObjectSpace.trace_object_allocations_clear if @memory
        not_found if Time.now.to_f - @started > 60
      rescue StandardError, ScriptError => e # never stop the app
        stop_tracing
        warn_once("flush: #{e.message}")
      end
    end
    t.name = "prioby"
    t.define_singleton_method(:join) { |*| self } # it never ends, and a program may wait for all of Thread.list
    t.priority = -3 # while it builds an upload, the app's threads get their turn after 12 ms, not 100
    t.thread_variable_set(:fork_safe, true) # Puma warns of a thread that a worker would miss: after_fork starts it again
  end

  # at most EXIT_S, with the upload that is on its way
  def last_flush
    left = -> { [EXIT_S - (now_ns - @exit) / 1e9, 0.1].max }
    @exit = now_ns
    sleep(0.01) while @busy && left.call > 0.1
    not_found
    flush(limit: left.call, memory: false)
  rescue StandardError => e
    warn_once("last upload: #{e.message}")
  end

  def stop_tracing
    return unless @tracing
    @tracing = false
    ObjectSpace.trace_object_allocations_stop
  end

  # Process._fork runs for every fork (Puma cluster, Unicorn, Sidekiq swarm, Resque), and Process.daemon forks without it: a new process has
  # no upload thread. After a fork the parent sends what it collected; after daemon there is no parent.
  module Fork
    def _fork
      super.tap { |pid| Prioby.after_fork(pid) }
    end

    def daemon(*)
      super.tap { Prioby.flush_thread }
    end
  end

  def after_fork(pid)
    @not_found = [] unless pid.zero? # a server without preload: the workers define the methods
    return unless pid.zero?
    SERIES.each_value(&:take)
    @since = @started = Time.now.to_f
    @busy = false
    stop_tracing # forked inside the parent's tracing window: do not keep tracing in the child
    flush_thread
  rescue StandardError => e
    warn_once("after fork: #{e.message}")
  end

  # A frame's name as the collector gives it. Ruby before 3.4 says "show" for every controller's: the class is taken from the app's file. A
  # Rails view's method ends in a hash and an object id, others in every process: they go.
  def fn_name(label, path, line)
    method = label[/\S+\z/].to_s
    return label.sub(/_*_\d+_\d+\z/, "") if method.include?("_app_")
    return label if method.match?(/[#.<\[]/) || LIBRARY.match?(path)
    _, _, _, full = (@methods[path] ||= methods_in(path)).reverse_each.find { |from, to, name, _| name == method && line.between?(from, to) }
    full ? label.delete_suffix(method) + full : label
  end

  # [first line, last line, name, name with its class] of each method; not of one defined in a block: its class cannot be told
  def methods_in(path)
    found = []
    walk = lambda do |n, scope|
      next unless n.is_a?(RubyVM::AbstractSyntaxTree::Node)
      parts = n.children
      case n.type
      when :CLASS, :MODULE then scope &&= "#{"#{scope}::" unless scope.empty?}#{const_path(parts[0])}"
      when :SCLASS then scope &&= "#{scope}."
      when :ITER, :LAMBDA then scope = nil
      when :DEFN then found << [n.first_lineno, n.last_lineno, parts[0].to_s, "#{scope.empty? ? "Object" : scope}#{"#" unless scope.end_with?(".")}#{parts[0]}"] if scope
      when :DEFS then found << [n.first_lineno, n.last_lineno, parts[1].to_s, "#{scope}.#{parts[1]}"] if scope && parts[0].type == :SELF
      end
      parts.each { |c| walk.(c, scope) }
    end
    walk.(RubyVM::AbstractSyntaxTree.parse_file(path), "")
    found
  rescue StandardError, SyntaxError, SystemStackError # a `case` with a thousand branches is that many levels deep
    []
  end

  def const_path(n)
    n.type == :COLON2 && n.children[0] ? "#{const_path(n.children[0])}::#{n.children[1]}" : n.children.last.to_s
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
    locs = {}.compare_by_identity
    types.each { |t, unit| bytes(1, vt.(t, unit), out) }
    cells.each do |frames, values|
      ids = frames.map do |frame|
        (locs[frame] ||= [locs.size + 1, (funcs[[fn_name(*frame), frame[1]]] ||= funcs.size + 1), frame[2]])[0]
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
end if __FILE__ == "<internal:prioby>"

if $PROGRAM_NAME == __FILE__ # self-check: ruby sdk/ruby/lib/prioby.rb
  require "json"
  require "open3"
  require "socket"
  require "stringio"
  require "tmpdir"
  require "zlib"
  ENV.delete_if { |k, _| k.start_with?("PRIOBY_") || k == "RUBYOPT" }
  check = ->(what, got, want = true) { raise "#{what}: #{got.inspect}, not #{want.inspect}" unless got == want }

  # the examples of docs/sdk/spec.md, section 5, for every SDK; only in the repository
  examples = lambda do |name|
    file = File.join(__dir__, "../../testdata/#{name}.tsv")
    lines = File.exist?(file) ? File.readlines(file, encoding: "UTF-8", chomp: true).drop(1) : []
    lines.map { |l| l.split("\t", -1).map { |x| x.gsub(/\\[\\nt]/, "\\\\" => "\\", "\\n" => "\n", "\\t" => "\t") } }
  end
  examples.("labels").each { |sql, want| check.(sql, Prioby.sql_op(sql).to_s, want) }
  examples.("identity").each { |name, *files, want| check.(name, Prioby.identity(*files).map { |k, v| "#{k}=#{v}" }.join(","), want) }
  long = "SELECT '#{"x" * 19_982}' FROM orders"
  check.("a name cut in half", Prioby.sql_op(long), "SELECT")
  t = Prioby.now_ns
  ["SELECT #{"(select from " * 10_000}", "SELECT #{"a.b, " * 10_000}", "#{"-" * 60}\n" * 500, "SELECT #{"\"a\\" * 10_000}"].each { |sql| Prioby.sql_op(sql) }
  check.("time for hostile SQL", Prioby.now_ns - t < 2_000_000_000)
  check.("SQL in other encodings", ["SELECT * FROM größe".encode("ISO-8859-1"), "SELECT '\xff' FROM größe".b, "SELECT 1".encode("UTF-16LE")].map { |sql| Prioby.sql_op(sql) }, ["SELECT größe", "SELECT größe", nil])
  stacks = lambda do |file| # [line, [ns, calls]] of a method called from two lines, and of another one
    s = Prioby::Series.new(:db, nil)
    eval("query = -> { -> { s.add(1, 1, s.pick) }.() }\ndef s.other(query) = query.()\none = -> { query.() }; one.()\none.()\ns.other(query)", binding, file)
    s.take.map { |stack, values| [stack[1].lineno, values] }
  end
  check.("a stack for each method, and for each line of the app's", [stacks.("/app/a.rb"), stacks.("/gems/a.rb")],
         [[[3, [1, 1]], [4, [1, 1]], [5, [1, 1]]], [[3, [2, 2]], [5, [1, 1]]]])
  s = Prioby::Series.new(:db, nil)
  check.("stacks of 5000 calls at once", Array.new(5000) { s.pick }.compact.size.between?(300, 700)) # 100, then 100 * ln(50) by chance
  s.share(1_000_000, 0.5)
  check.("a stack of an upload's only call", s.pick.nil?, false)
  files = [Time.now.to_f, 0].map { |since| Prioby.instance_variable_set(:@since, since); [1, 65_535, 65_536].map { |n| Prioby.gzip("x" * n) } }
  check.("gzip files", files.flatten.map { |f| Zlib.gunzip(f).size }, [1, 65_535, 65_536] * 2)
  check.("compressed, and not when the upload is slow", files.map { |f| f[1].bytesize > 65_535 }, [false, true])
  check.("shares", Prioby.spread(10, [1, 1, 1]) + Prioby.spread(3, [0, 0]), [3, 3, 4, 3, 0])

  # a reader of the pprof that arrives: [[function names, values], ...]
  number = lambda do |io|
    n = sh = 0
    loop do
      b = io.getbyte
      n |= (b & 127) << sh
      sh += 7
      break n if b < 128
    end
  end
  fields = lambda do |s|
    io = StringIO.new(s)
    all = Hash.new { |h, k| h[k] = [] }
    until io.eof?
      tag = number.(io)
      all[tag >> 3] << ((tag & 7).zero? ? number.(io) : io.read(number.(io)))
    end
    all
  end
  numbers = ->(s, io = StringIO.new(s)) { [].tap { |a| a << number.(io) until io.eof? } }
  samples = lambda do |s|
    prof = fields.(s)
    names = prof[5].map { |f| fields.(f) }.to_h { |f| [f[1][0], prof[6][f[2][0]].force_encoding("UTF-8")] }
    at = prof[4].map { |l| fields.(l) }.to_h { |l| [l[1][0], names[fields.(l[4][0])[1][0]]] }
    prof[2].map { |x| fields.(x) }.map { |x| [numbers.(x[1][0]).map { |id| at[id] }, numbers.(x[2][0])] }
  end

  sdk = File.realpath(__FILE__)
  Dir.mktmpdir do |dir|
    # the libraries, as an app would have them
    File.write("#{dir}/pg.rb", <<~'LIB')
      module PG
        class Connection
          def self.new(*) = block_given? ? yield(allocate) : allocate
          def exec(sql, *) = (raise ArgumentError if sql == "FAIL"; sleep(0.002) if sql.size < 40; block_given? ? yield([sql]) : [sql])
          alias async_exec exec
          def prepare(*) = nil
          def exec_prepared(*) = nil
        end
        def self.connect(...) = Connection.new(...)
      end
    LIB
    Dir.mkdir("#{dir}/mysql2")
    File.write("#{dir}/mysql2/mysql2.rb", "module Mysql2; class Client; def initialize(opts = {}) = nil; def prepare(sql) = Statement.new; end; class Statement; def execute(*) = 1; end; end\n")
    File.write("#{dir}/mysql2.rb", "require 'mysql2/mysql2'\nclass Mysql2::Client; prepend(Module.new { def query(...) = super }); def query(sql, opts = {}) = opts; end\n")
    File.write("#{dir}/trilogy.rb", "Trilogy = 1 # a version we do not know\n")
    File.write("#{dir}/redis_client.rb", <<~'LIB')
      class RedisClient
        class Basic; def connect(_) = yield; def call(c, _) = yield(c); alias call_pipelined call; end
        class Middlewares < Basic; end
        def self.register(m) = Middlewares.include(m)
        def call(*c) = Middlewares.new.call(c, nil) { sleep(0.002) }
        def pipelined = (yield self; Middlewares.new.call_pipelined([], nil) { sleep(0.002) })
      end
    LIB
    srv = TCPServer.new("127.0.0.1", 0)
    here = "http://127.0.0.1:#{srv.addr[1]}"
    got = [] # [the request's head, labels, samples]
    parca = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}"
    answer = parca
    Thread.new do
      loop do
        c = srv.accept
        head = +""
        head << c.gets until head.end_with?("\r\n\r\n")
        body = c.read(head[/content-length: (\d+)/i, 1].to_i)
        series = body.empty? ? [] : JSON.parse(body)["series"]
        series.each { |x| got << [head, x["labels"]["labels"].to_h { |l| l.values_at("name", "value") }, samples.(Zlib.gunzip(x["samples"][0]["rawProfile"].unpack1("m0")))] }
        c.write(answer)
        c.close
      end
    end
    # runs a program with the SDK on; what it sends comes at its exit
    run = lambda do |app, env = {}, file: sdk, status: 0|
      got.clear
      env = { "PRIOBY_SDK_ENABLED" => "1", "PRIOBY_FLUSH" => "60", "PRIOBY_SERVER" => here }.merge(env)
      out, err, st = Open3.capture3(env, RbConfig.ruby, "-W0", "-I", dir, "-r#{file}", "-e", app)
      raise "the app ended with #{st.inspect}: #{out}#{err}" unless st.exitstatus == status
      [out, err]
    end
    # the samples of an operation (nil: of the calls without one), and their sums
    of = ->(op, kind = "db") { got.select { |_, l| l["kind"] == kind && l["operation"] == op }.flat_map(&:last) }
    sum = ->(cells, i) { cells.sum { |_, v| v[i] } }
    names = ->(cells) { cells.map { |f, _| f.map { |n| n[/[^#.]+\z/] } } }

    # the app stays as it is: nothing is loaded for it, its status, its random numbers
    list = "puts $LOADED_FEATURES - ['#{sdk}'], TOPLEVEL_BINDING.local_variables.inspect"
    out, err = run.(list)
    check.("files and variables the SDK adds", out, Open3.capture2(RbConfig.ruby, "-W0", "-I", dir, "-e", list)[0])
    check.("startup line", err, "prioby: sdk #{Prioby::VERSION} on, sending to #{here}; hooks: none yet (pg, mysql2, trilogy, redis-client, net-http when the app loads them); memory: off\n")

    out, st = Open3.capture2({ "PRIOBY_SDK_ENABLED" => "1", "PRIOBY_SERVER" => here }, RbConfig.ruby, "-W0", "-r#{sdk}", "-e", "puts 7; exit 3", err: :close)
    check.("without an error output", [out, st.exitstatus], ["7\n", 3])
    run.("exit((Thread.list - [Thread.current]).all? { |t| t.join(2) } ? 3 : 4)", status: 3) # an app that waits for all threads

    # every hook: the method that made the call, the calls, the operation. And what an app may do around one
    out, err = run.(<<~'APP')
      %w[pg mysql2 trilogy redis_client net/http].each { |f| require f }
      class PG::Connection # a gem that patches the hooked method
        alias exec_unpatched exec
        def exec(...) = exec_unpatched(...)
      end
      def list_orders(c) = c.exec('SELECT * FROM "orders" WHERE id = $1', [1])
      def find_user(c) = (c.prepare("u", "SELECT * FROM users WHERE id = $1"); 2.times { c.exec_prepared("u", [1]) })
      def import(c) = c.exec("COPY") { |r| sleep(0.05); c.exec("SELECT * FROM inside"); break r }
      def save_item(m) = (m.prepare("INSERT INTO items VALUES (?)").execute(1); m.query("UPDATE items SET n = 1", as: :hash))
      def cached_cart(r) = (r.call("GET", "cart:1"); r.pipelined { |p| sleep(0.05); p.call(:hget, "h", "f") })
      def quote = (Net::HTTP.get(URI("#{ENV["PRIOBY_SERVER"]}/quote")); Net::HTTP.get("127.0.0.1", "/", 1) rescue nil)
      def in_signal(c) = (trap("USR1") { $s = c.exec("SELECT * FROM signals") }; Process.kill("USR1", $$); sleep(0.01) until $s)
      def first(c) = c.async_exec("SELECT * FROM hot WHERE a_long_text_does_not_sleep = 1")
      def second(c) = c.async_exec("SELECT * FROM hot WHERE a_long_text_does_not_sleep = 1")
      c = PG.connect
      list_orders(c); find_user(c); quote; in_signal(c); cached_cart(RedisClient.new)
      raise "block" unless import(c) == ["COPY"]
      raise "error" unless (c.exec("FAIL") rescue $!.class) == ArgumentError
      raise "keywords" unless save_item(Mysql2::Client.new(host: "x")) == { as: :hash }
      PG.connect { |own| own.exec("SELECT * FROM connected") }
      Thread.new("SELECT * FROM direct", &c.method(:async_exec)).join
      ractor = Ractor.new { PG.connect.exec("SELECT 1") }
      raise "ractor" unless (ractor.respond_to?(:value) ? ractor.value : ractor.take) == ["SELECT 1"]
      srand(42); random = rand; srand(42)
      stacks = 0
      TracePoint.new(:c_call) { |t| stacks += 1 if t.method_id == :caller_locations }.enable { 2000.times { first(c) }; 2000.times { second(c) } }
      raise "random" unless rand == random
      raise "#{stacks} stacks for 4000 calls" unless stacks < 1000
      60.times { |i| c.exec("SELECT * FROM t#{i}") }
    APP
    check.("hooks", err.lines.drop(1).map { |l| l[/[^:]+(?=\n|: undefined method)/] }, [" hooked pg", " hooked mysql2", " trilogy not hooked", " hooked redis-client", " hooked net-http"])
    { "SELECT orders" => [1, "list_orders"], "SELECT users" => [2, "find_user"], "COPY" => [1, "import"], "SELECT inside" => [1, "import"], "INSERT items" => [1, "save_item"],
      "UPDATE items" => [1, "save_item"], "GET" => [1, "cached_cart"], "HGET" => [1, "cached_cart"], "SELECT signals" => [1, "in_signal"], "SELECT connected" => [1, nil], "FAIL" => [1, nil] }.each do |op, (n, method)|
      check.(op, [sum.(of.(op), 1), method.nil? || names.(of.(op)).all? { |f| f.include?(method) }], [n, true])
    end
    check.("requests", [sum.(of.(nil, "http"), 1), names.(of.(nil, "http")).all? { |f| f.include?("quote") }], [2, true]) # a failed connection is one
    check.("time in the app's own block", sum.(of.("COPY"), 0) < 40_000_000 && sum.(of.(nil), 0) < 40_000_000)
    check.("calls without an operation", sum.(of.(nil), 1), 4) # three connections and the pipeline
    check.("a call without a caller", of.("SELECT direct").map(&:first), [["[no stack]"]])
    check.("calls of a burst", sum.(of.("SELECT hot"), 1), 4000)
    second = of.("SELECT hot").select { |f, _| f[0].end_with?("second") }
    raise "a burst shared out: #{second}" unless sum.(second, 1).between?(1200, 2800) # an estimate of 2000; 140 is its standard deviation
    ops = got.filter_map { |_, l| l["operation"] }.uniq
    check.("operations", [ops.size, sum.(of.("other"), 1)], [Prioby::OPS_MAX + 1, 60 + ops.count { |o| !o.match?(/\ASELECT t\d|other/) } - Prioby::OPS_MAX])

    # a second process sends its own calls, each once: after fork, and after Process.daemon, which has no parent left
    app = 'require "pg"; c = PG.connect; 3.times { c.exec("SELECT 1 FROM t") }; pid = fork { 2.times { c.exec("SELECT 1 FROM t") }; sleep(1); exit!(0) }; Process.wait(pid); puts $$, pid'
    out, = run.(app, { "PRIOBY_FLUSH" => "0.4" })
    calls = got.select { |_, l| l["operation"] == "SELECT t" }.group_by { |_, l| l["pid"] }.map { |pid, all| [pid, sum.(all.flat_map(&:last), 1)] }
    check.("calls of parent and child", calls.sort, out.split.zip([3, 2]).sort)
    run.('require "pg"; Process.daemon(true, true); PG.connect.exec("SELECT 1 FROM t"); sleep(1); exit!', { "PRIOBY_FLUSH" => "0.3" })
    check.("calls after daemon", sum.(of.("SELECT t"), 1), 1)

    # beside a thread that computes, each step that gives up Ruby's lock takes 100 ms; and exit! sends nothing
    run.(<<~'APP', { "PRIOBY_FLUSH" => "0.3" })
      require "pg"
      require "socket"
      Prioby.singleton_class.prepend(Module.new { def post(*) = super.tap { $sent = true } })
      Thread.new { loop { 1 } }
      c = PG.connect
      40.times { |i| c.exec("SELECT * FROM t#{i} WHERE a_long_text_does_not_sleep = 1") }
      t = Time.now
      sleep(0.1) until $sent || Time.now - t > 10
      exit!(0)
    APP
    check.("calls sent beside a computing thread", (0..39).sum { |i| sum.(of.("SELECT t#{i}"), 1) }, 40)

    # the app's files in the folder of the SDK; methods with their class, as the collector names them. PRIOBY_COUNT: exact, also when a method raises
    FileUtils.cp(sdk, "#{dir}/prioby.rb")
    File.write("#{dir}/shop.rb", <<~'APP')
      require "pg"
      module Shop
        class Repo
          def save(c) = c.exec("SELECT * FROM saved")
          def self.find(c) = [c].each { |x| x.exec("SELECT * FROM found") }
        end
      end
      def priced(n) = n * 2
      def slow = sleep(0.02)
      def fails = raise("no")
    APP
    app = 'require "shop"; c = PG.connect; 3.times { Shop::Repo.new.save(c) }; Shop::Repo.find(c); 1000.times { |i| priced(i) }; slow; (fails rescue 0)'
    _, err = run.(app, { "PRIOBY_COUNT" => "priced, slow,fails,Repo#save,Repo.find,Repo.sav" }, file: "prioby")
    check.("names", ["SELECT saved", "SELECT found"].map { |op| of.(op)[0][0].find { |f| f.include?("Repo") } }, ["Shop::Repo#save", "block in Shop::Repo.find"])
    counted = got.select { |_, l| l["__name__"] == "prioby_calls" }.flat_map(&:last)
    check.("counted", counted.group_by { |f, _| f[0] }.to_h { |f, cells| [f, sum.(cells, 1)] }.sort, [["Object#fails", 1], ["Object#priced", 1000], ["Object#slow", 1], ["Shop::Repo#save", 3], ["Shop::Repo.find", 1]])
    check.("counted time", sum.(counted.select { |f, _| f[0] == "Object#slow" }, 0).between?(20_000_000, 60_000_000))
    raise err unless err.include?("count Repo.find Repo.sav Repo.save fails priced slow (pg") && err.include?("PRIOBY_COUNT: nothing counted for Repo.sav: this process")

    # one `def` that runs for many owners is counted once for each call, and one behind a module's (prepend) beside it; methods made all the
    # time do not slow the app, and their objects can go
    out, err = run.(<<~'APP', { "PRIOBY_COUNT" => "rounded,audited,saved,shipped,asked,own,made" })
      module Tax; module_function; def rounded(n) = n; end
      module Audited; def self.included(c) = c.class_eval { def audited = 1 }; end
      class Base; private def saved = 1; end
      class Child < Base; public :saved; end
      module Loud; def shipped = super; end
      class Parcel; prepend Loud; def shipped = 1; end
      class Request; def method = "GET"; end
      request = Request.new
      def request.asked = 1
      classes = Array.new(3) { Class.new { include Audited } }
      GC.start # nobody holds the TracePoints but Ruby
      classes.each { |c| c.new.audited }
      7.times { Tax.rounded(1); Child.new.saved; Parcel.new.shipped; request.asked }
      class Order; end
      t = Prioby.now_ns
      5000.times { o = Order.new; def o.own = 1; o.own }
      5100.times { o = Object.new; o.define_singleton_method(:made) { 1 }; o.made }
      puts Prioby.now_ns - t < 3_000_000_000
      GC.start
      puts ObjectSpace.each_object(Order).count < 100
    APP
    counted = got.select { |_, l| l["__name__"] == "prioby_calls" }.flat_map(&:last)
    check.("methods made again and again", out, "true\ntrue\n")
    check.("counted once", counted.group_by { |f, _| f[0][/\w+\z/].to_s }.to_h { |f, cells| [f, sum.(cells, 1)] }.except("").sort, [["asked", 7], ["audited", 3], ["own", 5000], ["rounded", 7], ["saved", 7], ["shipped", 14]])
    raise err unless err.include?("prioby: PRIOBY_COUNT: too many methods of these names: ")

    # an exception from another thread (a Timeout) arrives, also when the SDK's own lines run at that moment, and recording goes on after it
    run.(<<~'APP', { "PRIOBY_COUNT" => "hot" })
      require "pg"
      def hot = nil
      late = Class.new(StandardError)
      main = Thread.current
      c = PG.connect
      [-> { hot }, -> { c.async_exec("SELECT * FROM t WHERE a_long_text_does_not_sleep = 1") }].each do |call|
        10.times do
          Thread.new { main.raise(late) }
          t = Prioby.now_ns
          call.() while Prioby.now_ns - t < 2_000_000_000
          exit!(7)
        rescue late
          exit!(8) if main[:prioby]
        end
      end
    APP

    # a file that is too deep for the SDK's thread: the query keeps its method, without the class
    File.write("#{dir}/lexer.rb", "class Lexer\n  def token(c, n)\n    case n\n#{(1..2000).map { |i| "    when #{i} then c.exec('SELECT 1 FROM t')\n" }.join}    end\n  end\nend\n")
    run.('Thread.abort_on_exception = true; require "pg"; require "lexer"; Lexer.new.token(PG.connect, 1); sleep(1.5)', { "PRIOBY_FLUSH" => "0.3" })
    check.("a query in a deep file", names.(of.("SELECT t"))[0]&.first, "token")

    # memory only when asked for
    raise "memory" if got.any? { |_, l| l["__name__"] == "prioby_memory" }
    run.(<<~'APP', { "PRIOBY_MEMORY" => "1", "PRIOBY_FLUSH" => "0.5" })
      def Prioby.sleep(s) = super(s == Prioby::TRACE_S ? 1 : s) # the thread that ends the tracing comes late
      kept = []
      t = Prioby.now_ns
      while (ms = (Prioby.now_ns - t) / 1_000_000) < 2000 # keeps 1 MB a second
        kept << "x" * 10_000 while kept.size < ms / 10
        sleep(0.002)
      end
    APP
    memory = got.select { |_, l| l["__name__"] == "prioby_memory" }.map { |_, _, cells| sum.(cells, 0) }
    raise "memory of 0.2 s: #{memory}" unless memory[0]&.between?(150_000, 260_000)

    # settings that cannot be read, and what the app then gets: one line, its own status, no password in the log
    app = 'require "pg"; PG.connect.exec("SELECT 1 FROM t"); puts defined?(Prioby).inspect; exit 3'
    secret = here.sub("//", "//me:s%40cret@")
    lines = ->(env) { run.(app, env, status: 3).last.sub("prioby: hooked pg\n", "").sub(/; hooks: none.*/, "") }
    on = "prioby: sdk #{Prioby::VERSION} on, sending to #{here}\n"
    check.("off", ["0", "", "False"].map { |v| run.(app, { "PRIOBY_SDK_ENABLED" => v }, status: 3) }.uniq, [["nil\n", ""]])
    check.("not 1", run.(app, { "PRIOBY_SDK_ENABLED" => "1 " }, status: 3), ["nil\n", "prioby: off: PRIOBY_SDK_ENABLED=\"1 \", only 1 switches the SDK on\n"])
    check.("PRIOBY_FLUSH", [lines.({ "PRIOBY_FLUSH" => "x" }), lines.({ "PRIOBY_FLUSH" => "9s" })], ["prioby: PRIOBY_FLUSH=x is not seconds between 0 and 86400: using 10\n#{on}", on])
    check.("PRIOBY_SERVER", lines.({ "PRIOBY_SERVER" => "http://me:s@cret@:70" }), "prioby: not started: PRIOBY_SERVER is not an address like http://parca:7070\n")
    check.("without a scheme, with settings set to nothing", [lines.({ "PRIOBY_SERVER" => "#{here[7..]}/", "PRIOBY_FLUSH" => "", "PRIOBY_SERVICE" => "", "PRIOBY_VERSION" => "7" }), got.last[1].values_at("service", "version")], [on, [nil, "7"]])
    check.("password, path", [lines.({ "PRIOBY_SERVER" => "#{secret}/parca/" }), got.last[0][/^POST \S+/], got.last[0][/^authorization: (.*)\r/, 1]],
           [on.sub(/$/, "/parca"), "POST /parca/api/profiles/writeraw", "Basic #{["me:s@cret"].pack("m0")}"])
    check.("token", [lines.({ "PRIOBY_SERVER" => secret, "PRIOBY_TOKEN" => " t0k\n" }), got.last[0][/^authorization: (.*)\r/, 1]], [on, "Bearer t0k"])
    # answers that are not Parca's, and none at all
    other = TCPServer.new("127.0.0.1", 0)
    there = "127.0.0.1:#{other.addr[1]}"
    { "HTTP/1.1 302 Found\r\nlocation: http://me:s@#{there}/x?token=1\r\n\r\n" => "302 moved to http://#{there}/x: set PRIOBY_SERVER to the new address",
      "HTTP/1.1 200 OK\r\n\r\n<html>Sign in</html>" => "200, but not from Parca: PRIOBY_SERVER must be the address of Parca",
      "HTTP/1.1 401 Unauthorized\r\n\r\nno {}" => "401 no {}" }.each do |a, want|
      answer = a
      check.(want, lines.({ "PRIOBY_SERVER" => secret, "PRIOBY_TOKEN" => "t0k" }), "#{on}prioby: writeraw: #{here}: #{want}\n")
    end
    raise "the token went to another host" unless other.accept_nonblock(exception: false) == :wait_readable
    t = Prioby.now_ns
    raise "no server" unless lines.({ "PRIOBY_SERVER" => there }).end_with?("prioby: writeraw: http://#{there}: no answer in 2.0 s\n")
    check.("time at the exit without a server", Prioby.now_ns - t < 4_000_000_000)
  end
  puts "self-check ok"
end
