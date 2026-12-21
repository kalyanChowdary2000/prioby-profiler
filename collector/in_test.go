package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"testing"
	"time"
)

func TestRouteOf(t *testing.T) {
	for line, want := range map[string]string{
		"GET /slow/123 HTTP/1.1\r\nHost: x":                                       "GET /slow/:id",
		"POST /api/users/42/orders?x=1&y=2 HTTP/1.1":                              "POST /api/users/:id/orders",
		"GET /o/123e4567-e89b-12d3-a456-426614174000/items HTTP/1.1":              "GET /o/:id/items",
		"GET /blob/0123456789abcdef0123 HTTP/1.1":                                 "GET /blob/:id",
		"GET /v2/cafe HTTP/1.1":                                                   "GET /v2/cafe",     // short hex: a word
		"GET /product/66VCHSJNUP HTTP/1.1":                                        "GET /product/:id", // Online Boutique's product ids
		"GET /u/x7k2m9q1/avatar HTTP/1.1":                                         "GET /u/:id/avatar",
		"GET /oauth2callback HTTP/1.1":                                            "GET /oauth2callback",
		"GET /checkout HTTP/1.1":                                                  "GET /checkout",
		"GET / HTTP/1.1":                                                          "GET /",
		"GET /a/b/ HTTP/1.1":                                                      "GET /a/b/",
		"GET /search#frag HTTP/1.1":                                               "GET /search",
		"OPTIONS * HTTP/1.1":                                                      "OPTIONS *",
		"GET http://example.com/x/7 HTTP/1.1":                                     "GET /x/:id",
		"GET /very/long/path/that/was/cut/off/by/the/probe/at/one-hundred-and-tw": "GET /very/long/path/that/was/cut/off/by/the/probe/at/…",
		"GET /cut?q=1":                                                            "GET /cut", // the query was cut: the path is whole
		"GET /\x01bad HTTP/1.1":                                                   "other",
		"GET relative HTTP/1.1":                                                   "other",
		"SET k v":                                                                 "other",
		"GET":                                                                     "other",
		"GET /users/alice@example.com/orders HTTP/1.1":                            "GET /users/:id/orders",
		"GET /verify/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl HTTP/1.1": "GET /verify/:id",
		"GET /reset/Xk9_q2Lm-Pw7Zr4Tb8Yv1Nc3 HTTP/1.1":                           "GET /reset/:id",
		"GET /magic/a1b2c3d4-e5f6a7b8-c9d0e1f2 HTTP/1.1":                         "GET /magic/:id",
		"GET /api/notification-preferences HTTP/1.1":                             "GET /api/notification-preferences",
		"GET /static/jquery.min.js HTTP/1.1":                                     "GET /static/jquery.min.js",
		"GET /docs/getting_started_with_the_api HTTP/1.1":                        "GET /docs/getting_started_with_the_api",
	} {
		if got := routeOf(line); got != want {
			t.Errorf("routeOf(%q) = %q, want %q", line, got, want)
		}
	}
}

func TestRoutesCap(t *testing.T) {
	r := newRoutes()
	for i := 0; i < maxRoutes; i++ {
		if got := r.of(1, fmt.Sprintf("GET /r%c%d HTTP/1.1", 'a'+i%26, i/26)); got == "other" {
			t.Fatalf("route %d capped too early", i)
		}
	}
	if got := r.of(1, "GET /new HTTP/1.1"); got != "other" {
		t.Fatalf("over the cap: %q", got)
	}
	if got := r.of(1, "GET /ra0 HTTP/1.1"); got != "GET /ra0" {
		t.Fatalf("a route seen before the cap: %q", got)
	}
	if got := r.of(2, "GET /new HTTP/1.1"); got != "GET /new" {
		t.Fatalf("the cap is per process: %q", got)
	}
}

func TestInProfile(t *testing.T) {
	r := &traceReporter{in: newAgg("prioby_in", "request_time", "nanoseconds"), routes: newRoutes()}
	r.in.count = "requests"
	fs := []frame{{Fn: "main.slow"}}
	for _, d := range []uint64{200e6, 210e6} {
		r.request(half{key: seriesKey{Comm: "srv", PID: 9}, frames: fs, netEvent: netEvent{dur: d, dport: 8080, status: 200, line: "GET /slow/1 HTTP/1.1"}})
	}
	r.request(half{key: seriesKey{Comm: "srv", PID: 9}, frames: fs, netEvent: netEvent{dur: 1e6, dport: 8080, status: 503, line: "GET /err HTTP/1.1"}})
	out := r.in.flush(time.Unix(0, 0), time.Second)
	got := map[string]string{}
	for _, s := range out {
		p := s.prof
		if err := p.CheckValid(); err != nil {
			t.Fatal(err)
		}
		if p.SampleType[1].Type != "requests" || p.PeriodType.Type != "requests" {
			t.Fatalf("types: %v %v", p.SampleType, p.PeriodType)
		}
		got[s.labels["route"]] = fmt.Sprint(s.labels["__name__"], " ", s.labels["status"], " ", s.labels["port"], " ", s.labels["le"], " ", p.Sample[0].Value)
	}
	want := map[string]string{"GET /slow/:id": "prioby_in 2xx 8080 268435456 [410000000 2]", "GET /err": "prioby_in 5xx 8080 1048576 [1000000 1]"}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestDecodeReq(t *testing.T) {
	b := make([]byte, 160)
	le := binary.LittleEndian
	le.PutUint64(b, 100)
	le.PutUint64(b[8:], 250)
	le.PutUint64(b[16:], 7<<48|3)
	le.PutUint32(b[24:], 42)
	le.PutUint16(b[28:], 8080)
	le.PutUint16(b[30:], 200)
	copy(b[32:], "GET /x HTTP/1.1")
	var got, want inHttpReq
	if !decodeReq(b, &got) || binary.Read(bytes.NewReader(b), binary.LittleEndian, &want) != nil || got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	if decodeReq(b[:100], &got) {
		t.Fatal("short record accepted")
	}
}
