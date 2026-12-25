package main

import (
	"cmp"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

// Container labels on prioby's series, the same names deploy/parca-agent.yaml (Docker) and
// deploy/kubernetes/parca-agent.yaml give the stock agent's profiles, so one filter
// (container="shop", version="1.4.2") selects both in Parca and in compare.
//   Docker:     container, version (OCI label org.opencontainers.image.version)
//   Kubernetes: namespace, pod, container, container_image, version (pod label app.kubernetes.io/version),
//               every pod label (sanitized like Prometheus' labelmap), region and zone (the node's topology labels)

// metaSource gives the labels of every container it knows, by container ID.
type metaSource interface {
	list(ctx context.Context) (map[string]map[string]string, error)
}

// metaCache keeps the labels of the containers. It asks the source in the background when the first event of a new container
// comes (see), so that one that lives for some seconds is named too; at most once in every. An ID the source does not list
// (a container started outside the kubelet, Docker in Docker) is asked for again after twice as long each time, up to 10 minutes.
type metaCache struct {
	src    metaSource
	every  time.Duration
	mu     sync.Mutex
	m      map[string]container
	last   time.Time        // the end of the last list
	miss   map[string]retry // IDs the last lists did not have
	asked  map[string]bool  // the IDs that wait for the list being read
	busy   chan struct{}    // closed when that list is there; nil: none is being read
	waited chan struct{}    // the last one labels waited for
	err    error            // of the last list
	told   time.Time        // when an error that goes on was last logged
}

type container struct {
	labels map[string]string
	gone   time.Time // since when the lists do not have it: it keeps its labels for its last windows
}

type retry struct {
	at   time.Time // ask again from then
	wait time.Duration
}

const metaEvery, metaMaxWait = 15 * time.Second, 10 * time.Minute

// metaWait: how long a flush waits for a list. One that takes longer is there for the next flush: a Kubernetes API that hangs
// must not hold up the windows.
const metaWait = 2 * time.Second

func newMetaCache(src metaSource) *metaCache {
	return &metaCache{src: src, every: metaEvery, m: map[string]container{}, miss: map[string]retry{}, asked: map[string]bool{}}
}

// labels gives the labels of container id. It waits for them if it is the first to want this list. A systemd unit is its own name,
// and so are the first 12 digits of an ID when there is nobody to ask (no Docker socket): docker ps and crictl ps show those.
func (c *metaCache) labels(ctx context.Context, id string) map[string]string {
	switch {
	case isUnit(id):
		return map[string]string{"container": id}
	case c == nil && id != "":
		return map[string]string{"container": id[:min(12, len(id))]}
	case c == nil:
		return nil
	}
	if list := c.see(id); list != nil && list != c.waited {
		c.waited = list
		select {
		case <-list:
		case <-time.After(metaWait):
		case <-ctx.Done():
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.m[id].labels
}

// see has container id asked for in the background, unless its labels are known or the source did not know it a moment ago.
// The channel is closed when the answer is there; nil: not asked.
func (c *metaCache) see(id string) chan struct{} {
	if c == nil || id == "" || isUnit(id) {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.m[id]; ok || time.Now().Before(c.miss[id].at) {
		return nil
	}
	c.asked[id] = true
	if c.busy == nil {
		c.busy = make(chan struct{})
		go c.list(c.busy, c.every-time.Since(c.last))
	}
	return c.busy
}

// trouble is why the last list failed; nil: it did not.
func (c *metaCache) trouble() error {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.err
}

func (c *metaCache) list(done chan struct{}, wait time.Duration) {
	time.Sleep(wait)
	m, err := c.src.list(context.Background()) // its client gives up in time
	c.mu.Lock()
	defer c.mu.Unlock()
	defer close(done)
	now, asked := time.Now(), c.asked
	c.busy, c.last, c.err, c.asked = nil, now, err, map[string]bool{}
	if err != nil {
		if now.Sub(c.told) >= tellEvery {
			logf("container labels: %v", err)
			c.told = now
		}
		return
	}
	c.told = time.Time{}
	for id, k := range c.m {
		if _, ok := m[id]; ok {
			continue
		}
		if k.gone.IsZero() {
			k.gone = now
			c.m[id] = k
		} else if now.Sub(k.gone) > metaMaxWait {
			delete(c.m, id)
		}
	}
	for id, l := range m {
		c.m[id] = container{labels: l}
	}
	for id, r := range c.miss {
		if _, ok := m[id]; ok || now.Sub(r.at) > metaMaxWait { // found, or no longer asked for
			delete(c.miss, id)
		}
	}
	for id := range asked {
		if _, ok := m[id]; !ok {
			w := min(max(2*c.miss[id].wait, c.every), metaMaxWait)
			c.miss[id] = retry{now.Add(w), w}
		}
	}
}

const ociVersion = "org.opencontainers.image.version"

// dockerSource reads the Docker Engine API on its Unix socket (GET /containers/json).
type dockerSource struct{ c *http.Client }

func newDockerSource(sock string) *dockerSource {
	return &dockerSource{c: &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", sock)
		},
	}}}
}

func (d *dockerSource) list(ctx context.Context) (map[string]map[string]string, error) {
	var cs []struct {
		ID     string `json:"Id"`
		Names  []string
		Labels map[string]string
	}
	if err := getJSON(ctx, d.c, "http://docker/containers/json?all=1", "", &cs); err != nil { // all: also one that crashed a moment ago
		return nil, fmt.Errorf("docker: %w", err)
	}
	out := map[string]map[string]string{}
	for _, c := range cs {
		l := map[string]string{}
		if len(c.Names) > 0 {
			l["container"] = strings.TrimPrefix(c.Names[0], "/")
		}
		if v := c.Labels[ociVersion]; v != "" {
			l["version"] = v
		}
		out[c.ID] = l
	}
	return out, nil
}

// kubeSource lists the pods of this node from the Kubernetes API with the pod's service
// account (needs get/list on pods: deploy/kubernetes/prioby.yaml).
type kubeSource struct {
	c         *http.Client
	api, node string
	tokenFile string
	topo      map[string]string // region and zone of this node; nil until read
}

const saDir = "/var/run/secrets/kubernetes.io/serviceaccount/"

func newKubeSource(node string) (*kubeSource, error) {
	ca, err := os.ReadFile(saDir + "ca.crt")
	if err != nil {
		return nil, err
	}
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(ca)
	api := "https://" + net.JoinHostPort(os.Getenv("KUBERNETES_SERVICE_HOST"), os.Getenv("KUBERNETES_SERVICE_PORT"))
	return &kubeSource{
		c:   &http.Client{Timeout: 20 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool}}},
		api: api, node: node, tokenFile: saDir + "token",
	}, nil
}

func (k *kubeSource) list(ctx context.Context) (map[string]map[string]string, error) {
	tok, err := os.ReadFile(k.tokenFile) // read each time: projected tokens rotate
	if err != nil {
		return nil, err
	}
	var pods struct {
		Items []struct {
			Metadata struct {
				Name, Namespace string
				Labels          map[string]string
			}
			Spec struct {
				Containers, InitContainers []struct{ Name, Image string }
			}
			Status struct {
				ContainerStatuses     []kubeStatus
				InitContainerStatuses []kubeStatus
			}
		}
	}
	// resourceVersion=0: answered from the API server's cache, not etcd (a moment stale at most; the cache asks again)
	u := k.api + "/api/v1/pods?resourceVersion=0&fieldSelector=" + url.QueryEscape("spec.nodeName="+k.node)
	if err := getJSON(ctx, k.c, u, strings.TrimSpace(string(tok)), &pods); err != nil {
		return nil, fmt.Errorf("kubernetes: %w", err)
	}
	if len(pods.Items) == 0 { // this collector's own is missing too
		return nil, fmt.Errorf("kubernetes: no pod runs on a node of the name %q: set NODE_NAME to the node's own name (spec.nodeName)", k.node)
	}
	if k.topo == nil {
		if k.topo, err = k.nodeTopology(ctx, strings.TrimSpace(string(tok))); err != nil {
			logf("container labels: no region and zone labels: %v", err)
		}
	}
	out := map[string]map[string]string{}
	for _, p := range pods.Items {
		images := map[string]string{}
		for _, c := range append(p.Spec.Containers, p.Spec.InitContainers...) {
			images[c.Name] = c.Image
		}
		for _, s := range append(p.Status.ContainerStatuses, p.Status.InitContainerStatuses...) {
			_, id, ok := strings.Cut(s.ContainerID, "://") // containerd://<id>, cri-o://<id>, docker://<id>
			if !ok {
				continue
			}
			l := podLabels(p.Metadata.Labels)
			for n, v := range k.topo {
				l[n] = v
			}
			l["namespace"], l["pod"], l["container"] = p.Metadata.Namespace, p.Metadata.Name, s.Name
			if v := images[s.Name]; v != "" {
				l["container_image"] = v
			}
			if v := p.Metadata.Labels["app.kubernetes.io/version"]; v != "" {
				l["version"] = v
			}
			out[id] = l
		}
	}
	return out, nil
}

// dropPodLabels: the agent's labeldrop (deploy/kubernetes/parca-agent-config.yaml), per-pod values that only split series.
var dropPodLabels = []string{"apps_kubernetes_io_pod_index", "controller_revision_hash", "statefulset_kubernetes_io_pod_name", "pod_template_hash"}

// podLabels: the pod's labels as the agent's labelmap names them: every character not [A-Za-z0-9_] becomes _.
func podLabels(in map[string]string) map[string]string {
	out := map[string]string{}
	for n, v := range in {
		n = strings.Map(func(r rune) rune {
			if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' {
				return r
			}
			return '_'
		}, n)
		if v != "" && !slices.Contains(dropPodLabels, n) {
			out[n] = v
		}
	}
	return out
}

// nodeTopology: region and zone from this node's labels (needs get on nodes: deploy/kubernetes/prioby.yaml). Read once, or
// again with the next list after an error; not after one that stays (an older ClusterRole without nodes): then it is empty.
func (k *kubeSource) nodeTopology(ctx context.Context, tok string) (map[string]string, error) {
	var n struct {
		Metadata struct{ Labels map[string]string }
	}
	if err := getJSON(ctx, k.c, k.api+"/api/v1/nodes/"+url.PathEscape(k.node), tok, &n); err != nil {
		var se *statusError
		if errors.As(err, &se) && (se.code == http.StatusForbidden || se.code == http.StatusNotFound) {
			return map[string]string{}, err
		}
		return nil, err
	}
	out := map[string]string{}
	for _, l := range []string{"region", "zone"} {
		if v := n.Metadata.Labels["topology.kubernetes.io/"+l]; v != "" {
			out[l] = v
		}
	}
	return out, nil
}

type kubeStatus struct{ Name, ContainerID string }

func getJSON(ctx context.Context, c *http.Client, u, token string, v any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := c.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return &statusError{what: "GET " + req.URL.Path, code: resp.StatusCode}
	}
	return json.NewDecoder(resp.Body).Decode(v)
}

// newMeta picks the source for -meta: auto = Kubernetes when in a pod, else the Docker
// socket when it is mounted, else none. node: the node label, unless NODE_NAME says what Kubernetes calls this node.
func newMeta(mode, node string) (*metaCache, string, error) {
	sock := "/var/run/docker.sock"
	if h, ok := strings.CutPrefix(os.Getenv("DOCKER_HOST"), "unix://"); ok {
		sock = h
	}
	if mode == "auto" {
		switch {
		case os.Getenv("KUBERNETES_SERVICE_HOST") != "":
			mode = "kubernetes"
		case fileExists(sock):
			mode = "docker"
		default:
			return nil, "off (no Docker socket at " + sock + ", not in Kubernetes)", nil
		}
	}
	switch mode {
	case "off":
		return nil, "off", nil
	case "docker":
		mc := newMetaCache(newDockerSource(sock))
		mc.every = time.Second // a list costs dockerd some milliseconds
		return mc, "docker (" + sock + ")", nil
	case "kubernetes":
		node = cmp.Or(os.Getenv("NODE_NAME"), node)
		k, err := newKubeSource(node)
		if err != nil {
			return nil, "", fmt.Errorf("kubernetes: %w", err)
		}
		mc := newMetaCache(k)
		mc.every = 5 * time.Second // the kubelet reports a new container's ID some seconds after its start
		return mc, "kubernetes (node " + node + ")", nil
	}
	return nil, "", fmt.Errorf("-meta %q: use auto, docker, kubernetes or off", mode)
}

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }

// addLabels puts the node, collector version and container labels on every series. A container label never
// replaces one of the series' own (a pod label named status or port, say).
func addLabels(ctx context.Context, ss []series, node string, mc *metaCache) {
	for _, s := range ss {
		if node != "" {
			s.labels["node"] = node
		}
		s.labels["prioby_version"] = version // what a stack means can change between collector versions
		for k, v := range mc.labels(ctx, s.labels["container_id"]) {
			if _, ok := s.labels[k]; !ok {
				s.labels[k] = v
			}
		}
	}
}
