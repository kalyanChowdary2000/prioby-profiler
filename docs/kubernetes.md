# Install on Kubernetes

Prioby runs as a DaemonSet (one collector per node) next to Parca's own server and agent. Three steps, all in the namespace `parca`.

## Status

- The manifests apply cleanly, the permissions are minimal (the collector can list pods and nothing else), and the collector read the namespace, pod and container names of every container on its node from the Kubernetes API. Tested in a kind cluster, 2026-12-17.
- **Not yet tested on a real node.** In kind the eBPF profiler under both Prioby and the stock agent does not load, because kind's nodes are containers whose PIDs are not the kernel's own. The same holds for k3d, minikube with the Docker driver, and Docker in Docker. Real nodes and VM-based clusters are expected to work like the Docker install, but that is not measured yet.
- The manifests use the published images `ghcr.io/kalyanchowdary2000/prioby:v1.0.0` and `prioby-ui:v1.0.0` (amd64 and arm64).

## 1. Parca server and agent

Install them as Parca documents (tested versions: server v0.30.1, agent v0.52.1):

```sh
kubectl apply -f https://github.com/parca-dev/parca/releases/download/v0.30.1/kubernetes-manifest.yaml
kubectl apply -f https://github.com/parca-dev/parca-agent/releases/download/v0.52.1/kubernetes-manifest.yaml
```

The Parca manifest creates the namespace after the objects in it: if the first command says `namespaces "parca" not found`, run it again.

## 2. Agent labels

The agent's own config already labels profiles with `namespace`, `pod` and `container`. Two more rules join its profiles to Prioby's: `container_id` and `version`. Replace its ConfigMap and restart it:

```sh
kubectl apply -f deploy/kubernetes/parca-agent-config.yaml
kubectl -n parca rollout restart daemonset/parca-agent
```

## 3. Prioby

```sh
kubectl apply -f deploy/kubernetes/prioby.yaml
kubectl -n parca rollout status daemonset/prioby
```

Check a node:

```sh
kubectl -n parca exec ds/prioby -- /prioby -check -server http://parca.parca.svc.cluster.local:7070
kubectl -n parca logs ds/prioby
```

`-check` prints one line per requirement (`ok`, `warn`, `FAIL`), including `container labels: kubernetes (node …): N containers`. The log shows `probe fsync_wait attached` and `probe net_wait attached`.

## 4. The Prioby page

```sh
kubectl apply -f deploy/kubernetes/ui.yaml
kubectl -n parca port-forward svc/prioby-ui 7171 &
```

Open http://localhost:7171 ([what it shows](ui.md)). `ui.yaml` adds a headless Service, `prioby-status`, whose name resolves to every collector pod, so the Hosts page shows each node. It also adds the page's Deployment (it runs as non-root, with a read-only file system and no API token) and a Service. Without a login the page is open to anyone who reaches it: use `port-forward`, or set one ([ui.md](ui.md#login)) from a secret, by uncommenting `UI_USER`, `UI_PASSWORD` and `UI_TOKEN` in `ui.yaml`:

```sh
kubectl -n parca create secret generic prioby-ui --from-literal=user=ops --from-literal=password='<a long password>' --from-literal=token='<a long random token>'
```

## Protect Parca

Parca has no login: anything in the cluster that reaches `parca:7070` can read and write profiles. A NetworkPolicy that lets in only the agent, the collector and the page (needs a network plugin that enforces NetworkPolicy; not tested here):

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: parca-ingress, namespace: parca }
spec:
  podSelector: { matchLabels: { app.kubernetes.io/name: parca } }
  policyTypes: [Ingress]
  ingress:
    - from:
        - podSelector: { matchExpressions: [{ key: app.kubernetes.io/name, operator: In, values: [parca-agent, prioby, prioby-ui] }] }
      ports: [{ port: 7070 }]
```

Check the labels first: `kubectl -n parca get pods --show-labels`. Add Prometheus or other readers to the list. For access from outside the cluster, put a reverse proxy with a login in front of it, as for Docker ([install.md](install.md#protect-parca)).

## Parca's memory

Parca keeps profiles in memory and drops the oldest past `--storage-active-memory` (default 512 MiB; it has no retention by age, [install.md](install.md#parcas-memory-and-retention)). To keep more, add the flag to its Deployment and give the container about 2.7 times that in RAM:

```sh
kubectl -n parca patch deployment parca --type=json -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--storage-active-memory=2147483648"}]'
```

Upload volume per node: [install.md](install.md#upload-volume-per-host).

## Labels

Every profile from Prioby carries `node`, `namespace`, `pod`, `container`, `container_id`, and `version` taken from the pod label `app.kubernetes.io/version`. So label your pods with their build:

```yaml
metadata:
  labels:
    app.kubernetes.io/version: "1.4.2"
```

## What the manifest asks for

- `hostPID: true`, six capabilities (`BPF`, `PERFMON`, `SYS_PTRACE`, `SYS_RESOURCE`, `SYSLOG`, `CHECKPOINT_RESTORE`), not privileged. See [SECURITY.md](../SECURITY.md).
- `hostPath` mounts of `/sys/kernel/debug` and `/sys/fs/cgroup` (read-only).
- A ClusterRole with `get` and `list` on pods; the collector asks for the pods of its own node only (`spec.nodeName`).
- 50m CPU and 256 MiB requested, 512 MiB limit. In the Docker lab the collector used about 220 MiB.
- A liveness probe that writes one tiny profile to Parca every 5 minutes.

To send a token to a proxy in front of Parca, uncomment `PRIOBY_TOKEN` in the manifest and create the secret: `kubectl -n parca create secret generic prioby --from-literal=token=<token>`.

## Not supported

GKE Autopilot, Fargate and other platforms that forbid `hostPID` or added capabilities.

## Remove

```sh
kubectl delete -f deploy/kubernetes/ui.yaml -f deploy/kubernetes/prioby.yaml
```

Parca and its agent keep running; profiles already written stay in Parca.
