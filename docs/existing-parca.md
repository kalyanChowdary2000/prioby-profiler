# Add Prioby to a Parca you already run

Prioby needs the Parca server only. Send the collectors to it, and keep your Parca agents or stop them, host by host. On Debian, and on Ubuntu with a kernel from before February 2026, make [one setting](install.md#before-you-start) first, also where a Parca agent works already.

## Hosts without a Parca agent

Install as for any Parca server, with its address in `.env`:

```sh
mkdir prioby && cd prioby
curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.1/compose.yml
echo PARCA=10.0.0.5:7070 > .env
docker compose up -d
```

TLS, a token or a CA of your own: [settings](install.md#settings). Kubernetes: the [Helm chart](kubernetes.md#helm) with `--set parca=http://<your Parca Service>:7070`. No Docker: [systemd](systemd.md).

## Hosts that run a Parca agent

The same four lines. While a Parca agent runs on the host (a process named `parca-agent` that has the right to sample the CPU), the collector takes no CPU samples of its own (`-cpu auto`), so nothing is counted twice, and the page shows the agent's. The collector looks every 10 seconds: stop the agent, and it takes over by itself. In those seconds the CPU time can be counted twice or be missing. To see which of the two samples the CPU:

```sh
docker compose logs prioby | grep 'CPU samples'
```

`left to the stock parca-agent that runs on this host` or `19 a second on each CPU`; the last line counts.

**Do you still need the agent?** Not for Prioby. It runs privileged and samples the same CPU. Keep it for what you use in Parca itself, such as its off-CPU profiles.

### 1. Labels of the agent

The agent's profiles and the collector's join by their labels. Add these rules to the agent's configuration (`--config-path`) beside your own, and restart the agent:

```yaml
relabel_configs:
  - source_labels: [__meta_docker_container_name]
    target_label: container
  - source_labels: [__meta_docker_container_id]
    target_label: container_id
  - source_labels: [__meta_docker_container_label_org_opencontainers_image_version]
    target_label: version
```

The release has them as a file, `parca-agent.yaml`, with `pid` and `executable` as well. The agent reads the Docker labels through `/var/run/docker.sock`.

### 2. Settings of the collector

Lines for `.env`, each only if it applies:

| Setting | When |
|---|---|
| `NODE_NAME=<the agent's --node>` | the agent has a `--node` of its own. Both must write the same `node` label, or one host shows as two half-empty ones. `docker compose run --rm prioby -check -server http://<parca>` compares them |
| `OFF_CPU=<its --off-cpu-threshold>` | the agent records off-CPU time with another share than 0.1: the page scales its samples with it |
| `PRIOBY_RUBY_CPU=true` | you have Ruby or Bun apps: this agent names none of their functions, so the collector samples their CPU as well |

### Kubernetes

Parca's agent manifest already sets `namespace`, `pod` and `container`. The rules for `container_id`, `version` and `workload` (the Deployment, StatefulSet, DaemonSet or Job, which the page names an app by) come with this file, which replaces the agent's ConfigMap (merge it by hand if you changed yours):

```sh
R=https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.1
kubectl apply -f $R/parca-agent-config.yaml
kubectl -n parca rollout restart daemonset/parca-agent
```

In kind, the agent also needs the flag `--pid-namespace-translation-mode=auto`.

## Versions

Tested with Parca server v0.30.1 and parca-agent v0.52.1; other versions have not been tested. What Prioby relies on, so that you can judge yours:

- **The server:** `POST /api/profiles/writeraw` (the collector and the SDKs write there) and its query API (the page and `compare.mjs`). The line `Parca server` of `prioby -check` tells whether writes work.
- **The agent, if you keep one:** its relabel rules with `__meta_docker_*` or Kubernetes labels. The collector carries its own copy of the profiler, so it does not depend on the agent's version.

## Storage

The collector writes one series per kind, program in a container, and port with activity, every 10 seconds ([volume](install.md#upload-volume-per-host)); the SDKs add theirs. How long Parca keeps them depends on how your server stores data; without persistence it is one block in memory that is dropped whole when full ([memory and retention](install.md#parcas-memory-and-retention)).
