package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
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
		w.Write([]byte(`[{"Id":"abc","Names":["/shop"],"Labels":{"org.opencontainers.image.version":"1.4.2"}},{"Id":"def","Names":["/app/link","/db"],"Labels":{}},{"Id":"new","Names":["/aa5442e1d6fd_web"],"Labels":{"com.docker.compose.project":"shop"}},{"Id":"own","Names":["/202612251054_worker"],"Labels":{}}]`))
	}))
	srv.Listener = ln
	srv.Start()
	defer srv.Close()

	mc := newMetaCache(newDockerSource(sock))
	ss := []series{{labels: map[string]string{"container_id": "abc"}}, {labels: map[string]string{"container_id": "def"}}, {labels: map[string]string{}}, {labels: map[string]string{"container_id": "new"}}, {labels: map[string]string{"container_id": "own"}}}
	addLabels(context.Background(), ss, "node-1", mc, true)
	if l := ss[3].labels; l["container"] != "web" {
		t.Errorf("a container that Compose is about to rename: %v", l)
	}
	if l := ss[4].labels; l["container"] != "202612251054_worker" {
		t.Errorf("a container whose own name starts like that: %v", l)
	}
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
	n atomic.Int64
	m map[string]map[string]string
}

func (c *countSource) list(context.Context) (map[string]map[string]string, error) {
	c.n.Add(1)
	return c.m, nil
}

func TestMetaCacheRateLimit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		src := &countSource{m: map[string]map[string]string{"a": {"container": "x"}}}
		mc := newMetaCache(src)
		ctx := context.Background()
		mc.labels(ctx, "a")
		mc.labels(ctx, "a") // cached
		src.m["b"] = map[string]string{"container": "y"}
		mc.labels(ctx, "b") // within 15 s: not yet asked again
		if src.n.Load() != 1 {
			t.Fatalf("asked %d times", src.n.Load())
		}
		time.Sleep(16 * time.Second)
		if l := mc.labels(ctx, "b"); src.n.Load() != 2 || l["container"] != "y" {
			t.Fatalf("asked %d times after 16 s: %v", src.n.Load(), l)
		}
		if mc.labels(ctx, "") != nil || (*metaCache)(nil).labels(ctx, "") != nil {
			t.Fatal("no container, no labels")
		}
		// a systemd unit is its own name, and nobody is asked for it; without anybody to ask, a container has its short ID
		if l := mc.labels(ctx, "shop.service"); l["container"] != "shop.service" || src.n.Load() != 2 {
			t.Fatalf("a service: %v, asked %d times", l, src.n.Load())
		}
		if l := (*metaCache)(nil).labels(ctx, strings.Repeat("0123456789abcdef", 4)); l["container"] != "0123456789ab" {
			t.Fatalf("no source: %v", l)
		}
	})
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
		w.Write([]byte(`{"items":[{"metadata":{"name":"shop-7d9","namespace":"prod","labels":{"app.kubernetes.io/version":"2.0","app":"shop","pod-template-hash":"7d9","container":"x","workload":"x"},
		    "ownerReferences":[{"kind":"ReplicaSet","name":"shop-7d9","controller":true}]},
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
	if l := m["c1"]; l["namespace"] != "prod" || l["workload"] != "shop" || l["pod"] != "shop-7d9" || l["container"] != "app" || l["version"] != "2.0" {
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

func TestWorkload(t *testing.T) {
	for _, c := range []struct {
		kind, name, hash, want string
		controller             bool
	}{
		{"ReplicaSet", "shop-api-57c474464f", "57c474464f", "shop-api", true},
		{"ReplicaSet", "orders-canary-57c474464f", "57c474464f", "orders", true}, // a second build of the same app
		{"ReplicaSet", "orders-primary-6f8", "6f8", "orders", true},
		{"ReplicaSet", "evergreen-6f8", "6f8", "evergreen", true},
		{"ReplicaSet", "by-hand", "", "by-hand", true},
		{"StatefulSet", "db", "", "db", true},
		{"StatefulSet", "db-primary", "", "db-primary", true}, // not a build: a role
		{"DaemonSet", "prioby", "", "prioby", true},
		{"Job", "backup-29412345", "", "backup", true}, // a CronJob's
		{"Job", "emails-7x2kq", "", "emails", true},    // made with generateName
		{"Job", "migrate-v2", "", "migrate-v2", true},
		{"Job", "backup-pgsql", "", "backup-pgsql", true}, // five of the same characters, but a word
		{"Job", "backup-mssql-29412345", "", "backup-mssql", true},
		{"Job", "db-setup", "", "db-setup", true},
		{"Workflow", "build-x7k2p", "", "", true}, // a name for each run
		{"Node", "node-1", "", "", true},          // a static pod: kube-apiserver
		{"ReplicaSet", "shop-7d9", "7d9", "", false},
	} {
		if got := workload([]kubeOwner{{c.kind, c.name, c.controller}}, map[string]string{"pod-template-hash": c.hash}); got != c.want {
			t.Errorf("%s %s: %q, want %q", c.kind, c.name, got, c.want)
		}
	}
	if got := workload([]kubeOwner{{"ReplicaSet", "shop-6f8", true}}, map[string]string{"rollouts-pod-template-hash": "6f8"}); got != "shop" {
		t.Errorf("Argo Rollouts: %q", got)
	}
	if got := workload(nil, nil); got != "" {
		t.Errorf("a pod of its own: %q", got)
	}
}

func TestAddLabelsKeepsOwn(t *testing.T) {
	mc := newMetaCache(fakeSource{"abc": {"container": "shop", "status": "pod-label", "zone": "z1"}})
	ss := []series{{labels: map[string]string{"container_id": "abc", "status": "2xx"}}}
	addLabels(context.Background(), ss, "n1", mc, true)
	if l := ss[0].labels; l["status"] != "2xx" || l["container"] != "shop" || l["zone"] != "z1" || l["node"] != "n1" || l["prioby_version"] != version {
		t.Errorf("labels %v", l)
	}
}

type fakeSource map[string]map[string]string

func (f fakeSource) list(context.Context) (map[string]map[string]string, error) { return f, nil }

// An ID no list has is asked for again after 15 s, then twice as long each time (up to 10 min); new IDs are not held back.
func TestMetaCacheBackoff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		src := &countSource{m: map[string]map[string]string{"a": {"container": "x"}}}
		mc := newMetaCache(src)
		ctx := context.Background()
		for range 360 { // an hour of 10 s flushes asking for an ID that never comes (it listed 180 times before)
			mc.labels(ctx, "dind")
			time.Sleep(10 * time.Second)
		}
		asks := src.n.Load()
		if asks > 12 { // after 15 s, 30 s, 1, 2, 4, 8 min, then every 10 min: 11 in the hour
			t.Fatalf("listed %d times in an hour for one unknown ID", asks)
		}
		src.m = map[string]map[string]string{"a": {"container": "x"}, "new": {"container": "y"}} // a pod started
		time.Sleep(15 * time.Second)
		if l := mc.labels(ctx, "new"); l["container"] != "y" || src.n.Load() != asks+1 {
			t.Fatalf("new ID: %v after %d lists", l, src.n.Load())
		}
	})
}

// listFunc is a source that answers as the test says.
type listFunc func() (map[string]map[string]string, error)

func (f listFunc) list(context.Context) (map[string]map[string]string, error) { return f() }

// A source that hangs (the API server drops packets) holds a flush up once, for a moment, however many containers are new;
// its answer is there for a later flush.
func TestMetaCacheHangingSource(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		mc := newMetaCache(listFunc(func() (map[string]map[string]string, error) {
			time.Sleep(20 * time.Second)
			return map[string]map[string]string{"c7": {"pod": "shop-7"}}, nil
		}))
		flush := func() (pods int, took time.Duration) {
			var ss []series
			for i := range 30 {
				ss = append(ss, series{labels: map[string]string{"container_id": fmt.Sprint("c", i)}})
			}
			t0 := time.Now()
			addLabels(context.Background(), ss, "n1", mc, false)
			for _, s := range ss {
				pods += len(s.labels["pod"]) / len("shop-7")
			}
			return pods, time.Since(t0)
		}
		if n, took := flush(); n != 0 || took != metaWait {
			t.Errorf("30 new containers held the flush up for %v (%d pods)", took, n)
		}
		time.Sleep(10 * time.Second)
		if n, took := flush(); n != 0 || took != 0 {
			t.Errorf("the next flush waited %v for the same list (%d pods)", took, n)
		}
		time.Sleep(10 * time.Second)
		if n, _ := flush(); n != 1 {
			t.Error("the late answer was not used")
		}
		time.Sleep(time.Hour) // the end of every list
	})
}

// The collector is stopped while a flush waits for a new container's name: the last flush waits for it too.
func TestNameAtTheStop(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		mc := newMetaCache(listFunc(func() (map[string]map[string]string, error) {
			time.Sleep(time.Second)
			return map[string]map[string]string{"c1": {"container": "shop"}}, nil
		}))
		ctx, stop := context.WithTimeout(t.Context(), time.Second/2)
		defer stop()
		_, held := addLabels(ctx, []series{{labels: map[string]string{"container_id": "c1"}}}, "n1", mc, false)
		named, _ := addLabels(t.Context(), held, "n1", mc, true)
		if len(named) != 1 || named[0].labels["container"] != "shop" {
			t.Errorf("held %v, then named %v", held, named)
		}
		time.Sleep(time.Hour) // the end of every list
	})
}

// Containers that nobody can name (the socket refuses, or they are not Docker's) do not hold the flushes up, and have their short ID.
func TestMetaCacheNobodyKnows(t *testing.T) {
	for _, down := range []error{nil, errors.New("docker: permission denied")} {
		for _, every := range []time.Duration{time.Second, 5 * time.Second} { // Docker, Kubernetes
			synctest.Test(t, func(t *testing.T) {
				mc := newMetaCache(listFunc(func() (map[string]map[string]string, error) {
					time.Sleep(5 * time.Millisecond)
					return map[string]map[string]string{"another": {"container": "shop"}}, down
				}))
				mc.every = every
				for i := range 6 {
					var ss []series
					for j := range 100 { // 20 containers with 5 series each
						ss = append(ss, series{labels: map[string]string{"container_id": fmt.Sprintf("%064d", j/5+1e11)}})
					}
					t0 := time.Now()
					addLabels(context.Background(), ss, "n1", mc, false)
					if took := time.Since(t0); took > metaWait || i > 0 && took > 100*time.Millisecond {
						t.Errorf("error %v, a list every %v: flush %d was held up for %v", down, every, i+1, took)
					}
					if c := ss[99].labels["container"]; i > 2 && c != fmt.Sprintf("%064d", int(1e11)+19)[:12] {
						t.Errorf("error %v, a list every %v: flush %d has container %q", down, every, i+1, c)
					}
					time.Sleep(10*time.Second - time.Since(t0))
				}
				time.Sleep(time.Hour) // the end of every list
			})
		}
	}
}

// An error that has passed: the warning goes when somebody looks, and the next new container has its name from its first window on.
func TestMetaCacheErrorPasses(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		running := map[string]map[string]string{"shop": {"container": "shop"}}
		var down error
		mc := newMetaCache(listFunc(func() (map[string]map[string]string, error) {
			time.Sleep(5 * time.Millisecond)
			return running, down
		}))
		mc.every = time.Second
		ctx := context.Background()
		mc.labels(ctx, "shop")
		fail := func() {
			time.Sleep(time.Minute)
			down = errors.New("docker: connection refused")
			if l := mc.labels(ctx, "0123456789abcdef"); l != nil {
				t.Errorf("named before Docker had time to come back: %v", l)
			}
			time.Sleep(metaGiveUp)
			if l := mc.labels(ctx, "0123456789abcdef"); l["container"] != "0123456789ab" || mc.labels(ctx, "shop")["container"] != "shop" {
				t.Errorf("while it lasts: %v", l)
			}
			down = nil
			time.Sleep(time.Hour)
		}
		fail()
		first := mc.trouble()
		time.Sleep(time.Second)
		if err := mc.trouble(); first == nil || err != nil {
			t.Errorf("Health says %v, and a second later %v", first, err)
		}
		fail()
		running = map[string]map[string]string{"shop": {"container": "shop"}, "new": {"container": "new"}}
		if l := mc.labels(ctx, "new"); l["container"] != "new" {
			t.Errorf("a new container: %v", l)
		}
	})
}

// The windows of a new container wait until it has a name, so none is written without one, and none under another first.
func TestNewContainerIsNamed(t *testing.T) {
	id := strings.Repeat("0123456789abcdef", 4)
	always := func(time.Duration) error { return nil }
	for _, c := range []struct {
		what        string
		every, took time.Duration
		listed      func(age time.Duration) bool // when the source is asked
		down        func(age time.Duration) error
		want        string
	}{
		{"Docker answers after 5 s", time.Second, 5 * time.Second, func(time.Duration) bool { return true }, always, "job"},
		{"not Docker's", time.Second, 5 * time.Millisecond, func(time.Duration) bool { return false }, always, id[:12]},
		{"the kubelet reports it after 2 s", 5 * time.Second, 5 * time.Millisecond, func(age time.Duration) bool { return age > 2*time.Second }, always, "job"},
		{"Docker is starting", time.Second, 5 * time.Millisecond, func(time.Duration) bool { return true }, func(age time.Duration) error {
			if age < 12*time.Second {
				return errors.New("docker: connection refused")
			}
			return nil
		}, "job"},
		{"Docker's socket refuses", time.Second, 5 * time.Millisecond, func(time.Duration) bool { return false }, func(time.Duration) error { return errors.New("docker: permission denied") }, id[:12]},
	} {
		for _, life := range []int{1, 5} { // windows with data of it
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				mc := newMetaCache(listFunc(func() (map[string]map[string]string, error) {
					age := time.Since(start)
					time.Sleep(c.took)
					if c.listed(age) {
						return map[string]map[string]string{id: {"container": "job"}}, c.down(age)
					}
					return map[string]map[string]string{}, c.down(age)
				}))
				mc.every = c.every
				mc.see(id) // its first event, 4 s before a flush
				time.Sleep(4 * time.Second)
				var held, out []series
				for i := range 6 {
					var ss []series
					if i < life {
						ss = []series{{labels: map[string]string{"container_id": id}}}
					}
					ss, held = addLabels(context.Background(), append(held, ss...), "n1", mc, false)
					if out = append(out, ss...); i == 2 && len(held) > 0 {
						t.Errorf("%s: %d windows wait after 24 s", c.what, len(held))
					}
					time.Sleep(10 * time.Second)
				}
				for range 240 { // 40 minutes in which only another container does something
					mc.labels(context.Background(), "another")
					time.Sleep(10 * time.Second)
				}
				if _, ok := mc.miss[id]; ok {
					t.Errorf("%s: kept for good", c.what)
				}
				if len(out) != life {
					t.Errorf("%s: %d windows written of %d", c.what, len(out), life)
				}
				for i, s := range out {
					if s.labels["container"] != c.want || s.labels["node"] != "n1" {
						t.Errorf("%s: window %d of %d has the labels %v", c.what, i+1, life, s.labels)
					}
				}
				time.Sleep(time.Hour) // the end of every list
			})
		}
	}
	mc := newMetaCache(listFunc(func() (map[string]map[string]string, error) { return nil, nil }))
	if out, held := addLabels(context.Background(), []series{{labels: map[string]string{"container_id": id}}}, "n1", mc, true); len(held) != 0 || out[0].labels["container"] != id[:12] {
		t.Errorf("the last window: %d wait, %v", len(held), out)
	}
}

// A container keeps its labels for its last windows: one that was replaced, and one that lived shorter than a window.
func TestMetaCacheKeepsGoneContainers(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		running := map[string]map[string]string{"old": {"container": "shop", "version": "1.0"}}
		mc := newMetaCache(listFunc(func() (map[string]map[string]string, error) { return running, nil }))
		mc.every = time.Second
		name := func(id string) string {
			l := mc.labels(context.Background(), id)
			return l["container"] + l["version"]
		}
		if n := name("old"); n != "shop1.0" {
			t.Fatal(n)
		}
		time.Sleep(time.Hour)
		running = map[string]map[string]string{"new": {"container": "shop", "version": "1.1"}}
		if n, o := name("new"), name("old"); n != "shop1.1" || o != "shop1.0" {
			t.Errorf("after the replacement: new %q, old %q", n, o)
		}
		running = map[string]map[string]string{"job": {"container": "job"}}
		mc.see("job") // its first event, right after that list
		time.Sleep(3 * time.Second)
		synctest.Wait() // the race detector knows that the list is read
		running = nil   // docker run --rm: gone before the flush
		if n := name("job"); n != "job" {
			t.Errorf("a short job is named %q", n)
		}
		time.Sleep(metaMaxWait)
		name("another")
		if n := name("old"); n != "" {
			t.Errorf("old kept for good: %q", n)
		}
	})
}

// Region and zone are asked for again after an error that passes, not after one that stays.
func TestNodeTopologyRetry(t *testing.T) {
	for code, want := range map[int]int{http.StatusServiceUnavailable: 3, http.StatusForbidden: 1, http.StatusNotFound: 1} {
		asked := 0
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/api/v1/nodes/n1" {
				w.Write([]byte(`{"items":[{"metadata":{"name":"p"},"spec":{"containers":[{"name":"app"}]},"status":{"containerStatuses":[{"name":"app","containerID":"containerd://c1"}]}}]}`))
				return
			}
			if asked++; asked < 3 {
				w.WriteHeader(code)
				return
			}
			w.Write([]byte(`{"metadata":{"labels":{"topology.kubernetes.io/zone":"z1"}}}`))
		}))
		defer srv.Close()
		tok := filepath.Join(t.TempDir(), "token")
		_ = writeFile(tok, "x")
		k := &kubeSource{c: srv.Client(), api: srv.URL, node: "n1", tokenFile: tok}
		var m map[string]map[string]string
		for range 4 {
			var err error
			if m, err = k.list(context.Background()); err != nil {
				t.Fatal(err)
			}
		}
		if asked != want || (m["c1"]["zone"] == "z1") != (want == 3) {
			t.Errorf("%d: the node was read %d times (want %d), zone %q", code, asked, want, m["c1"]["zone"])
		}
	}
}
