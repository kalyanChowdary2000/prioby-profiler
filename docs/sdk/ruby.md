# Prioby SDK: Ruby

Names the method behind each `pg` query and `Net::HTTP` request (`prioby_async`), and reports live memory by allocating method (`prioby_memory`). Standard library only: [`sdk/ruby/lib/prioby.rb`](../../sdk/ruby/lib/prioby.rb). Ruby 3.1 or newer.

```sh
RUBYLIB=/path/to/sdk/ruby/lib PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 ruby -rprioby app.rb
```

With Bundler: `bundle exec ruby -rprioby app.rb`.

- Async: `Module#prepend` on `PG::Connection` (`new`, `exec`, `exec_params`, `async_exec`, `query`, `close`) and `Net::HTTP` (`start` with a block, `request`). With blocking calls the collector already names the method. The SDK matters under a fiber scheduler, where the waiting thread runs the scheduler (not tested in the lab).
- Memory: `ObjectSpace.trace_object_allocations` for 0.2 s of every 10 s. An object keeps only its allocation line, so each sample has one frame: the method or block that owns that line. Memory allocated inside a library is shown under the library method, not under the app method that called it.
- Cost in the lab: no measurable change in requests.

Self-check: `ruby sdk/ruby/lib/prioby.rb` prints `self-check ok`.
