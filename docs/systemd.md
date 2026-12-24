# Install without Docker (systemd)

For hosts that run services under systemd and have no Docker or Kubernetes. The collector is one static binary (no libraries); the stock `parca-agent` runs beside it, installed as Parca documents it, with the relabel rules of [existing-parca.md](existing-parca.md#1-agent-labels).

**Status:** the unit is started in CI on GitHub's Ubuntu 22.04 and 24.04 runners, where it attaches its probes ([support](support.md#where-it-is-tested)). Not yet run on a long-lived server.

## Install

From a release's assets (`prioby-linux-amd64` or `prioby-linux-arm64`, `prioby.service`, `SHA256SUMS`):

```sh
A=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')
for f in prioby-linux-$A prioby.service SHA256SUMS; do curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.2.1/$f; done
sha256sum --ignore-missing -c SHA256SUMS
sudo install -m 0755 prioby-linux-$A /usr/local/bin/prioby
sudo install -m 0644 prioby.service /etc/systemd/system/prioby.service
echo 'PARCA_URL=http://<parca-host>:7070' | sudo tee /etc/default/prioby
sudo systemctl daemon-reload && sudo systemctl enable --now prioby
```

Build the binary from source instead: `docker buildx build --target binary --output dist -f collector/Dockerfile .` (any machine with Docker) gives `dist/prioby`.

## Settings

In `/etc/default/prioby` (then `sudo systemctl restart prioby`):

| Setting | Default | What it does |
|---|---|---|
| `PARCA_URL` | `http://localhost:7070` | the Parca server (`-server`) |
| `PRIOBY_FLAGS` | none | more flags, for example `-lock -in` or `-calls main.scoreOrders` ([flags](install.md#flags)) |
| `PRIOBY_TOKEN` | none | bearer token for a proxy in front of Parca |
| `NODE_NAME` | the host name | `node` label; use the agent's `--node` value |
| `SSL_CERT_FILE` | the system's CAs | your CA for an `https://` Parca |

The unit always passes `-fsync -net -metrics 127.0.0.1:9464`: `/metrics` and `/status` answer on this host only. To let the Prioby page or Prometheus read them, set `PRIOBY_FLAGS="-metrics <this host's private address>:9464"` (the last `-metrics` wins) and add `<address>:9464` to the page's `PRIOBY_STATUS` (comma-separated).

## Check

```sh
sudo /usr/local/bin/prioby -check -server http://<parca-host>:7070
journalctl -u prioby -n 50     # probe fsync_wait attached, probe net_wait attached, then flushed … every 10 s
curl -s 127.0.0.1:9464/status
```

## What the unit asks for

It runs as root with only the collector's six capabilities (`BPF`, `PERFMON`, `SYS_PTRACE`, `SYS_RESOURCE`, `SYSLOG`, `CHECKPOINT_RESTORE`; [SECURITY.md](../SECURITY.md)) plus `DAC_READ_SEARCH`, to read other users' binaries and libraries as a container can. The file system is read-only to it (`ProtectSystem=strict`; `/sys` and `/proc` stay as they are). Container names come from the Docker socket if there is one; without it profiles carry `container_id` only.

## Upgrade and remove

Upgrade: install the new release's binary over `/usr/local/bin/prioby`, then `sudo systemctl restart prioby`.

Remove: `sudo systemctl disable --now prioby && sudo rm /etc/systemd/system/prioby.service /usr/local/bin/prioby /etc/default/prioby`.
