package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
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

// metaCache asks the source again only for an ID it has not seen, at most every 15 s. An ID the source
// does not list (a container started outside the kubelet, Docker in Docker) is asked for again after
// 15 s, then twice as long each time, up to 10 minutes.
type metaCache struct {
	src  metaSource
	mu   sync.Mutex
	m    map[string]map[string]string
	last time.Time
	miss map[string]retry // IDs the last lists did not have
	now  func() time.Time
}

type retry struct {
	at   time.Time // ask again from then
	wait time.Duration
}

const metaEvery, metaMaxWait = 15 * time.Second, 10 * time.Minute

func newMetaCache(src metaSource) *metaCache {
	return &metaCache{src: src, m: map[string]map[string]string{}, miss: map[string]retry{}, now: time.Now}
}

func (c *metaCache) labels(ctx context.Context, id string) map[string]string {
	if c == nil || id == "" {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if l, ok := c.m[id]; ok {
		return l
	}
	now := c.now()
	r, missed := c.miss[id]
	if now.Sub(c.last) < metaEvery || (missed && now.Before(r.at)) {
		if !missed && !c.last.IsZero() { // not in the list just read: its turn comes when the next list may be
			c.miss[id] = retry{at: c.last.Add(metaEvery)}
		}
		return nil
	}
	c.last = now
	m, err := c.src.list(ctx)
	if err != nil {
		logf("container labels: %v", err)
		return nil
	}
	c.m = m // replaces the old set: containers that are gone drop out
	for k, r := range c.miss {
		if _, ok := m[k]; ok || now.Sub(r.at) > metaMaxWait { // found, or no longer asked for
			delete(c.miss, k)
		}
	}
	if l, ok := m[id]; ok {
		return l
	}
	r.wait = min(max(2*r.wait, metaEvery), metaMaxWait)
	c.miss[id] = retry{now.Add(r.wait), r.wait}
	return nil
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
	if err := getJSON(ctx, d.c, "http://docker/containers/json", "", &cs); err != nil {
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
	if k.topo == nil {
		k.topo = k.nodeTopology(ctx, strings.TrimSpace(string(tok)))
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

// nodeTopology: region and zone from this node's labels (needs get on nodes: deploy/kubernetes/prioby.yaml).
// Read once; on an error (an older ClusterRole without nodes) it logs and leaves them out.
func (k *kubeSource) nodeTopology(ctx context.Context, tok string) map[string]string {
	var n struct {
		Metadata struct{ Labels map[string]string }
	}
	if err := getJSON(ctx, k.c, k.api+"/api/v1/nodes/"+url.PathEscape(k.node), tok, &n); err != nil {
		logf("container labels: no region and zone labels: %v", err)
		return map[string]string{}
	}
	out := map[string]string{}
	for _, l := range []string{"region", "zone"} {
		if v := n.Metadata.Labels["topology.kubernetes.io/"+l]; v != "" {
			out[l] = v
		}
	}
	return out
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
		return fmt.Errorf("GET %s: %s", req.URL.Path, resp.Status)
	}
	return json.NewDecoder(resp.Body).Decode(v)
}

// newMeta picks the source for -meta: auto = Kubernetes when in a pod, else the Docker
// socket when it is mounted, else none.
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
		return newMetaCache(newDockerSource(sock)), "docker (" + sock + ")", nil
	case "kubernetes":
		k, err := newKubeSource(node)
		if err != nil {
			return nil, "", fmt.Errorf("kubernetes: %w", err)
		}
		return newMetaCache(k), "kubernetes (node " + node + ")", nil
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
