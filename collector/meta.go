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
	"strings"
	"sync"
	"time"
)

// Container labels on prioby's series, the same names deploy/parca-agent.yaml (Docker) and
// deploy/kubernetes/parca-agent.yaml give the stock agent's profiles, so one filter
// (container="shop", version="1.4.2") selects both in Parca and in compare.
//   Docker:     container, version (OCI label org.opencontainers.image.version)
//   Kubernetes: namespace, pod, container, version (pod label app.kubernetes.io/version)

// metaSource gives the labels of every container it knows, by container ID.
type metaSource interface {
	list(ctx context.Context) (map[string]map[string]string, error)
}

// metaCache asks the source again only for an ID it has not seen, at most every 15 s.
type metaCache struct {
	src  metaSource
	mu   sync.Mutex
	m    map[string]map[string]string
	last time.Time
	now  func() time.Time
}

func newMetaCache(src metaSource) *metaCache {
	return &metaCache{src: src, m: map[string]map[string]string{}, now: time.Now}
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
	if c.now().Sub(c.last) < 15*time.Second {
		return nil
	}
	c.last = c.now()
	m, err := c.src.list(ctx)
	if err != nil {
		logf("container labels: %v", err)
		return nil
	}
	c.m = m // replaces the old set: containers that are gone drop out
	return m[id]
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
			Status struct {
				ContainerStatuses     []kubeStatus
				InitContainerStatuses []kubeStatus
			}
		}
	}
	u := k.api + "/api/v1/pods?fieldSelector=" + url.QueryEscape("spec.nodeName="+k.node)
	if err := getJSON(ctx, k.c, u, strings.TrimSpace(string(tok)), &pods); err != nil {
		return nil, fmt.Errorf("kubernetes: %w", err)
	}
	out := map[string]map[string]string{}
	for _, p := range pods.Items {
		for _, s := range append(p.Status.ContainerStatuses, p.Status.InitContainerStatuses...) {
			_, id, ok := strings.Cut(s.ContainerID, "://") // containerd://<id>, cri-o://<id>, docker://<id>
			if !ok {
				continue
			}
			l := map[string]string{"namespace": p.Metadata.Namespace, "pod": p.Metadata.Name, "container": s.Name}
			if v := p.Metadata.Labels["app.kubernetes.io/version"]; v != "" {
				l["version"] = v
			}
			out[id] = l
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

// addLabels puts the node and container labels on every series.
func addLabels(ctx context.Context, ss []series, node string, mc *metaCache) {
	for _, s := range ss {
		if node != "" {
			s.labels["node"] = node
		}
		for k, v := range mc.labels(ctx, s.labels["container_id"]) {
			s.labels[k] = v
		}
	}
}
