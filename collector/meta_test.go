package main

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"
)

func timeDur(ns int64) time.Duration { return time.Duration(ns) }

func TestDockerSource(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "docker.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/containers/json" {
			http.NotFound(w, r)
			return
		}
		w.Write([]byte(`[{"Id":"abc","Names":["/shop"],"Labels":{"org.opencontainers.image.version":"1.4.2"}},{"Id":"def","Names":["/db"],"Labels":{}}]`))
	}))
	srv.Listener = ln
	srv.Start()
	defer srv.Close()

	mc := newMetaCache(newDockerSource(sock))
	ss := []series{{labels: map[string]string{"container_id": "abc"}}, {labels: map[string]string{"container_id": "def"}}, {labels: map[string]string{}}}
	addLabels(context.Background(), ss, "node-1", mc)
	if l := ss[0].labels; l["container"] != "shop" || l["version"] != "1.4.2" || l["node"] != "node-1" {
		t.Errorf("abc: %v", l)
	}
	if l := ss[1].labels; l["container"] != "db" || l["version"] != "" {
		t.Errorf("def: %v", l)
	}
	if l := ss[2].labels; len(l) != 2 || l["node"] != "node-1" || l["prioby_version"] != version {
		t.Errorf("no container: %v", l)
	}
}

type countSource struct {
	n int
	m map[string]map[string]string
}

func (c *countSource) list(context.Context) (map[string]map[string]string, error) {
	c.n++
	return c.m, nil
}

func TestMetaCacheRateLimit(t *testing.T) {
	src := &countSource{m: map[string]map[string]string{"a": {"container": "x"}}}
	mc := newMetaCache(src)
	now := time.Unix(1000, 0)
	mc.now = func() time.Time { return now }
	ctx := context.Background()
	mc.labels(ctx, "a")
	mc.labels(ctx, "a")       // cached
	mc.labels(ctx, "unknown") // within 15 s: not asked again
	if src.n != 1 {
		t.Fatalf("asked %d times", src.n)
	}
	now = now.Add(16 * time.Second)
	mc.labels(ctx, "unknown")
	if src.n != 2 {
		t.Fatalf("asked %d times after 16 s", src.n)
	}
	if mc.labels(ctx, "") != nil || (*metaCache)(nil).labels(ctx, "a") != nil {
		t.Fatal("empty id or no cache must give nil")
	}
}

func TestKubeSource(t *testing.T) {
	var gotAuth, gotQuery string
	nodeGets := 0
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/nodes/n1" {
			nodeGets++
			w.Write([]byte(`{"metadata":{"labels":{"topology.kubernetes.io/region":"eu-west-1","topology.kubernetes.io/zone":"eu-west-1a"}}}`))
			return
		}
		gotAuth, gotQuery = r.Header.Get("Authorization"), r.URL.Query().Get("fieldSelector")
		w.Write([]byte(`{"items":[{"metadata":{"name":"shop-7d9","namespace":"prod","labels":{"app.kubernetes.io/version":"2.0","app":"shop","pod-template-hash":"7d9","container":"x"}},
		  "spec":{"containers":[{"name":"app","image":"ghcr.io/acme/shop:2.0"}]},
		  "status":{"containerStatuses":[{"name":"app","containerID":"containerd://c1"},{"name":"waiting","containerID":""}],
		  "initContainerStatuses":[{"name":"init","containerID":"cri-o://c2"}]}}]}`))
	}))
	defer srv.Close()
	tok := filepath.Join(t.TempDir(), "token")
	if err := writeFile(tok, "secret\n"); err != nil {
		t.Fatal(err)
	}
	k := &kubeSource{c: srv.Client(), api: srv.URL, node: "n1", tokenFile: tok}
	m, err := k.list(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if gotAuth != "Bearer secret" || gotQuery != "spec.nodeName=n1" {
		t.Errorf("auth %q query %q", gotAuth, gotQuery)
	}
	if l := m["c1"]; l["namespace"] != "prod" || l["pod"] != "shop-7d9" || l["container"] != "app" || l["version"] != "2.0" {
		t.Errorf("c1: %v", l)
	}
	if m["c2"]["container"] != "init" || len(m) != 2 {
		t.Errorf("all: %v", m)
	}
	// like the agent's relabel config: pod labels (sanitized, labeldrop applied), image, region, zone
	if l := m["c1"]; l["app"] != "shop" || l["app_kubernetes_io_version"] != "2.0" || l["pod_template_hash"] != "" ||
		l["container_image"] != "ghcr.io/acme/shop:2.0" || l["region"] != "eu-west-1" || l["zone"] != "eu-west-1a" {
		t.Errorf("c1 labels: %v", l)
	}
	if _, err := k.list(context.Background()); err != nil || nodeGets != 1 {
		t.Errorf("node read %d times (want once): %v", nodeGets, err)
	}
}

func TestAddLabelsKeepsOwn(t *testing.T) {
	mc := newMetaCache(fakeSource{"abc": {"container": "shop", "status": "pod-label", "zone": "z1"}})
	ss := []series{{labels: map[string]string{"container_id": "abc", "status": "2xx"}}}
	addLabels(context.Background(), ss, "n1", mc)
	if l := ss[0].labels; l["status"] != "2xx" || l["container"] != "shop" || l["zone"] != "z1" || l["node"] != "n1" || l["prioby_version"] != version {
		t.Errorf("labels %v", l)
	}
}

type fakeSource map[string]map[string]string

func (f fakeSource) list(context.Context) (map[string]map[string]string, error) { return f, nil }

// An ID no list has is asked for again after 15 s, then twice as long each time (up to 10 min); new IDs are not held back.
func TestMetaCacheBackoff(t *testing.T) {
	src := &countSource{m: map[string]map[string]string{"a": {"container": "x"}}}
	mc := newMetaCache(src)
	now := time.Unix(1000, 0)
	mc.now = func() time.Time { return now }
	ctx := context.Background()
	for i := 0; i < 360; i++ { // an hour of 10 s flushes asking for an ID that never comes (it listed 180 times before)
		mc.labels(ctx, "dind")
		now = now.Add(10 * time.Second)
	}
	asks := src.n
	if asks > 12 { // after 15 s, 30 s, 1, 2, 4, 8 min, then every 10 min: 11 in the hour
		t.Fatalf("listed %d times in an hour for one unknown ID", asks)
	}
	src.m = map[string]map[string]string{"a": {"container": "x"}, "new": {"container": "y"}} // a pod started: found within 15 s
	now = now.Add(15 * time.Second)
	if l := mc.labels(ctx, "new"); l["container"] != "y" || src.n != asks+1 {
		t.Fatalf("new ID: %v after %d lists", l, src.n)
	}
	mc.labels(ctx, "other") // read right after that list and not in it: waits for the next one
	if _, ok := mc.miss["other"]; !ok {
		t.Fatal("an ID missing from a fresh list is not held back")
	}
}
