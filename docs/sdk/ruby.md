# Prioby SDK: Ruby

Names the method behind each `pg` query and `Net::HTTP` request (`prioby_async`), and reports live memory by allocating method (`prioby_memory`). Standard library only: [`sdk/ruby/lib/prioby.rb`](../../sdk/ruby/lib/prioby.rb). Ruby 3.1 or newer, Linux. Settings, memory and cost for all languages: [README](README.md).

## Turn it on

Copy the folder `sdk/ruby` into the image, put its `lib` on `RUBYLIB`, and add `-rprioby` to how Ruby starts. `RUBYOPT` does this for any start command. Always also set `PRIOBY_SDK_ENABLED=1` and `PRIOBY_SERVER` (it must be reachable from the app: [README](README.md#reaching-the-parca-server)).

| How the app starts | With the SDK |
|---|---|
| `ruby app.rb` | `RUBYLIB=/opt/prioby/lib ruby -rprioby app.rb` |
| `bundle exec ruby app.rb` | `RUBYLIB=/opt/prioby/lib bundle exec ruby -rprioby app.rb` |
| `bundle exec rails server`, `bundle exec puma`, `bundle exec sidekiq` | `RUBYLIB=/opt/prioby/lib RUBYOPT=-rprioby bundle exec …` (unchanged command) |

- `RUBYOPT` reaches every Ruby process started with that environment (`rake`, `bundle` itself); each one prints the startup line and sends its own data.
- With Bundler, `RUBYLIB` is the simple way. If you install the SDK as a gem instead, it must be in the `Gemfile`: Bundler hides gems that are not, and `-rprioby` then stops Ruby with a `LoadError` before the SDK runs.
- Puma cluster mode (`-w N`), Unicorn, and other servers that fork: each forked worker starts its own upload thread and sends its data with its own `pid`.

Dockerfile:

```dockerfile
COPY sdk/ruby /opt/prioby
ENV RUBYLIB=/opt/prioby/lib RUBYOPT=-rprioby \
    PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 PRIOBY_SERVICE=shop
CMD ["bundle", "exec", "puma", "-w", "2"]
```

Look for this line in the app's log:

```
prioby: sdk 0.1.0 on, sending to http://parca:7070; hooks: pg, net-http; memory: on
```

## What it hooks

| Library | Hooked | Kind | Tested |
|---|---|---|---|
| `pg` | `PG.connect` / `PG::Connection.new`, `exec`, `exec_params`, `async_exec`, `query`, `close` | `db` | pg 1.7.1 |
| `Net::HTTP` | `start` with a block, `request` (`Net::HTTP.get` and `post` go through them) | `http` | Ruby 3.3 standard library |

- Tested in the lab with a plain Ruby server and with Puma 8.2.0 in cluster mode (`-w 2`, `RUBYOPT=-rprioby`). Rails and Sidekiq are not tested. Libraries built on `Net::HTTP` (Faraday's default adapter, HTTParty) are not tested per library.
- With blocking calls the collector already names the method. The SDK matters under a fiber scheduler, where the waiting thread runs the scheduler (not tested in the lab).
- Not hooked: `mysql2`, `redis`, other HTTP clients.

## Memory

`ObjectSpace.trace_object_allocations` for 0.2 s of every 10 s. An object keeps only its allocation line, so each sample has one frame: the method or block that owns that line. Memory allocated inside a library is shown under the library method, not under the app method that called it.

## Self-check

```sh
ruby sdk/ruby/lib/prioby.rb   # prints "self-check ok"
```

It also runs small Ruby programs with the SDK on: with a `pg` that fails to load, an unreachable server and a bad setting (each must run to the end), and one that forks, against a local test server (the child must send, with the token header and labels).
