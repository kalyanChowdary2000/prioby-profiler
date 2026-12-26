# Install on Kubernetes

Prioby runs as a DaemonSet: one collector per node does the whole job, for every pod on it. It sends to a Parca server in the cluster, and the Prioby page reads from there. Everything goes into the namespace `parca`.

## Status

- **Tested in small clusters only** (2026-12-25), with the manifests and with the [Helm chart](#helm): k3s on an Ubuntu 24.04 VM (arm64, kernel 7.0), where a demo app showed with its `namespace`, `container` and `version`; kind; and k3d with one and two nodes. Nodes that are containers, as in kind and k3d, have limits of their own: [kind](#kind).
- **Not yet tested:** a managed cluster (EKS, GKE, AKS) and x86_64 nodes. They are expected to work like the Docker install.
- CI checks the manifests and the chart against the Kubernetes schemas; it does not install them.

A release attaches the manifests and the chart, so you need no copy of the repository (from a copy: `deploy/kubernetes/<file>`). Kubernetes 1.29 and older: read [AppArmor](#apparmor) first. Upgrading: [upgrade.md](upgrade.md#kubernetes).

## 1. Parca server

Install it as Parca documents (tested version: v0.30.1), or skip this step if you run one:

```sh
kubectl apply -f https://github.com/parca-dev/parca/releases/download/v0.30.1/kubernetes-manifest.yaml
```

The manifest creates the namespace after the objects in it: if the command says `namespaces "parca" not found`, run it again. The Parca agent is not needed. If your nodes run one already, see [existing-parca.md](existing-parca.md#kubernetes).

## 2. The collector

```sh
R=https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.1
kubectl apply -f $R/prioby.yaml
kubectl -n parca rollout status daemonset/prioby --timeout=2m
```

If that times out, or `kubectl -n parca get pods` shows a collector that restarts again and again, its node lacks something. The end of its log says what (`FAIL`). A pod without a log could not start, and the events say why: an image that cannot be pulled, a secret that is missing, a Pod Security level that refuses it.

```sh
kubectl -n parca logs -l app.kubernetes.io/name=prioby --prefix --tail=20
kubectl -n parca get events --field-selector type=Warning
```

**Nodes with Debian, or with an Ubuntu kernel from before February 2026,** need [one setting](install.md#before-you-start) each (`FAIL  perf events` in the log). Without a login on the node:

```sh
kubectl debug node/<node> --image=busybox:1.37 --profile=sysadmin -- sh -c 'echo kernel.perf_event_paranoid=2 | tee /host/etc/sysctl.d/99-prioby.conf && sysctl -p /host/etc/sysctl.d/99-prioby.conf'
```

The collector there comes up by itself within five minutes. Nodes that your cloud replaces need the setting in their image or start script. `kubectl` leaves the pod it used: `kubectl get pods | grep node-debugger`, then delete it.

With a Parca server elsewhere, use the [Helm chart](#helm) instead of steps 2 to 4: the plain manifests expect Parca's own, in the namespace `parca`.

## 3. Check a node

```sh
kubectl -n parca exec ds/prioby -- /prioby -check -server http://parca.parca.svc.cluster.local:7070
kubectl -n parca logs ds/prioby
```

`-check` prints one line per requirement (`ok`, `warn`, `FAIL`), including `container labels: kubernetes (node …): N containers`. The log shows `probe fsync_wait attached`, `probe net_wait attached` and `CPU samples: 19 a second on each CPU`.

## 4. The Prioby page

```sh
kubectl apply -f $R/ui.yaml
kubectl -n parca rollout status deploy/prioby-ui
kubectl -n parca port-forward svc/prioby-ui 7171
```

Open http://localhost:7171 ([what it shows](ui.md)). `ui.yaml` holds the page's Deployment and Service, and a headless Service, `prioby-status`, through which the page finds the collector of each node.

Without a login the page is open to anyone who reaches it: use `port-forward`, or set one ([ui.md](ui.md#login)) with the secret `prioby-ui` (keys `user` and `password`; or `users`, `name:password` pairs separated by commas; and/or `token`):

```sh
kubectl -n parca create secret generic prioby-ui --from-literal=user=ops --from-literal=password='<a long password>'
kubectl -n parca rollout restart deploy/prioby-ui
```

## Helm

The chart installs the same objects as steps 2 to 4, in the release's namespace. Beside Parca's own manifest (step 1):

```sh
R=https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.1
helm install prioby $R/prioby-1.4.1.tgz -n parca
```

From a copy of the repository, the chart is the folder `deploy/helm/prioby`.

**With a Parca server elsewhere** the cluster has no namespace for it yet. Make one that lets the collector have its [rights](#what-the-manifest-asks-for):

```sh
R=https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.1
kubectl create namespace prioby
kubectl label namespace prioby pod-security.kubernetes.io/enforce=privileged
helm install prioby $R/prioby-1.4.1.tgz -n prioby --set parca=http://<parca-host>:7070
```

Step 3 is then `kubectl -n prioby …` with your Parca server's address after `-server`. Of step 4 you need only `rollout status` and `port-forward`, with `-n prioby`: the chart has installed the page (for its login, name the secret in the value `ui.loginSecret`). If that Parca is behind a [proxy with TLS and a token](install.md#tls-and-a-token), put the token and the proxy's CA certificate (`root.crt`) into a secret, and name it in the values:

```sh
kubectl -n prioby create secret generic prioby --from-literal=token=<the PARCA_TOKEN> --from-file=ca.crt=root.crt
helm upgrade --install prioby $R/prioby-1.4.1.tgz -n prioby --set parca=https://<PROXY_NAME>:7443,tokenSecret=prioby,caSecret=prioby
```

| Value | What it does |
|---|---|
| `parca` | the Parca server's URL (default `http://parca.parca.svc.cluster.local:7070`) |
| `args` | the collector's [flags](install.md#flags) after `-server`. Keep `-metrics :9464`: the pod's probes and the page read it |
| `tokenSecret` | a secret with the key `token`, sent as `PRIOBY_TOKEN` to a proxy in front of Parca |
| `caSecret` | a secret with the key `ca.crt`: the CA certificate of an `https://` Parca or proxy, when it is not a public one (charts after 1.3.0) |
| `ui.enabled`, `ui.loginSecret` | the page, and a secret for its login, like `prioby-ui` above |
| `image.tag`, `ui.image.tag` | default: the chart's version |
| `resources`, `ui.resources`, `nodeSelector`, `tolerations`, `affinity`, `priorityClassName` | as in any chart |

Example: `--set parca=http://parca.monitoring.svc:7070 --set 'args={-fsync,-net,-lock,-metrics,:9464}'`.

## Labels

Every profile carries `node`, `namespace`, `workload` (the pod's Deployment, StatefulSet, DaemonSet, Job or CronJob), `pod`, `container`, `container_id`, `container_image`, `region` and `zone` (from the node's `topology.kubernetes.io/` labels), and every label of the pod (`app.kubernetes.io/name` becomes `app_kubernetes_io_name`; those that differ from pod to pod, such as `pod-template-hash`, are left out). `version` comes from the pod label `app.kubernetes.io/version`. So label your pods with their build:

```yaml
metadata:
  labels:
    app.kubernetes.io/version: "1.4.2"
```

The page and the CI gate name an app by its workload and its container: `orders/app`, `billing/app`, `orders/istio-proxy`; just `shop` when both have that name. A pod of its own, or one that an operator runs, goes by its container's name.

Two Deployments that run two builds of one app are one app, so that you can compare the builds: a name's ending `-canary`, `-primary` (Flagger), `-baseline`, `-stable`, `-blue` or `-green` is left out. So is what differs from run to run in the name of a Job: the time of a CronJob's, the five random letters of one made with `generateName`.

What runs on a node outside pods, such as the kubelet, shows under its systemd service (`kubelet.service`).

## What the manifest asks for

- **Rights:** `hostPID: true`, seven capabilities (`BPF`, `PERFMON`, `SYS_PTRACE`, `SYS_RESOURCE`, `SYSLOG`, `CHECKPOINT_RESTORE`, `DAC_READ_SEARCH`) with all others dropped, no AppArmor profile, a read-only root file system. Not privileged. [SECURITY.md](../SECURITY.md) says what each is for. The namespace's Pod Security level must be `privileged`, as Parca's manifest sets it for `parca`; in another namespace: `kubectl label ns <ns> pod-security.kubernetes.io/enforce=privileged`.
- **Host paths:** `/sys/kernel/debug` and `/sys/fs/cgroup` (read-only).
- **The API:** a ClusterRole with `get` and `list` on pods and `get` on nodes. The collector asks for the pods of its own node only (`spec.nodeName`, which the manifest gives it as `NODE_NAME`; with another name it finds no pod, and says so).
- **Nodes:** every Linux node, tainted ones included.
- **Resources:** 50m CPU and 512 MiB requested, 1 GiB limit. What it uses on a node with 6 CPUs: about 4% of one core and 130 MiB (74 MiB for the process, the rest for its tables in the kernel) with four busy apps (v1.3.1; next to it v1.4.0 took no more, 2.3% and 2.6%: [overhead](numbers.md#overhead)), and about 210 MiB after 26 minutes on a host that started 18,000 programs a minute. Optional probes take more CPU, and nodes with many CPUs more CPU time and memory. The collector finds its limit by itself and holds its own heap to 3/4 of it (`memory: Go heap held to 768 MiB` in its log); if pods still restart with `OOMKilled`, raise the limit.
- **No priority class.** `priorityClassName: system-node-critical` keeps the collector from being evicted first under memory pressure, but outside `kube-system` GKE and clusters that limit the critical classes with a ResourceQuota then start no pods: add a ResourceQuota with a `scopeSelector` for that class in the namespace, or your own PriorityClass, first.
- **Two probes** of the collector's own `/status` (port 9464). Readiness: a node counts as done once the collector there has attached its probes, so an update stops at the first node where it cannot run. Liveness: a collector that no longer answers is restarted. Neither writes to Parca: a Parca outage must not restart every collector and lose the windows they keep to resend. Whether Parca can be reached shows on the page's **Health** view and in `/metrics` ([alerts](install.md#alerts)).

### AppArmor

On nodes with AppArmor (Ubuntu, Debian) a container's default profile hides the programs that run outside containers, so the manifest runs the collector without one. It uses the field `appArmorProfile`, which Kubernetes 1.30 and newer know. On 1.29 and older, take the Helm chart, which writes the annotation those versions want, or edit `prioby.yaml`: remove the line `appArmorProfile`, and add to the pod template's `metadata`:

```yaml
annotations: { container.apparmor.security.beta.kubernetes.io/prioby: unconfined }
```

## Protect Parca

Parca has no login: anything in the cluster that reaches `parca:7070` can read and write profiles. A NetworkPolicy that lets in only the collector and the page (needs a network plugin that enforces NetworkPolicy; not tested here):

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: parca-ingress, namespace: parca }
spec:
  podSelector: { matchLabels: { app.kubernetes.io/name: parca } }
  policyTypes: [Ingress]
  ingress:
    - from:
        - podSelector: { matchExpressions: [{ key: app.kubernetes.io/name, operator: In, values: [prioby, prioby-ui] }] }
      ports: [{ port: 7070 }]
```

Check the labels first: `kubectl -n parca get pods --show-labels`. Apps with an [SDK](sdk/README.md) write to Parca themselves: add their pods (and other readers) to the list.

For access from outside the cluster, put a proxy with TLS and a token in front of Parca, as for Docker ([install.md](install.md#tls-and-a-token)). The collectors and the page in the cluster reach Parca without it; to make them send the token too, create a secret and restart them ([with the chart](#helm): `tokenSecret`, and `caSecret` for a CA of your own):

```sh
kubectl -n parca create secret generic prioby --from-literal=token=<token>
kubectl -n parca rollout restart ds/prioby deploy/prioby-ui
```

## Parca's memory

Parca keeps profiles in memory and drops all of them when its block (`--storage-active-memory`, 512 MiB) is full, or its pod is replaced: [how long that lasts](install.md#parcas-memory-and-retention). A bigger block spaces the drops further apart; give the container up to four times that in RAM:

```sh
kubectl -n parca patch deployment parca --type=json -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--storage-active-memory=2147483648"}]'
```

## kind

kind's nodes are containers, so their PIDs are not the kernel's own (the same for k3d, minikube with the Docker driver, Docker in Docker). The collector sees that and translates them; `-check` shows `host PID namespace (nested, as in kind: PIDs are translated)`.

**k3d's nodes have no debugfs** (kind's do), and without it the collector stops: `FAIL  tracefs: mount the host's /sys/kernel/debug`. The manifest has that mount; it is the node where the folder is empty. Mount it in every node (`-agent-0` and so on too), again after each start of the cluster. The collector there then comes up by itself within a few minutes:

```sh
docker exec k3d-<cluster>-server-0 mount -t debugfs none /sys/kernel/debug
```

Go's gRPC and HTTP clients are not timed per call there: their HTTP requests show as network calls of the app, gRPC calls not at all. `-calls`, `-lock`, `-fileio` and `-runq` were not tried. A one-node cluster runs the control plane as pods too, so kube-apiserver, etcd and the rest are on the page.

To try a build from source, load the image into the cluster:

```sh
docker build -f collector/Dockerfile -t prioby:kind .
kind load docker-image prioby:kind
kubectl -n parca set image ds/prioby prioby=prioby:kind
```

## Not supported

GKE Autopilot, Fargate and other platforms that forbid `hostPID` or added capabilities.

## Remove

```sh
R=https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.1
kubectl delete -f $R/ui.yaml -f $R/prioby.yaml
kubectl -n parca delete secret prioby prioby-ui --ignore-not-found
```

With Helm, the second line is `helm uninstall prioby -n parca`. The last line removes a token or a login, if you set one. Parca keeps running, with the profiles already written. If you made a namespace for the chart, delete that too: `kubectl delete namespace prioby`.
