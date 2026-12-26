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
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

// Container labels on prioby's series, the same names deploy/parca-agent.yaml (Docker) and
// deploy/kubernetes/parca-agent.yaml give the stock agent's profiles, so one filter
// (container="shop", version="1.4.2") selects both in Parca and in compare.
//   Docker:     container, version (OCI label org.opencontainers.image.version)
//   Kubernetes: namespace, workload (the pod's Deployment, StatefulSet ...), pod, container, container_image, version (pod label
//               app.kubernetes.io/version), every pod label (sanitized like Prometheus' labelmap), region and zone (the node's topology labels)

// metaSource gives the labels of every container it knows, by container ID.
type metaSource interface {
	list(ctx context.Context) (map[string]map[string]string, error)
}

// metaCache keeps the labels of the containers. It asks the source in the background when the first event of a new container
// comes (see), so that one that lives for some seconds is named too; at most once in every. An ID the source does not list
// (a container started outside the kubelet, Docker in Docker) is asked for again after twice as long each time, up to 10 minutes,
// and has the first 12 digits of its ID as its name once it was asked for in vain for metaGiveUp.
type metaCache struct {
	src    metaSource
	every  time.Duration
	mu     sync.Mutex
	m      map[string]container
	last   time.Time        // the end of the last list
	miss   map[string]retry // the IDs that no list had so far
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
	since time.Time // when it was first asked for
	at    time.Time // ask again from then
	wait  time.Duration
}

const metaEvery, metaMaxWait = 15 * time.Second, 10 * time.Minute

// metaGiveUp: a source may need so long for a new container: Docker while it starts, or the kubelet, which reports an ID late.
const metaGiveUp = 20 * time.Second

// metaWait: how long a flush waits for a list. One that takes longer is there for the next flush: a Kubernetes API that hangs
// must not hold up the windows.
const metaWait = 2 * time.Second

func newMetaCache(src metaSource) *metaCache {
	return &metaCache{src: src, every: metaEvery, m: map[string]container{}, miss: map[string]retry{}, asked: map[string]bool{}}
}

// labels gives the labels of container id. It waits for them if it is the first to want this list.
func (c *metaCache) labels(ctx context.Context, id string) map[string]string {
	if list := c.see(id); list != nil && list != c.waited {
		c.waited = list
		select {
		case <-list:
		case <-time.After(metaWait):
		case <-ctx.Done():
			c.waited = nil // the last flush waits for it once more
		}
	}
	return c.known(id)
}

// known is what the lists say of container id so far; nil: nothing yet, ask again. A systemd unit is its own name, and so are the
// first 12 digits of an ID that nobody can name (no Docker socket, or metaGiveUp is over): docker ps and crictl ps show those.
func (c *metaCache) known(id string) map[string]string {
	switch {
	case id == "":
		return nil
	case isUnit(id):
		return map[string]string{"container": id}
	}
	if c != nil {
		c.mu.Lock()
		defer c.mu.Unlock()
		if k, ok := c.m[id]; ok {
			return k.labels
		}
		if r, ok := c.miss[id]; !ok || time.Since(r.since) < metaGiveUp {
			return nil
		}
	}
	return shortID(id)
}

func shortID(id string) map[string]string {
	return map[string]string{"container": id[:min(12, len(id))]}
}

// see has container id asked for in the background, unless its labels are known or the source did not know it a moment ago.
// The channel is closed when the answer is there; nil: not asked, or not worth a wait because the last list has just failed.
func (c *metaCache) see(id string) chan struct{} {
	if c == nil || id == "" || isUnit(id) {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.m[id]; ok || time.Now().Before(c.miss[id].at) {
		return nil
	}
	if _, ok := c.miss[id]; !ok {
		c.miss[id] = retry{since: time.Now(), at: time.Now()}
	}
	c.asked[id] = true
	c.ask()
	if c.err != nil && time.Since(c.last) < metaEvery {
		return nil
	}
	return c.busy
}

// trouble is why the last list failed; nil: it did not. After a failure it has the next one read, which else only a new container does.
func (c *metaCache) trouble() error {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err != nil {
		c.ask()
	}
	return c.err
}

// ask has a list read in the background, unless one is being read (mu is held).
func (c *metaCache) ask() {
	if c.busy == nil {
		c.busy = make(chan struct{})
		go c.list(c.busy, c.every-time.Since(c.last))
	}
}

func (c *metaCache) list(done chan struct{}, wait time.Duration) {
	time.Sleep(wait)
	m, err := c.src.list(context.Background()) // its client gives up in time
	c.mu.Lock()
	defer c.mu.Unlock()
	defer close(done)
	now, asked := time.Now(), c.asked
	c.busy, c.last, c.err, c.asked = nil, now, err, map[string]bool{}
	for id, r := range c.miss {
		if _, ok := m[id]; ok || !asked[id] && now.Sub(r.at) > metaMaxWait { // found, or no longer asked for
			delete(c.miss, id)
		} else if asked[id] {
			if r.at = now; err == nil {
				r.wait = min(max(2*r.wait, c.every), metaMaxWait)
				r.at = now.Add(r.wait)
			}
			c.miss[id] = r
		}
	}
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
}

const ociVersion = "org.opencontainers.image.version"

// composeTemp: Compose names a container after the one it replaces (12 digits of its ID, _ and the name) until that one is gone.
var composeTemp = regexp.MustCompile(`^[0-9a-f]{12}_`)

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
		for _, n := range c.Names { // /db, and /shop/db for one that the container shop is linked to
			if n = strings.TrimPrefix(n, "/"); strings.Contains(n, "/") {
				continue
			}
			if l["container"] = n; c.Labels["com.docker.compose.project"] != "" {
				l["container"] = composeTemp.ReplaceAllString(n, "")
			}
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
				OwnerReferences []kubeOwner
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
		work := workload(p.Metadata.OwnerReferences, p.Metadata.Labels)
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
			if delete(l, "workload"); work != "" { // not a pod label of that name
				l["workload"] = work
			}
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

type kubeOwner struct {
	Kind, Name string
	Controller bool
}

var (
	// what a CronJob adds to the name of its Job (the minute), and Kubernetes to one made with generateName (KEDA, Argo CD)
	jobRun = regexp.MustCompile(`-(?:\d{8,}|[bcdfghjklmnpqrstvwxz2456789]{5})$`)
	// five of those characters that are a word: somebody named the Job so
	jobWord = regexp.MustCompile(`-(?:https|http2|grpcs|smtps|html5|xhtml|mssql|pgsql|\d\dhrs)$`)
	// how the Deployments are told apart when two of them run two builds of one app (Flagger, a canary, blue/green)
	rollout = regexp.MustCompile(`-(?:primary|canary|baseline|stable|blue|green)$`)
)

// workload is the name of what runs the pod, as its team gave it. Many teams call every container app or web, so the page names
// an app by both. The other kinds (an operator's, a workflow's) may give each run a name of its own: none for them.
func workload(owners []kubeOwner, podLabels map[string]string) string {
	for _, o := range owners {
		switch {
		case !o.Controller:
		case o.Kind == "ReplicaSet": // <Deployment or Rollout>-<hash>, the hash in a label of the pod; or one that somebody made by hand
			for _, l := range []string{"pod-template-hash", "rollouts-pod-template-hash"} {
				if name, ok := strings.CutSuffix(o.Name, "-"+podLabels[l]); ok {
					return rollout.ReplaceAllString(name, "")
				}
			}
			return o.Name
		case o.Kind == "Job" && !jobWord.MatchString(o.Name):
			return jobRun.ReplaceAllString(o.Name, "")
		case o.Kind == "Job", o.Kind == "StatefulSet", o.Kind == "DaemonSet", o.Kind == "ReplicationController":
			return o.Name
		}
	}
	return ""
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
// replaces one of the series' own (a pod label named status or port, say). held are the series of containers that the source may
// still name: they go with the next window, as the page shows nothing of a container without a name; none in the last window.
func addLabels(ctx context.Context, ss []series, node string, mc *metaCache, last bool) (named, held []series) {
	for _, s := range ss { // all in one list: the flush waits once
		mc.see(s.labels["container_id"])
	}
	for _, s := range ss {
		id := s.labels["container_id"]
		labels := mc.labels(ctx, id)
		if labels == nil && id != "" {
			if !last {
				held = append(held, s)
				continue
			}
			labels = shortID(id)
		}
		if node != "" {
			s.labels["node"] = node
		}
		s.labels["prioby_version"] = version // what a stack means can change between collector versions
		for k, v := range labels {
			if _, ok := s.labels[k]; !ok {
				s.labels[k] = v
			}
		}
		named = append(named, s)
	}
	return named, held
}
