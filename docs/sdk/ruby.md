# Prioby SDK: Ruby

Names the method behind each `pg`, `mysql2` and `trilogy` query, `redis-client` command and `Net::HTTP` request (`prioby_async`), reports memory by allocating method if you switch it on (`prioby_memory`), and, if you ask, counts calls of your own methods exactly (`prioby_calls`). Standard library only: [`sdk/ruby/lib/prioby.rb`](../../sdk/ruby/lib/prioby.rb). Ruby 3.1 or newer, Linux. Settings, memory and cost for all languages: [README](README.md).

## Turn it on

Copy the folder `sdk/ruby` into the image, put its `lib` on `RUBYLIB`, and add `-rprioby` to how Ruby starts. Once the release is on RubyGems, `gem "prioby", require: false` in the `Gemfile` works too (see the Bundler note below). `RUBYOPT` does this for any start command. Always also set `PRIOBY_SDK_ENABLED=1` and `PRIOBY_SERVER` (it must be reachable from the app: [README](README.md#reaching-the-parca-server)).

| How the app starts | With the SDK |
|---|---|
| `ruby app.rb` | `RUBYLIB=/opt/prioby/lib ruby -rprioby app.rb` |
| `bundle exec ruby app.rb` | `RUBYLIB=/opt/prioby/lib bundle exec ruby -rprioby app.rb` |
| `bundle exec rails server`, `bundle exec puma`, `bundle exec sidekiq` | `RUBYLIB=/opt/prioby/lib RUBYOPT=-rprioby bundle exec …` (unchanged command) |

- `RUBYOPT` reaches every Ruby process started with that environment (`rake`, `bundle` itself); each one prints the startup line and sends its own data.
- With Bundler, `RUBYLIB` is the simple way. If you install the SDK as a gem instead, it must be in the `Gemfile`: Bundler hides gems that are not, and `-rprioby` then stops Ruby with a `LoadError` before the SDK runs.
- Puma cluster mode (`-w N`), Unicorn, and other servers that fork: each forked worker starts its own upload thread and sends its data with its own `pid`.
- Load the SDK after Bundler (`bundle exec`, as in the table): the SDK requires the hooked gems it finds when it starts, and a version loaded before Bundler can clash with the one in `Gemfile.lock`.
- The activation line needs the file in the image: `-rprioby` stops Ruby with `cannot load such file -- prioby` when `RUBYLIB` does not hold it. Set it in the Dockerfile, next to the `COPY` of the SDK (as below), not in deployment settings shared with images that lack the file. `PRIOBY_SDK_ENABLED` switches the SDK off only when the file is there.
- Exit: when Ruby exits normally (the end of the script, `exit`, a Puma worker stopping), the SDK sends what it collected since the last upload, waiting at most 2 s. `exit!` and a process killed by a signal lose that last part (up to `PRIOBY_FLUSH` seconds).

Dockerfile:

```dockerfile
COPY sdk/ruby /opt/prioby
ENV RUBYLIB=/opt/prioby/lib RUBYOPT=-rprioby \
    PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 PRIOBY_SERVICE=shop
CMD ["bundle", "exec", "puma", "-w", "2"]
```

Look for this line in the app's log:

```
prioby: sdk 1.1.0 on, sending to http://parca:7070; hooks: pg, net-http; memory: off
```

## What it hooks

| Library | Hooked | Kind | Tested |
|---|---|---|---|
| `pg` | `PG.connect` / `PG::Connection.new`, `exec`, `exec_params`, `async_exec`, `query`, `close` | `db` | pg 1.7.1 |
| `mysql2` | `Mysql2::Client.new`, `query`; `Mysql2::Statement#execute` | `db` | 0.5.7 (with a fake in the self-check) |
| `trilogy` | `Trilogy.new`, `query` | `db` | 2.13.3 (with a fake in the self-check) |
| `redis-client`, and `redis` 5 or newer (built on it) | `RedisClient#call`, `call_v`, `call_once`, `call_once_v`, `blocking_call`, `blocking_call_v`, `pipelined`, `multi` | `db` | redis-client 0.31.0 with redis 6.1.1 |
| `Net::HTTP` | `start` with a block, `request` (`Net::HTTP.get` and `post` go through them) | `http` | Ruby 3.3 standard library |

- Tested in the lab with a plain Ruby server and with Puma 8.2.0 in cluster mode (`-w 2`, `RUBYOPT=-rprioby`). Rails and Sidekiq are not tested. Libraries built on `Net::HTTP` (Faraday's default adapter, HTTParty) are not tested per library.
- With blocking calls the collector already names the method. The SDK matters under a fiber scheduler, where the waiting thread runs the scheduler (not tested in the lab).
- `db` series have an `operation` label: `SELECT orders`, the statement's first word and the table after `FROM`, `INTO` or `UPDATE`, never values; for Redis the command, `GET`, never keys or values. The first 50 different operations in a process get their own label, later ones `other`. A connect, `close`, a prepared statement's `execute`, `pipelined` and `multi` have none.
- Cost per call: the call is timed and counted every time, but the full stack (`caller_locations`, the expensive part) is taken for the first call from each line of code in every upload window and then for about 1 call in 16; at upload, the time and calls of the others go to the stacks taken from the same line, in proportion. Measured with Ruby 3.3 on one CPU, a hooked no-op `exec_params`: 2.2–2.7 µs per call at a stack depth of 10 and 3.2–4.3 µs at 60 and 120 (it was 6.6–7.5 and 20–23 µs when every call took its stack), against 0.1 µs without the SDK; 3 interleaved rounds on a quiet host (on a busy host both were higher, 3–9 µs against 7–44 µs).
- Not hooked: `redis` 4 and older, HTTP clients not built on `Net::HTTP` (`async-http`, `httpx`, Typhoeus). Faraday's default adapter and HTTParty use `Net::HTTP`.

## Count calls of your methods

```sh
PRIOBY_COUNT=priced,Repo.save RUBYLIB=/opt/prioby/lib ruby -rprioby app.rb
```

Sends `prioby_calls` with `calls` (exact count) and `call_time` (nanoseconds from the call until it returns or raises), per stack: the method is the leaf, its callers above it. The startup line shows `count Repo.save priced` among the hooks.

- A name is a method name (`save`: every method of that name, top-level `def` too) or a class and method (`Repo.save`: the instance or singleton method `save` of `Repo` or `Shop::Repo`).
- How: as each listed method is defined (`method_added`, `singleton_method_added`), it gets its own `TracePoint` aimed at it (`enable(target:)`), so no other method pays anything.
- The method itself is not changed (its visibility neither). A method made with `define_method` is counted too; its leaf frame is named after the block (`block in <class:Repo>`).
- Not counted: methods defined before the SDK loads (load it with `-rprioby`, first) and methods of a class whose own `self.method_added` does not call `super`.
- Tested in the lab with Ruby 3.3 and 3.4: 500 + 500 + 5 calls gave exactly those counts in Parca, and 5 calls sleeping 50 ms gave 254 ms.

## Memory

Off unless `PRIOBY_MEMORY=1`. The startup line ends with `memory: on` or `memory: off`.

`ObjectSpace.trace_object_allocations` for 0.2 s of every 10 s. The value is the bytes of the objects allocated in that window that are still alive at the upload, by allocating method: which methods allocate memory that stays, not how much memory the process holds. It is sent as the sample type `window_inuse_space` (not `inuse_space`), so it is not mistaken for memory in use. An object keeps only its allocation line, so each sample has one frame: the method or block that owns that line. Memory allocated inside a library is shown under the library method, not under the app method that called it.

Cost: Ruby has no way to list only the traced objects, so every upload walks the whole heap (`ObjectSpace.each_object`) while holding the GVL. Measured with Ruby 3.3 on one CPU: about 110 ms per 2 million live objects, every 10 s, in every process (each Puma worker). A small lab app lost no requests (+0.6%); a Rails app with a large heap pauses for that long at each upload, which shows in p99 latency. This is why it is off by default.

## HTTPS with a private CA

With `PRIOBY_SERVER=https://…` the SDK checks the server's certificate against the system's CA certificates (OpenSSL). If a private CA signed it (the secure Parca setup's own CA, for example), point `SSL_CERT_FILE` at a PEM file holding that CA:

```dockerfile
COPY ca.pem /opt/prioby/ca.pem
RUN cat /etc/ssl/certs/ca-certificates.crt /opt/prioby/ca.pem > /opt/prioby/ca-bundle.pem
ENV SSL_CERT_FILE=/opt/prioby/ca-bundle.pem
```

`SSL_CERT_FILE` replaces the system list for the whole process, so the bundle above keeps the public CAs for the app's own HTTPS calls. An untrusted certificate shows as `prioby: writeraw: SSL_connect returned=1 … certificate verify failed (self-signed certificate)`.

## Self-check

```sh
ruby sdk/ruby/lib/prioby.rb   # prints "self-check ok"
```

It also runs small Ruby programs with the SDK on: with a `pg` that fails to load, an unreachable server and an unreadable `PRIOBY_FLUSH` (each must run to the end; the SDK warns and uses 10 s), `PRIOBY_FLUSH=10s` (accepted), one that forks with `PRIOBY_MEMORY=1`, against a local test server given as `host:port/` (the child must send, with the token header and labels, and `window_inuse_space` must arrive), one with `PRIOBY_COUNT` (a top-level method, a slow one, one that raises, an instance and a singleton method of a class in a module: the exact counts and callers, `prioby_calls` sent by the last upload at exit, no memory by default), and one with fake `pg`, `mysql2`, `trilogy` and `redis-client` and a real `Net::HTTP` request: each hook's caller, call count and `operation` label, the `other` label past 50, 200 calls from one line (stacks sampled; calls and time exact after the share), and the series sent at exit.
