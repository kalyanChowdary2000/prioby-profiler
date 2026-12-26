# Prioby SDK: Ruby

The collector alone already names the method behind each database, network and disk wait of a Ruby app. The SDK adds what it cannot see:

- **which query or command** a method waited for: `SELECT orders`, `GET` ([what it hooks](#what-it-hooks)),
- the method behind a wait **under a fiber scheduler** (Falcon, `async`), where the waiting thread runs the scheduler,
- **exact calls and time** of methods you name ([count calls](#count-calls-of-your-methods)),
- **memory** by allocating method ([memory](#memory)).

It is one file, [`prioby.rb`](../../sdk/ruby/lib/prioby.rb), and uses only Ruby's standard library. Ruby 3.1 or newer, Linux. The settings of all SDKs: [README](README.md#settings-all-sdks).

## Turn it on

**1.** Put the file next to your Dockerfile, and commit it with your app:

```sh
curl -fsSLO https://raw.githubusercontent.com/kalyanChowdary2000/prioby-profiler/main/sdk/ruby/lib/prioby.rb
```

**2.** Add two lines at the end of the Dockerfile. The start command stays as it is.

```dockerfile
COPY prioby.rb /opt/prioby/prioby.rb
ENV RUBYOPT=-r/opt/prioby/prioby.rb PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 PRIOBY_SERVICE=shop
```

`PRIOBY_SERVER` is your Parca server, as the app reaches it ([which address?](README.md#reaching-the-parca-server)). `PRIOBY_SERVICE` is your name for the app.

**3.** Build, start the app, use it, and look for these lines in its log:

```
prioby: sdk 1.5.0 on, sending to http://parca:7070; hooks: none yet (pg, mysql2, trilogy, redis-client, net-http when the app loads them); memory: off
prioby: hooked pg
```

After 10 seconds its data is on the Prioby page: open the app on **Apps**, or put `#/sdk` at the end of the page's address for a list of all apps with an SDK. This is all a Rails app needs, with Puma in cluster mode too: tested with a new Rails 8.1 app and its own Dockerfile (Puma with two workers, Thruster, Bootsnap, YJIT, PostgreSQL), Ruby 3.4.

`RUBYOPT` reaches every Ruby process of the container. Each one prints the first line and sends its own data, so a Rails app prints it two or three times at its start (Thruster, `bin/rails`).

| How the app runs | What changes |
|---|---|
| `RUBYOPT` is already in use | keep its value: `RUBYOPT="--yjit -r/opt/prioby/prioby.rb"` |
| Without Docker (systemd, a shell) | the same variables in the app's environment, with the full path of the file |
| One script | `PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=… ruby -r/opt/prioby/prioby.rb app.rb` |
| Kubernetes | the two lines stay in the Dockerfile; the `PRIOBY_…` variables can come from the pod instead ([example](README.md#kubernetes)) |
| Resque | also set `RUN_AT_EXIT_HOOKS=1`: Resque runs each job in a process of its own, which otherwise ends without sending its data |

If it does not work, the log says why:

| In the log | Reason |
|---|---|
| no `prioby:` line | the process does not have `PRIOBY_SDK_ENABLED`, or a deployment setting replaced `RUBYOPT` |
| `cannot load such file -- /opt/prioby/prioby.rb`, and Ruby stops | the image does not have the file: set `RUBYOPT` in the Dockerfile, not in settings that other images share. Or the app's user may not read it: `COPY --chmod=644 …` |
| `prioby: off: …`, `prioby: not started: …` | the reason follows. The app runs on without the SDK |
| `prioby: writeraw: http://…` | the upload to that address failed, the reason follows. At most one line a minute; the data of that upload is lost |
| no `prioby: hooked pg` | the app did not load that library, or it is not one of those below |

## What it hooks

| Library | Timed | Not timed |
|---|---|---|
| `pg` | connecting; `exec`, `exec_params`, `query`, `prepare`, `exec_prepared` and their `async_` and `sync_` forms; `copy_data` | `send_query` with `get_result`; `wait_for_notify` |
| `mysql2` | connecting; `query`, `prepare`, `Statement#execute` | with `async: true` only the sending is timed |
| `trilogy` | connecting; `query` | |
| `redis-client`, and `redis` 5 or newer, which is built on it | connecting; every command; `pipelined`, `multi` | `redis` 4 and older |
| `Net::HTTP` | connecting; every request until its body is read | clients that do not use it: `httpx`, `async-http`, Typhoeus |

What is built on these is timed with them: Active Record, Sequel, Sidekiq, Faraday (its default adapter), HTTParty, `open-uri`. The collector still names the waits of everything in the last column. Other database gems (`sqlite3`, `mongo`) are not hooked.

- **A call** is one query, one command or one request; a pipeline or a `multi` is one call, and so is a call that fails. To prepare a statement, to open an HTTP connection, and to read a body in the block you gave to `request`, is time without a call.
- **The time** is what your method waited: from the call until the library returned, Ruby's global lock after the answer included. The time in a block that you give to the library (`exec(sql) { |result| … }`) is yours, not the query's, and the calls made inside it are recorded on their own.
- **The operation** is the first word of the SQL and its table, `SELECT orders`, or the Redis command, `GET`. Never a value ([the rule](spec.md#5-labels)). A prepared statement has the operation of its SQL. Connections and pipelines have none. The first 50 operations of a process get their own label, later ones `other`; their methods stay apart.
- **The method** has its class, as the collector writes it: `OrdersController#index`, `Order.paid_total`. Queries in a view show under the view: `_app_views_orders_index_html_erb`. Before Ruby 3.4 the class is read from your source files, so a method that a block defines (`define_method`, `Struct.new do … end`) shows without it. Line numbers are those of the call in your own files; a library's method shows the line of its first call.
- A call shows once it has ended. Calls in a Ractor other than the main one are not recorded. A query that Active Record runs in the background (`load_async`) shows without your method, because a thread of its pool runs it.
- Waiting for work shows too: `BRPOP` is a Sidekiq process with nothing to do, not a slow Redis.

Tested on Ruby 3.1 and 3.4 against PostgreSQL 17, MariaDB 11.8 and Redis 8: `pg` 1.7.1, `mysql2` 0.5.7, `trilogy` 2.13.3, `redis` 5.4.1 with `redis-client` 0.32.0, Sequel 5.111, Faraday 2.17, HTTParty 0.25, and Active Record (7.2 on Ruby 3.1, 8.1 on 3.4) with `pg`, `mysql2` and `trilogy`. On Ruby 3.1 also `pg` 1.2 to 1.5, `mysql2` 0.5.4, `trilogy` 2.4 and `redis-client` 0.14. On Ruby 3.4 also: Rails 8.1, Sidekiq 8.1.8, Solid Queue 1.7, Resque 3.3, Sinatra 4.2, `async` 2.46 (queries at the same time, each under its method), and next to OpenTelemetry's instrumentation, rack-mini-profiler, httplog and WebMock. The self-check runs on Ruby 3.1 to 4.0, in the Debian and the Alpine image.

## What it does in your process

- It loads nothing before your app does, so the gem versions of your `Gemfile.lock` stay. A library is hooked when your app has loaded it.
- An error of the SDK never reaches your app: the call runs, and the log gets one line a minute at most.
- It adds one thread. With it, Ruby no longer ends a program in which every thread waits for ever (`No live threads left. Deadlock?`). Servers that fork work as before, and each process sends its own data with its own `pid`: tested with Puma in cluster mode, Unicorn, Solid Queue and `Process.daemon`.
- Every 10 seconds (`PRIOBY_FLUSH`) it sends what it collected, straight to `PRIOBY_SERVER`: it does not use `http_proxy` and follows no redirect. A password in `PRIOBY_SERVER` and `PRIOBY_TOKEN` go to that server only and are never printed. Give the token when the container starts, not in the Dockerfile.
- At the end of a program, `SIGTERM` and `SIGINT` included, it sends the rest and waits at most 2 seconds for that. With Resque each job is such a program: while the Parca server does not answer, every job takes up to 2 seconds longer. `exit!` and `SIGKILL` (a `docker stop` that takes longer than 10 seconds) lose the last part.

## Count calls of your methods

```sh
PRIOBY_COUNT=priced,Repo.save
```

Sends `prioby_calls`: the exact number of calls of these methods, and their time from the call until they return or raise, with their callers. The startup line shows `count Repo.save priced` among the hooks.

- A name is a method (`save`: every method of that name) or a class and a method (`Repo.save` or `Repo#save`: the instance or class method `save` of `Repo`, also of `Shop::Repo`).
- Only these methods cost anything (a `TracePoint` on each), and they are not changed. One made with `define_method` is counted under the name of its block, `block in <class:Repo>`.
- Not counted: methods defined before the SDK loads, methods without Ruby code (`attr_accessor`, C extensions), and those of a class whose own `self.method_added` does not call `super`. At most 5,000 methods are counted, which only an app that makes new ones while it runs should reach; the log then says so.
- Counted twice on Ruby 3.3, 3.4 and 4.0: a method made by `define_method` that `module_function` copies or a subclass makes public or private again, and one whose alias is listed too. A method made by `def` is counted once in all of these cases.
- A name that no method has is said in the log, at the end of the process or after a minute: `prioby: PRIOBY_COUNT: nothing counted for Repo.sav: …`. A helper process that does not load your classes (`rake`, `rails db:prepare`) says it too.

## Memory

Off unless `PRIOBY_MEMORY=1`; the startup line ends with `memory: on` or `memory: off`.

It shows which methods allocate memory that stays, not how much memory the process holds: Ruby's `ObjectSpace` traces allocations for 0.2 s of every 10 s, and the value is the bytes of those objects that are still alive at the upload (`window_inuse_space`). When busy threads make the tracing end late, the value is scaled back to 0.2 s. An object keeps only the line that allocated it, so each sample is one method without its callers, and memory allocated inside a library shows under the library's method.

Ruby cannot list only the traced objects, so every upload walks the whole heap: about 110 ms for 2 million live objects (Ruby 3.3, one CPU), in every process. That is why it is off by default.

## Cost

Every call is timed and counted. Its stack, the expensive part, is taken for at most 100 calls a second in a process. In an app with fewer calls the split between your methods is exact. Above that it is an estimate: an operation with few calls keeps all its stacks, the busy ones get the same number each, and a stack counts for the calls it was picked from. The totals of an operation stay exact.

| CPU time | SDK off | v1.2.1 | this version |
|---|---|---|---|
| a hooked call, always the same SQL text | 0.1 µs | 8–11 µs | 0.8–1 µs |
| a hooked call, a new SQL text every time | 0.1 µs | 9–10 µs | 5–6 µs |
| a counted call | 0.03 µs | 10–47 µs | 0.7–0.9 µs |
| a Rails request of 2.4–3.7 ms with five queries | | + 0.17–0.45 ms | + 0.09–0.19 ms |
| loading the SDK, once per process | | 46 ms | 9 ms |

- **One stack** takes 3 µs when it is 10 frames deep. In a Rails request it is about 150 frames deep and takes 50–80 µs: at most 0.5% to 0.8% of one CPU per process. When a Rails app has so little traffic that every query gets its stack, five queries add 0.45 to 0.65 ms to a request.
- **An upload**, every 10 seconds, takes 10–40 ms with 100 different stacks and 40–210 ms with 1,000, in a thread that gives way to yours: another thread waited 26 ms at most. When your threads compute without a pause, the upload waits for Ruby's global lock at each step: beside five such threads it took 6 seconds, the first one 11 to 27. Nothing is lost by that.
- **Memory:** 1.5 MiB in a small program, 7 MiB in a Rails worker.

Measured in containers with one CPU each on a busy machine: a library method that does nothing, Ruby 3.3 and 3.4, stacks 10 to 120 frames deep, 3 rounds in turns, medians. Rails 8.1 in production mode with YJIT: one process that switches the recording on and off in turns every three requests, 3 runs in turns of 225 to 654 pairs, median difference. Loading: Ruby 3.3, 25 runs in turns.

## HTTPS with a private CA

With `PRIOBY_SERVER=https://…` the SDK checks the server's certificate against the CA certificates of the image. When a private CA signed it (the secure Parca setup's own, for example), the log says `certificate verify failed (unable to get local issuer certificate) (a private CA: set SSL_CERT_FILE to a file with its certificate)`. `SSL_CERT_FILE` replaces the image's list for the whole Ruby process, so give it a file with both. These lines go before the `USER` line of the Dockerfile, if it has one:

```dockerfile
COPY ca.pem /opt/prioby/ca.pem
RUN cat /etc/ssl/certs/ca-certificates.crt /opt/prioby/ca.pem > /opt/prioby/ca-bundle.pem
ENV SSL_CERT_FILE=/opt/prioby/ca-bundle.pem
```

## Self-check

```sh
ruby sdk/ruby/lib/prioby.rb
```

It prints `self-check ok`, and needs no server and no gem. It runs small programs with the SDK on, against stand-ins for the libraries and for Parca, and compares what arrives (methods, calls, times, labels) and that the programs behave as without the SDK: their results, exit status, random numbers, loaded files and variables.
