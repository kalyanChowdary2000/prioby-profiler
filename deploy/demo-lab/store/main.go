// demo-store: a small shop to show Prioby live. Its checkout does four steps, one named function each:
//
//	queryInventory  a database query (Postgres, about 20 ms)
//	chargePayment   a call to the payments service (about 60 ms)
//	saveOrder       an append to the order log, then fsync
//	computeTotals   a few milliseconds of CPU
//
// A steady trickle of checkouts runs all the time. The page on / has buttons that add load for 30 seconds, each
// through its own function, so Prioby shows which button did what: runTrafficSpike, runSlowDatabase,
// runPaymentBurst, runDiskStorm, runCPUBurn, runLockContention, runCatalogReads. /api/status gives the page its
// own live numbers.
package main

import (
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
)

//go:embed index.html
var page []byte

var (
	db        *sql.DB
	payments  = envOr("PAYMENTS_ADDR", "payments:8080")
	dbSleepMs atomic.Int64 // how long queryInventory's query takes; the slow-database button raises it
	cpuIters  atomic.Int64

	mu     sync.Mutex
	steps  = map[string]*stat{}
	bursts = map[string]time.Time{} // button → when its load ends
)

type stat struct {
	Calls   int64   `json:"calls"`
	TotalMs float64 `json:"totalMs"`
}

// track counts one step for the page's own numbers: defer track("name", time.Now()) at the top of the step,
// so the step stays the direct callee of checkout in every stack Prioby records
func track(name string, start time.Time) {
	ms := float64(time.Since(start).Microseconds()) / 1000
	mu.Lock()
	s := steps[name]
	if s == nil {
		s = &stat{}
		steps[name] = s
	}
	s.Calls++
	s.TotalMs += ms
	mu.Unlock()
}

func queryInventory() error {
	defer track("queryInventory", time.Now())
	var n int
	return db.QueryRowContext(context.Background(), `SELECT count(*) FROM generate_series(1, 2000), (SELECT pg_sleep($1)) s`, float64(dbSleepMs.Load())/1000).Scan(&n)
}

// chargePayment sends its HTTP request itself, on its own goroutine. Go's net/http client would send it from its
// writer goroutine (persistConn.writeLoop), and Prioby would show the wait there, not under chargePayment.
func chargePayment() error {
	defer track("chargePayment", time.Now())
	c, err := net.DialTimeout("tcp", payments, 5*time.Second)
	if err != nil {
		return err
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := io.WriteString(c, "GET /quote?items=3 HTTP/1.1\r\nHost: payments\r\nConnection: close\r\n\r\n"); err != nil {
		return err
	}
	_, err = io.Copy(io.Discard, c) // the service closes the connection after its answer
	return err
}

var orderLog = make([]byte, 4096)

func saveOrder() error {
	defer track("saveOrder", time.Now())
	f, err := os.OpenFile("/tmp/orders.log", os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(orderLog); err != nil {
		return err
	}
	return f.Sync()
}

func computeTotals() error {
	defer track("computeTotals", time.Now())
	s := 0.0
	for i := int64(0); i < cpuIters.Load(); i++ {
		s += math.Mod(math.Sqrt(float64(i)*7.3), 3)
	}
	if s < 0 {
		return fmt.Errorf("impossible")
	}
	return nil
}

// stockMu: the stock lock. The locks button's shoppers take it in reserveStock and hold it for 2 ms each.
var stockMu sync.Mutex

func reserveStock() error {
	lockStock()
	time.Sleep(2 * time.Millisecond) // the work done under the lock
	stockMu.Unlock()
	return nil
}

// lockStock: the wait for the stock lock alone
func lockStock() {
	defer track("lockStock", time.Now())
	stockMu.Lock()
}

const catalogFile, catalogSize, pageSize = "/tmp/catalog.bin", 64 << 20, 1 << 20

// makeCatalog writes the catalog file the reads button reads, once
func makeCatalog() error {
	if st, err := os.Stat(catalogFile); err == nil && st.Size() == catalogSize {
		return nil
	}
	f, err := os.Create(catalogFile)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(make([]byte, catalogSize)); err != nil {
		return err
	}
	return f.Sync()
}

// readCatalog reads one 1 MiB page of the catalog from disk: O_DIRECT skips the page cache, so every read waits
// for the disk. O_DIRECT needs an aligned buffer: mmap gives a page-aligned one.
func readCatalog() error {
	f, err := os.OpenFile(catalogFile, os.O_RDONLY|syscall.O_DIRECT, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	buf, err := syscall.Mmap(-1, 0, pageSize, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_ANON|syscall.MAP_PRIVATE)
	if err != nil {
		return err
	}
	defer syscall.Munmap(buf)
	return readPage(f, buf)
}

// readPage: the read alone
func readPage(f *os.File, buf []byte) error {
	defer track("readPage", time.Now())
	_, err := f.ReadAt(buf, int64(time.Now().UnixNano()%(catalogSize/pageSize))*pageSize)
	return err
}

func checkout() error {
	defer track("checkout", time.Now())
	if err := queryInventory(); err != nil {
		return err
	}
	if err := chargePayment(); err != nil {
		return err
	}
	if err := saveOrder(); err != nil {
		return err
	}
	return computeTotals()
}

// loop runs f in n goroutines until the button's time is up
func loop(button string, n int, f func() error) {
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for active(button) {
				if err := f(); err != nil {
					log.Printf("%s: %v", button, err)
					time.Sleep(time.Second)
				}
			}
		}()
	}
	wg.Wait()
}

func active(button string) bool {
	mu.Lock()
	defer mu.Unlock()
	return time.Now().Before(bursts[button])
}

// The buttons. Each is its own function, so Prioby shows it as the caller of the steps it loaded.
func runTrafficSpike() { loop("spike", 24, func() error { return checkout() }) }
func runSlowDatabase() {
	dbSleepMs.Store(250)
	defer dbSleepMs.Store(20)
	loop("slowdb", 4, func() error { return checkout() })
}
func runPaymentBurst() {
	loop("payments", 32, func() error { return chargePayment() })
}
func runDiskStorm() { loop("disk", 8, func() error { return saveOrder() }) }
func runCPUBurn()   { loop("cpu", 4, func() error { return computeTotals() }) }
func runLockContention() {
	loop("locks", 16, func() error { return reserveStock() })
}
func runCatalogReads() {
	if err := makeCatalog(); err != nil {
		log.Printf("reads: %v", err)
		return
	}
	loop("reads", 4, func() error { return readCatalog() })
}

var runners = map[string]func(){"spike": runTrafficSpike, "slowdb": runSlowDatabase, "payments": runPaymentBurst, "disk": runDiskStorm, "cpu": runCPUBurn, "locks": runLockContention, "reads": runCatalogReads}

// the steady trickle: about 3 checkouts a second, all the time
func runBaseline() {
	for {
		if err := checkout(); err != nil {
			log.Printf("checkout: %v", err)
			time.Sleep(time.Second)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func main() {
	dbSleepMs.Store(20)
	cpuIters.Store(400_000)
	var err error
	if db, err = sql.Open("pgx", envOr("DATABASE_URL", "postgres://postgres:store@db:5432/postgres")); err != nil {
		log.Fatal(err)
	}
	db.SetMaxOpenConns(48)
	db.SetMaxIdleConns(48)
	go runBaseline()

	http.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-type", "text/html; charset=utf-8")
		w.Write(page)
	})
	http.HandleFunc("POST /api/load/{button}", func(w http.ResponseWriter, r *http.Request) {
		b := r.PathValue("button")
		run, ok := runners[b]
		if !ok {
			http.Error(w, "unknown button", 404)
			return
		}
		mu.Lock()
		running := time.Now().Before(bursts[b])
		bursts[b] = time.Now().Add(30 * time.Second) // pressing again while it runs extends it
		mu.Unlock()
		if !running {
			go run()
		}
		w.WriteHeader(204)
	})
	http.HandleFunc("GET /api/status", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		ends := map[string]int64{}
		for b, t := range bursts {
			if left := time.Until(t); left > 0 {
				ends[b] = int64(left.Seconds()) + 1
			}
		}
		w.Header().Set("content-type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"steps": steps, "running": ends, "prioby": os.Getenv("PRIOBY_URL")})
	})
	log.Println("demo-store on :8080")
	log.Fatal(http.ListenAndServe(":8080", nil))
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}
