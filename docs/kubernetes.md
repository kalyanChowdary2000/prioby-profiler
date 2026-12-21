# Install on Kubernetes

Prioby runs as a DaemonSet (one collector per node) next to Parca's own server and agent. Three steps, all in the namespace `parca`.

## Status

- Tested end to end in a one-node kind cluster, 2026-12-18: Parca, its agent, the collector and the page from these steps, and a demo app (Postgres, an HTTP service, fsync). The app showed in the page with its `namespace`, `pod`, `container` and `version` labels, CPU, network waits and disk flushes. kind needs collector v1.1.0 or later and one agent flag: [kind](#kind).
- **Not yet tested on a real node.** Real nodes and VM-based clusters are expected to work like the Docker install, but that is not measured yet.
- The manifests use the published images `ghcr.io/kalyanchowdary2000/prioby:v1.1.0` and `ghcr.io/kalyanchowdary2000/prioby-ui:v1.1.0` (amd64 and arm64). A release attaches the manifests and the Helm chart; the commands below apply them from there, so you need no copy of the repository (from a copy: `deploy/kubernetes/<file>`).
- The [Helm chart](#helm) renders the same objects; it is checked in CI (`helm lint`, `helm template` and the Kubernetes schemas), not yet installed in a cluster.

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
R=https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.1.0
kubectl apply -f $R/parca-agent-config.yaml
kubectl -n parca rollout restart daemonset/parca-agent
```

## 3. Prioby

```sh
kubectl apply -f $R/prioby.yaml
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
kubectl apply -f $R/ui.yaml
kubectl -n parca port-forward svc/prioby-ui 7171 &
```

Open http://localhost:7171 ([what it shows](ui.md)). `ui.yaml` adds a headless Service, `prioby-status`, whose name resolves to every collector pod, so the Hosts page shows each node. It also adds the page's Deployment (it runs as non-root, with a read-only file system and no API token) and a Service. Without a login the page is open to anyone who reaches it: use `port-forward`, or set one ([ui.md](ui.md#login)) with the secret `prioby-ui` (keys `user` and `password`; or `users`, `name:password` pairs separated by commas; and/or `token`):

```sh
kubectl -n parca create secret generic prioby-ui --from-literal=user=ops --from-literal=password='<a long password>'
kubectl -n parca rollout restart deploy/prioby-ui
```

## Helm

`deploy/helm/prioby` installs the same objects as steps 3 and 4 (`prioby.yaml` and `ui.yaml`), in the release's namespace. Steps 1 and 2 (Parca and its agent) stay as above.

```sh
helm install prioby $R/prioby-1.1.0.tgz -n parca   # or deploy/helm/prioby from a copy of the repository
```

Values (`deploy/helm/prioby/values.yaml`): `parca` (the server URL), `args` (the collector flags after `-server`; add `-lock`, `-in` and the rest there), `image.tag` and `ui.image.tag` (default: the chart's version), `tokenSecret` (a secret with key `token`, sent as `PRIOBY_TOKEN`), `ui.loginSecret` (a secret like `prioby-ui` above), `ui.enabled`, `priorityClassName`, `resources`, `nodeSelector`, `tolerations`, `affinity`. In another namespace than `parca`: `-n <ns> --create-namespace`, and label it as in [What the manifest asks for](#what-the-manifest-asks-for). Example: `--set parca=http://parca.monitoring.svc:7070 --set 'args={-fsync,-net,-lock,-metrics,:9464}'`. Keep `-metrics :9464`: the liveness probe and the page read it.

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

Parca keeps profiles in one block in memory, `--storage-active-memory` (default 512 MiB), and drops the whole block when it is full; it has no retention by age ([install.md](install.md#parcas-memory-and-retention)). A bigger block spaces the drops further apart; give the container several times that in RAM, since its heap grows while the page queries it:

```sh
kubectl -n parca patch deployment parca --type=json -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--storage-active-memory=2147483648"}]'
```

Upload volume per node: [install.md](install.md#upload-volume-per-host).

## Labels

Every profile from Prioby carries `node`, `namespace`, `pod`, `container`, `container_id`, `container_image`, `region` and `zone` (the node's `topology.kubernetes.io/` labels; the ClusterRole needs `get` on nodes), every pod label named as the agent's `labelmap` names it (`app.kubernetes.io/name` becomes `app_kubernetes_io_name`; the agent's `labeldrop` list left out), and `version` taken from the pod label `app.kubernetes.io/version`. So label your pods with their build:

```yaml
metadata:
  labels:
    app.kubernetes.io/version: "1.4.2"
```

## What the manifest asks for

- `hostPID: true`, not privileged: six capabilities (`BPF`, `PERFMON`, `SYS_PTRACE`, `SYS_RESOURCE`, `SYSLOG`, `CHECKPOINT_RESTORE`) plus `DAC_READ_SEARCH`, all others dropped. See [SECURITY.md](../SECURITY.md). So the namespace's Pod Security level must be `privileged`, as Parca's manifest sets for `parca`; in another namespace: `kubectl label ns <ns> pod-security.kubernetes.io/enforce=privileged`.
- Linux nodes only (`nodeSelector: kubernetes.io/os: linux`), tainted ones included.
- `hostPath` mounts of `/sys/kernel/debug` and `/sys/fs/cgroup` (read-only).
- A ClusterRole with `get` and `list` on pods; the collector asks for the pods of its own node only (`spec.nodeName`).
- 50m CPU and 512 MiB requested, 1 GiB limit. On a 15-CPU lab host (about 40 containers, `-in -gc` on) the collector used about 420 MiB after a day; every optional probe on adds about 150 MiB, and bigger nodes need more (about 1 MiB per CPU). If pods restart with `OOMKilled`, raise the limit (`resources` in the chart).
- No priority class by default. `priorityClassName: system-node-critical` (commented in the manifest, `priorityClassName` in the chart) keeps the collector from being the first pod evicted under memory pressure, but outside `kube-system` GKE and clusters that limit the critical classes with a ResourceQuota then start no pods: add a ResourceQuota with a `scopeSelector` for that class in the namespace, or your own PriorityClass, first.
- A liveness probe on the collector's own `/status` (port 9464). It does not write to Parca: a Parca outage must not restart every collector and lose the windows they keep to resend. Parca's reachability shows on the page's **Hosts** view and in `/metrics` ([alerts](install.md#alerts)).

To send a token to a proxy in front of Parca, create the secret and restart: `kubectl -n parca create secret generic prioby --from-literal=token=<token>`, then `kubectl -n parca rollout restart ds/prioby deploy/prioby-ui`.

## kind

kind's nodes are containers, so their PIDs are not the kernel's own (the same for k3d, minikube with the Docker driver, Docker in Docker). Two changes, for kind only:

- The collector v1.0.0 cannot load its eBPF profiler there (`system analysis request was not handled`). v1.1.0 and later see the nested PIDs and translate them; `-check` then shows `host PID namespace (nested, as in kind: PIDs are translated)`. To try a build from source, build the image and load it into the cluster:

  ```sh
  docker build -f collector/Dockerfile -t prioby:kind .
  kind load docker-image prioby:kind
  kubectl -n parca set image ds/prioby prioby=prioby:kind
  ```

- The Parca agent fails the same way unless it translates PIDs too:

  ```sh
  kubectl -n parca patch ds parca-agent --type=json -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--pid-namespace-translation-mode=auto"}]'
  ```

What stays off in kind: the per-call timing of Go gRPC and HTTP clients (their HTTP requests are timed as network rounds instead, gRPC calls not at all), because those probes see the kernel's PIDs; `-calls`, `-lock`, `-fileio` and `-runq` were not tried there.

A one-node kind cluster runs the control plane as pods too: the collector then times kube-apiserver, etcd and the rest, as it would on a real control-plane node.

## Not supported

GKE Autopilot, Fargate and other platforms that forbid `hostPID` or added capabilities.

## Remove

```sh
kubectl delete -f $R/ui.yaml -f $R/prioby.yaml   # or: helm uninstall prioby -n parca
```

Parca and its agent keep running; profiles already written stay in Parca.
