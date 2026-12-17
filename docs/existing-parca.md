# Add Prioby to a Parca you already run

If you already run a Parca server and `parca-agent` on your hosts, add only the collector, and two or three relabel rules to your agent. Do not start a second agent: one per host is enough.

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
docker run -d --name prioby --restart unless-stopped \
  --pid host --cgroupns host \
  --cap-add BPF --cap-add PERFMON --cap-add SYS_PTRACE \
  --cap-add SYS_RESOURCE --cap-add SYSLOG --cap-add CHECKPOINT_RESTORE \
  -v /sys/kernel/debug:/sys/kernel/debug \
  -v /sys/fs/cgroup:/sys/fs/cgroup:ro \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  -e NODE_NAME=<the agent's --node value> \
  prioby -server http://<parca-host>:7070 -fsync -net
```

Use the same `NODE_NAME` as the agent's `--node`, so both write the same `node` label. The image is built from this repository until it is published ([install](install.md#install-without-compose)).

Kubernetes: `kubectl apply -f deploy/kubernetes/prioby.yaml` after changing the `-server` address to your Parca Service ([kubernetes.md](kubernetes.md)).

## 3. Check

```sh
docker exec prioby /prioby -check -server http://<parca-host>:7070
```

Prioby's data appears with the first network or disk activity. Read it on the Prioby page: run `ui/` next to your Parca with `PARCA` set to it ([ui.md](ui.md#settings)).

## Storage

Prioby adds two profile types per process that waits, written every 10 seconds; the upload volume per host has not been measured. Parca keeps recent data in memory (and in object storage, if you configured it); in the lab, a Parca server limited to 4 GiB of memory dropped older data when 14 apps ran at once. Size your server for the agent's data first.
