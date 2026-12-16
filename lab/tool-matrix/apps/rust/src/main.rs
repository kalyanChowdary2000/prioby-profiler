// tm-rust: five planted problems (CPU, memory, disk, DB wait, network wait), one named function each,
// plus async variants of /db and /net run with a shared tokio runtime's block_on.
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::ffi::CStr;
use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use pyroscope::backend::{jemalloc_backend, pprof_backend, BackendConfig, PprofConfig};
use pyroscope::pyroscope::PyroscopeAgentBuilder;
use serde_json::{json, Value};
use tiny_http::{Header, Method, Request, Response, Server};

#[global_allocator]
static ALLOC: tikv_jemallocator::Jemalloc = tikv_jemallocator::Jemalloc;
#[export_name = "_rjem_malloc_conf"]
static MALLOC_CONF: &CStr = c"prof:true,prof_active:true,lg_prof_sample:19";

const DB_URL: &str = "host=tm-db user=postgres password=shop dbname=shop";
const QUERY: &str = "SELECT p.id, p.name, p.price_cents, p.stock, p.description FROM products p, (SELECT pg_sleep(0.03)) s ORDER BY p.id LIMIT 200";
const SHIPPING_URL: &str = "http://tm-shipping:8080/quote?items=3";

static CPU_ITERS: AtomicUsize = AtomicUsize::new(1_000_000);
static CATALOG_CACHE: Mutex<VecDeque<Vec<String>>> = Mutex::new(VecDeque::new());
static STATS: LazyLock<Mutex<HashMap<&'static str, (u64, f64)>>> = LazyLock::new(Default::default);
static RT: LazyLock<tokio::runtime::Runtime> =
    LazyLock::new(|| tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap());
static UREQ: LazyLock<ureq::Agent> = LazyLock::new(ureq::Agent::new_with_defaults);
static REQWEST: LazyLock<reqwest::Client> = LazyLock::new(reqwest::Client::new);
// shortcut: 8 round-robin tokio-postgres connections instead of a pool crate; fine for this lab's load.
static ASYNC_DB: tokio::sync::OnceCell<Vec<tokio_postgres::Client>> = tokio::sync::OnceCell::const_new();
static ASYNC_NEXT: AtomicUsize = AtomicUsize::new(0);

thread_local! {
    // one blocking postgres connection per worker thread
    static DB: RefCell<Option<postgres::Client>> = const { RefCell::new(None) };
}

type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

fn score_orders() -> f64 {
    let n = CPU_ITERS.load(Ordering::Relaxed);
    let mut s = 0.0;
    for i in 0..n {
        s += (i as f64 * 7.3).sqrt() % 3.0;
    }
    s
}

fn render_catalog_rows() -> usize {
    let mut rows = Vec::with_capacity(10_000);
    for i in 0..10_000 {
        rows.push(format!("{i},Product {i},variant-{},{},A sturdy everyday item.", i % 7, 100 + (i * 37) % 9900));
    }
    let n = rows.len();
    let mut cache = CATALOG_CACHE.lock().unwrap();
    cache.push_back(rows);
    while cache.len() > 60 {
        cache.pop_front();
    }
    n
}

fn save_receipt_sync() -> Res<()> {
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open("/tmp/receipts.log")?;
    writeln!(f, "receipt {:?}", std::time::SystemTime::now())?;
    f.sync_all()?;
    Ok(())
}

fn list_products() -> Res<usize> {
    DB.with(|cell| {
        let mut slot = cell.borrow_mut();
        if slot.is_none() {
            *slot = Some(postgres::Client::connect(DB_URL, postgres::NoTls)?);
        }
        match slot.as_mut().unwrap().query(QUERY, &[]) {
            Ok(rows) => Ok(rows.len()),
            Err(e) => {
                *slot = None; // reconnect next time
                Err(e.into())
            }
        }
    })
}

fn get_shipping_quote() -> Res<Value> {
    Ok(UREQ.get(SHIPPING_URL).call()?.body_mut().read_json::<Value>()?)
}

async fn list_products_async() -> Res<usize> {
    let clients = ASYNC_DB
        .get_or_try_init(|| async {
            let mut v = Vec::new();
            for _ in 0..8 {
                let (client, conn) = tokio_postgres::connect(DB_URL, tokio_postgres::NoTls).await?;
                tokio::spawn(async move {
                    if let Err(e) = conn.await {
                        log::error!("tokio-postgres connection error: {e}");
                    }
                });
                v.push(client);
            }
            Ok::<_, tokio_postgres::Error>(v)
        })
        .await?;
    let client = &clients[ASYNC_NEXT.fetch_add(1, Ordering::Relaxed) % clients.len()];
    Ok(client.query(QUERY, &[]).await?.len())
}

async fn get_shipping_quote_async() -> Res<Value> {
    Ok(REQWEST.get(SHIPPING_URL).send().await?.error_for_status()?.json::<Value>().await?)
}

fn timed<T>(name: &'static str, f: impl FnOnce() -> T) -> T {
    let t = Instant::now();
    let out = f();
    let ms = t.elapsed().as_secs_f64() * 1000.0;
    let mut stats = STATS.lock().unwrap();
    let e = stats.entry(name).or_default();
    e.0 += 1;
    e.1 += ms;
    out
}

fn reply_json(req: Request, v: Res<Value>) {
    let ct: Header = "Content-Type: application/json".parse().unwrap();
    let resp = match v {
        Ok(v) => Response::from_string(v.to_string()).with_header(ct),
        Err(e) => Response::from_string(json!({ "error": e.to_string() }).to_string()).with_header(ct).with_status_code(500),
    };
    let _ = req.respond(resp);
}

fn heap_profile() -> Res<Vec<u8>> {
    let ctl = jemalloc_pprof::PROF_CTL.as_ref().ok_or("jemalloc profiling not available")?;
    Ok(ctl.blocking_lock().dump_pprof().map_err(|e| e.to_string())?)
}

fn handle(req: Request) {
    let path = req.url().split('?').next().unwrap_or("").to_string();
    match (req.method(), path.as_str()) {
        (Method::Get, "/cpu") => reply_json(req, Ok(json!({ "score": timed("score_orders", score_orders) }))),
        (Method::Post, "/memory") => reply_json(req, Ok(json!({ "count": timed("render_catalog_rows", render_catalog_rows) }))),
        (Method::Post, "/disk") => reply_json(req, timed("save_receipt_sync", save_receipt_sync).map(|_| json!({ "ok": true }))),
        (Method::Get, "/db") => reply_json(req, timed("list_products", list_products).map(|n| json!({ "rows": n }))),
        (Method::Get, "/net") => reply_json(req, timed("get_shipping_quote", get_shipping_quote)),
        (Method::Get, "/db-async") => {
            let r = timed("list_products_async", || RT.block_on(list_products_async()));
            reply_json(req, r.map(|n| json!({ "rows": n })))
        }
        (Method::Get, "/net-async") => {
            let r = timed("get_shipping_quote_async", || RT.block_on(get_shipping_quote_async()));
            reply_json(req, r)
        }
        (Method::Get, "/stats") => {
            let stats = STATS.lock().unwrap();
            let v: serde_json::Map<String, Value> =
                stats.iter().map(|(k, (c, ms))| (k.to_string(), json!({ "calls": c, "totalMs": ms }))).collect();
            drop(stats);
            reply_json(req, Ok(Value::Object(v)))
        }
        (Method::Post, "/stats/reset") => {
            STATS.lock().unwrap().clear();
            let _ = req.respond(Response::from_string("ok"));
        }
        (Method::Get, "/health") => {
            let _ = req.respond(Response::from_string("ok"));
        }
        (Method::Get, "/debug/pprof/heap") => match heap_profile() {
            Ok(b) => {
                let _ = req.respond(Response::from_data(b).with_header("Content-Type: application/octet-stream".parse::<Header>().unwrap()));
            }
            Err(e) => {
                let _ = req.respond(Response::from_string(e.to_string()).with_status_code(500));
            }
        },
        _ => {
            let _ = req.respond(Response::from_string("not found").with_status_code(404));
        }
    }
}

// Sets CPU_ITERS so score_orders takes about 10 ms here; CPU_ITERS env overrides.
fn calibrate() {
    CPU_ITERS.store(2_000_000, Ordering::Relaxed);
    let t = Instant::now();
    std::hint::black_box(score_orders());
    let ms = t.elapsed().as_secs_f64() * 1000.0;
    let n = std::env::var("CPU_ITERS").ok().and_then(|v| v.parse().ok()).unwrap_or((2_000_000.0 * 10.0 / ms) as usize);
    CPU_ITERS.store(n, Ordering::Relaxed);
    log::info!("CPU_ITERS={n}");
}

fn main() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    calibrate();

    let server_url = std::env::var("PYROSCOPE_SERVER_ADDRESS").unwrap_or("http://tm-pyroscope:4040".into());
    // One agent per backend: the builder takes a single backend.
    let cpu = PyroscopeAgentBuilder::new(&server_url, "tm-rust", 100, "pyroscope-rs", "2.1",
        pprof_backend(PprofConfig { sample_rate: 100 }, BackendConfig::default()))
        .upload_interval(Duration::from_secs(10))
        .build()
        .and_then(|a| a.start());
    let mem = PyroscopeAgentBuilder::new(&server_url, "tm-rust", 100, "pyroscope-rs", "2.1", jemalloc_backend())
        .upload_interval(Duration::from_secs(10))
        .build()
        .and_then(|a| a.start());
    let _agents = (cpu.inspect_err(|e| log::error!("pyroscope cpu agent: {e}")).ok(),
                   mem.inspect_err(|e| log::error!("pyroscope jemalloc agent: {e}")).ok());

    let server = Arc::new(Server::http("0.0.0.0:8080").unwrap());
    log::info!("tm-rust on :8080");
    let workers: Vec<_> = (0..16)
        .map(|_| {
            let s = server.clone();
            std::thread::spawn(move || loop {
                match s.recv() {
                    // a panicking handler must not take the worker thread down with it
                    Ok(req) => drop(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handle(req)))),
                    Err(e) => log::error!("recv: {e}"),
                }
            })
        })
        .collect();
    for w in workers {
        let _ = w.join();
    }
}
