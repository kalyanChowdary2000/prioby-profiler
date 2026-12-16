require "json"
require "net/http"
require "pg"
require "pyroscope"
require "webrick"

DSN = "postgresql://postgres:shop@tm-db:5432/shop"
SHIPPING_URI = URI("http://tm-shipping:8080/quote?items=3")
SQL = "SELECT p.id, p.name, p.price_cents, p.stock, p.description " \
      "FROM products p, (SELECT pg_sleep(0.03)) s ORDER BY p.id LIMIT 200"
CPU_N = 200_000 # calibrated to ~10 ms per call in the container
CATALOG_CACHE = [] # keeps the last 60 lists alive
CACHE_LOCK = Mutex.new

# The gem has no upload-interval option (the Rust agent uses its 10 s default).
# PYROSCOPE=off runs the app without Pyroscope, to test Parca and Coroot without it in the way.
unless ENV["PYROSCOPE"] == "off"
  Pyroscope.configure do |config|
    config.application_name = "tm-ruby"
    config.server_address = "http://tm-pyroscope:4040"
  end
end

def score_orders
  s = 0.0
  i = 0
  while i < CPU_N
    s += Math.sqrt(i * 7.3) % 3
    i += 1
  end
  s
end

def render_catalog_rows
  rows = Array.new(10_000) do |i|
    "#{i},Product #{i},variant-#{i % 7},#{format('%.2f', (i * 37) % 10_000 / 100.0)},A sturdy everyday item."
  end
  CACHE_LOCK.synchronize do
    CATALOG_CACHE << rows
    CATALOG_CACHE.shift while CATALOG_CACHE.size > 60
  end
  rows.size
end

def save_receipt_sync
  f = File.open("/tmp/receipts.log", "a")
  begin
    f.write("#{Time.now.to_f},receipt,42.00\n")
    f.flush
    f.fsync
  ensure
    f.close
  end
  1
end

def list_products
  conn = PG.connect(DSN)
  begin
    conn.exec(SQL).ntuples
  ensure
    conn.close
  end
end

def get_shipping_quote
  JSON.parse(Net::HTTP.get(SHIPPING_URI))
end

STATS = {}
STATS_LOCK = Mutex.new

def timed(name)
  t0 = Process.clock_gettime(Process::CLOCK_MONOTONIC)
  begin
    send(name)
  ensure
    ms = (Process.clock_gettime(Process::CLOCK_MONOTONIC) - t0) * 1000
    STATS_LOCK.synchronize do
      st = (STATS[name.to_s] ||= { "calls" => 0, "totalMs" => 0.0 })
      st["calls"] += 1
      st["totalMs"] += ms
    end
  end
end

ROUTES = {
  ["GET", "/cpu"] => -> { timed(:score_orders) },
  ["POST", "/memory"] => -> { timed(:render_catalog_rows) },
  ["POST", "/disk"] => -> { timed(:save_receipt_sync) },
  ["GET", "/db"] => -> { timed(:list_products) },
  ["GET", "/net"] => -> { timed(:get_shipping_quote) },
  ["GET", "/stats"] => -> { STATS_LOCK.synchronize { STATS.transform_values(&:dup) } },
  ["POST", "/stats/reset"] => -> { STATS_LOCK.synchronize { STATS.clear }; "ok" },
  ["GET", "/health"] => -> { "ok" },
}

server = WEBrick::HTTPServer.new(Port: 8080, BindAddress: "0.0.0.0",
                                 Logger: WEBrick::Log.new($stderr, WEBrick::Log::WARN), AccessLog: [])
server.mount_proc "/" do |req, res|
  route = ROUTES[[req.request_method, req.path]]
  if route.nil?
    res.status = 404
    res.body = "not found"
    next
  end
  begin
    result = route.call
    if result.is_a?(String)
      res["Content-Type"] = "text/plain"
      res.body = result
    else
      res["Content-Type"] = "application/json"
      res.body = JSON.generate(result)
    end
  rescue => e
    res.status = 500
    res.body = "error: #{e.class}: #{e.message}"
  end
end
trap("TERM") { server.shutdown }
server.start
