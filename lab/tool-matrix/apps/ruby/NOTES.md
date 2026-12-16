# tm-ruby notes

Start: `docker compose -f apps/ruby/compose.yml up -d --build`. Host port 9107.

## Stack
- Ruby 3.3.14 (`ruby:3.3-slim`, linux/arm64), WEBrick 1.9.2 (one thread per connection), pg 1.7.1 (one connection per call), `Net::HTTP`.
- `score_orders`: `CPU_N = 200_000` gives about 10.0 ms per call (200 sequential calls averaged 9.98 ms).
- Every problem function is called through `timed(:name)` (uses `send`), which feeds `/stats`. In profiles the functions show up as `Object#score_orders`, `Object#render_catalog_rows` (plus `block in render_catalog_rows`), `Object#save_receipt_sync`, `Object#list_products` and `Object#get_shipping_quote`.

## Pyroscope SDK
- `pyroscope` gem 1.1.9, platform `aarch64-linux` (rbspy-based Rust agent through FFI; ffi 1.17.4). Settings: `application_name="tm-ruby"`, `server_address="http://tm-pyroscope:4040"`. Everything else is left at the defaults: `oncpu=true`, `sample_rate=100`, `report_encoding=pprof`.
- The gem offers only CPU sampling. Its whole `Config` struct (`lib/pyroscope.rb` in the 1.1.9 gem) is: `application_name`, `server_address`, basic auth, `log_level`, `sample_rate`, `oncpu`, `report_pid`, `report_thread_id`, `tags`, `compression`, `report_encoding`, `autoinstrument_rails`, `tenant_id`, `http_headers`. It has no memory or allocation option and no upload-interval option, so the agent's built-in 10 s interval applies.

## Profile type IDs Pyroscope received for `service_name="tm-ruby"` (Series API, 2026-12-14)
- `process_cpu:cpu:nanoseconds:cpu:nanoseconds`

## Observations / problems
- WEBrick logs this for every `POST` that has no body and no `Content-Length` header (for example `curl -X POST`): `ERROR HTTPRequest#fixup: WEBrick::HTTPStatus::LengthRequired occurred.` The response has already been sent with status 200 and `/stats` counts the call, so this is only log noise. Sending `Content-Length: 0` (`curl -d ''`) avoids it.
- Under mixed concurrent load, `list_products` averaged about 185 ms against about 55 ms when idle. The cause is GVL contention: threads that finish waiting on I/O queue behind the CPU-bound `score_orders` and `render_catalog_rows` threads. This is normal CRuby behaviour, but a judge comparing `/stats` wall time with profile data should know about it.
