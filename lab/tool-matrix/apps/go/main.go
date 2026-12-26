// tm-go: five planted problems (CPU, memory, disk, DB wait, network wait), one named function each.
package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"net/http"
	_ "net/http/pprof" // registers /debug/pprof/* on DefaultServeMux
	"os"
	"runtime"
	"strconv"
	"sync"
	"time"

	"github.com/grafana/pyroscope-go"
	_ "github.com/jackc/pgx/v5/stdlib"
)

var (
	db         *sql.DB
	httpClient = &http.Client{Timeout: 10 * time.Second}
	cpuIters   = 1_000_000

	cacheMu sync.Mutex
	cache   [][]string // last 60 catalog lists, kept so memory stays held

	statsMu sync.Mutex
	stats   = map[string]*stat{}
)

type stat struct {
	Calls   int64   `json:"calls"`
	TotalMs float64 `json:"totalMs"`
}

func track(name string, start time.Time) {
	ms := float64(time.Since(start).Microseconds()) / 1000
	statsMu.Lock()
	s := stats[name]
	if s == nil {
		s = &stat{}
		stats[name] = s
	}
	s.Calls++
	s.TotalMs += ms
	statsMu.Unlock()
}

func scoreOrders() float64 {
	s := 0.0
	for i := 0; i < cpuIters; i++ {
		s += math.Mod(math.Sqrt(float64(i)*7.3), 3)
	}
	return s
}

func renderCatalogRows() int {
	rows := make([]string, 0, 10000)
	for i := 0; i < 10000; i++ {
		rows = append(rows, fmt.Sprintf("%d,Product %d,variant-%d,%d,A sturdy everyday item.", i, i, i%7, 100+(i*37)%9900))
	}
	cacheMu.Lock()
	cache = append(cache, rows)
	if len(cache) > 60 {
		cache = cache[len(cache)-60:]
	}
	cacheMu.Unlock()
	return len(rows)
}

func saveReceiptSync() error {
	f, err := os.OpenFile("/tmp/receipts.log", os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := fmt.Fprintf(f, "receipt %d\n", time.Now().UnixNano()); err != nil {
		return err
	}
	return f.Sync()
}

func listProducts() (int, error) {
	rows, err := db.Query(`SELECT p.id, p.name, p.price_cents, p.stock, p.description FROM products p, (SELECT pg_sleep(0.03)) s ORDER BY p.id LIMIT 200`)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	n := 0
	for rows.Next() {
		var id, price, stock int
		var name, desc string
		if err := rows.Scan(&id, &name, &price, &stock, &desc); err != nil {
			return n, err
		}
		n++
	}
	return n, rows.Err()
}

func getShippingQuote() (map[string]any, error) {
	resp, err := httpClient.Get("http://tm-shipping:8080/quote?items=3")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var out map[string]any
	return out, json.NewDecoder(resp.Body).Decode(&out)
}

func writeJSON(w http.ResponseWriter, v any, err error) {
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	w.Header().Set("content-type", "application/json")
	json.NewEncoder(w).Encode(v)
}

// calibrate sets cpuIters so scoreOrders takes about 10 ms on this machine. The fastest of ten tries counts: a busy host,
// as while the other containers start, holds some of them up.
func calibrate() {
	cpuIters = 200_000
	best := time.Hour
	for range 10 {
		t := time.Now()
		scoreOrders()
		best = min(best, time.Since(t))
	}
	cpuIters = int(float64(cpuIters) * 10 / (float64(best.Microseconds()) / 1000))
	if v, err := strconv.Atoi(os.Getenv("CPU_ITERS")); err == nil {
		cpuIters = v
	}
}

func main() {
	runtime.SetMutexProfileFraction(5)
	runtime.SetBlockProfileRate(5)
	calibrate()
	log.Printf("cpuIters=%d", cpuIters)

	// PYROSCOPE=off runs the app without Pyroscope, to test Parca and Coroot without it in the way.
	if os.Getenv("PYROSCOPE") == "off" {
		log.Print("pyroscope off")
	} else if _, err := pyroscope.Start(pyroscope.Config{
		ApplicationName: "tm-go",
		ServerAddress:   envOr("PYROSCOPE_SERVER_ADDRESS", "http://tm-pyroscope:4040"),
		UploadRate:      10 * time.Second,
		ProfileTypes: []pyroscope.ProfileType{
			pyroscope.ProfileCPU,
			pyroscope.ProfileAllocObjects, pyroscope.ProfileAllocSpace,
			pyroscope.ProfileInuseObjects, pyroscope.ProfileInuseSpace,
			pyroscope.ProfileGoroutines,
			pyroscope.ProfileMutexCount, pyroscope.ProfileMutexDuration,
			pyroscope.ProfileBlockCount, pyroscope.ProfileBlockDuration,
		},
	}); err != nil {
		log.Printf("pyroscope start failed: %v", err)
	}

	var err error
	db, err = sql.Open("pgx", envOr("DATABASE_URL", "postgres://postgres:shop@tm-db:5432/shop"))
	if err != nil {
		log.Fatal(err)
	}
	db.SetMaxOpenConns(32)
	db.SetMaxIdleConns(32)

	mux := http.DefaultServeMux // already has /debug/pprof/*
	mux.HandleFunc("GET /cpu", func(w http.ResponseWriter, r *http.Request) {
		t := time.Now()
		s := scoreOrders()
		track("scoreOrders", t)
		writeJSON(w, map[string]float64{"score": s}, nil)
	})
	mux.HandleFunc("POST /memory", func(w http.ResponseWriter, r *http.Request) {
		t := time.Now()
		n := renderCatalogRows()
		track("renderCatalogRows", t)
		writeJSON(w, map[string]int{"count": n}, nil)
	})
	mux.HandleFunc("POST /disk", func(w http.ResponseWriter, r *http.Request) {
		t := time.Now()
		err := saveReceiptSync()
		track("saveReceiptSync", t)
		writeJSON(w, map[string]bool{"ok": true}, err)
	})
	mux.HandleFunc("GET /db", func(w http.ResponseWriter, r *http.Request) {
		t := time.Now()
		n, err := listProducts()
		track("listProducts", t)
		writeJSON(w, map[string]int{"rows": n}, err)
	})
	mux.HandleFunc("GET /net", func(w http.ResponseWriter, r *http.Request) {
		t := time.Now()
		q, err := getShippingQuote()
		track("getShippingQuote", t)
		writeJSON(w, q, err)
	})
	mux.HandleFunc("GET /stats", func(w http.ResponseWriter, r *http.Request) {
		statsMu.Lock()
		defer statsMu.Unlock()
		writeJSON(w, stats, nil)
	})
	mux.HandleFunc("POST /stats/reset", func(w http.ResponseWriter, r *http.Request) {
		statsMu.Lock()
		stats = map[string]*stat{}
		statsMu.Unlock()
		w.Write([]byte("ok"))
	})
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("ok")) })

	log.Println("tm-go on :8080")
	log.Fatal(http.ListenAndServe(":8080", mux))
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}
