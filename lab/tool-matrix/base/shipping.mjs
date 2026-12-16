// Shipping-price service: the app's network dependency. Answers after ~60 ms, like a slow third-party API.
import http from "node:http"
http.createServer((req, res) => {
  const items = Number(new URL(req.url, "http://x").searchParams.get("items")) || 1
  setTimeout(() => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ carrier: "ParcelCo", priceCents: 499 + items * 120, days: 2 + (items % 3) }))
  }, 60)
}).listen(8080, () => console.log("shipping on :8080"))
