# Add Prioby to a Parca you already run

If you already run a Parca server and `parca-agent` on your hosts, add only the collector, and two or three relabel rules to your agent. Do not start a second agent: one per host is enough.

## Versions

| | Supported | Tested |
|---|---|---|
| Parca server | v0.30.1 | v0.30.1 |
| parca-agent | v0.52.1 | v0.52.1 |

Other versions have not been tested. What Prioby relies on, so you can judge yours: the server's `POST /api/profiles/writeraw` (the collector and SDKs write there) and its query API (the page and `compare.mjs`); the agent's relabel rules with `__meta_docker_*` or Kubernetes labels (`container`, `container_id`, `version`). The collector carries its own copy of the profiler, the one parca-agent v0.52.1 uses, so it does not depend on your agent's version; a much older or newer agent may label profiles differently, which only breaks the join of CPU and waits on one filter. If you run other versions, `prioby -check` (the Parca line) tells you whether writes work; open an issue with your versions either way.

## 1. Agent labels

Add these rules to your agent's config (`--config-path`), keeping your own rules, then restart the agent. They let one filter select an app's CPU and its waits, and let the compare script join them.

Docker hosts:

```yaml
relabel_configs:
  - source_labels: [__meta_docker_container_name]
    target_label: container
  - source_labels: [__meta_docker_container_id]
    target_label: container_id
  - source_labels: [__meta_docker_container_label_org_opencontainers_image_version]
    target_label: version
```

Kubernetes: Parca's agent manifest already sets `container`; add `container_id` and `version` as in [deploy/kubernetes/parca-agent-config.yaml](../deploy/kubernetes/parca-agent-config.yaml).

The agent reads Docker labels through the Docker socket (`/var/run/docker.sock`). Recommended agent setting: `--off-cpu-threshold=0.1` ([install](install.md#agent-settings-measured)); Prioby does not need it, it only lowers the agent's own cost.

## 2. The collector

Docker, next to the agent:

```sh
docker network create prioby
docker run -d --name prioby --restart unless-stopped --network prioby \
  --pid host --cgroupns host \
  --cap-add BPF --cap-add PERFMON --cap-add SYS_PTRACE \
  --cap-add SYS_RESOURCE --cap-add SYSLOG --cap-add CHECKPOINT_RESTORE \
  -v /sys/kernel/debug:/sys/kernel/debug \
  -v /sys/fs/cgroup:/sys/fs/cgroup:ro \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  -e NODE_NAME=<the agent's --node value> \
  ghcr.io/kalyanchowdary2000/prioby:v1.1.0 -server http://<parca-host>:7070 -fsync -net -metrics :9464
```

Use the same `NODE_NAME` as the agent's `--node`, so both write the same `node` label. More on this command: [install](install.md#install-without-compose).

Kubernetes: the Helm chart, in the namespace of your choice: `helm install prioby deploy/helm/prioby -n <ns> --create-namespace --set parca=http://<your Parca Service>:7070` ([kubernetes.md](kubernetes.md#helm); the namespace needs Pod Security level `privileged`). The plain manifests in `deploy/kubernetes` assume Parca's own manifests (namespace `parca`). Hosts without Docker: the binary and a systemd unit ([systemd.md](systemd.md)).

## 3. The Prioby page

```sh
docker run -d --name prioby-ui --restart unless-stopped --network prioby -p 127.0.0.1:7171:7171 \
  -e PARCA=http://<parca-host>:7070 -e PRIOBY_STATUS=prioby:9464 \
  ghcr.io/kalyanchowdary2000/prioby-ui:v1.1.0
```

Open http://localhost:7171 ([ui.md](ui.md)). Prioby's data appears with the first network or disk activity. If it does not, `docker logs prioby` shows any start-up check that failed, and the page's **Hosts** view shows the collector's status.

## Storage

Prioby writes one series per process and destination port with activity every 10 seconds, for each kind turned on (`prioby_net`, `prioby_fsync`, the slowest call per process in `prioby_slow` (`-slow`, default 1), and with their flags `prioby_lock`, `prioby_fileio`, `prioby_runq`, `prioby_in`, `prioby_chan`, `prioby_gc`, `prioby_calls`), plus the SDKs' types. Measured on a busy lab host: about 1.2 KB per series and 15 KB/s (1.25 GB a day) for the collector, about a third of the stock agent's ([install](install.md#upload-volume-per-host)). Without persistence Parca keeps one block in memory and drops it whole when full ([install](install.md#parcas-memory-and-retention)). Size your server for the agent's data first.
