# Install without Docker (systemd)

For hosts whose apps run as systemd services, without Docker or Kubernetes. The collector is one static binary (no libraries) and does the whole job: CPU, database, network and disk waits of every process on the host. It needs Linux 5.10 or newer with BTF, on Debian and older Ubuntu kernels [one setting](install.md#before-you-start), and a Parca server that it can reach.

**Status:** the unit is started in CI on GitHub's Ubuntu 22.04 and 24.04 runners, where it attaches its probes ([support](support.md#where-it-is-tested)). Not yet run on a long-lived server.

## Install

```sh
A=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')
for f in prioby-linux-$A prioby.service SHA256SUMS; do curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.5.0/$f; done
sha256sum --ignore-missing -c SHA256SUMS
sudo install -m 0755 prioby-linux-$A /usr/local/bin/prioby
sudo install -m 0644 prioby.service /etc/systemd/system/prioby.service
sudo install -m 0600 /dev/null /etc/default/prioby
echo 'PARCA_URL=http://<parca-host>:7070' | sudo tee /etc/default/prioby
sudo systemctl daemon-reload && sudo systemctl enable --now prioby
```

`sha256sum` must say `OK` for both files. It shows that the download is complete; the list comes from the same release, so it does not prove who built it. In releases after v1.3.0 the list is signed, which does: [check the signature](install.md#check-a-signature). The licenses of what is in the binary are in `licenses.tar.gz` there. To build it yourself: `docker buildx build --target binary --output dist -f collector/Dockerfile .` on any machine with Docker gives `dist/prioby`.

## Check

```sh
sudo systemd-run -qP -p EnvironmentFile=/etc/default/prioby -p "$(grep '^CapabilityBoundingSet=' /etc/systemd/system/prioby.service)" /usr/local/bin/prioby -check -server '${PARCA_URL}' '$PRIOBY_FLAGS'
sudo journalctl -u prioby -n 50
```

The first command runs `prioby -check` with the rights of the service and your settings from `/etc/default/prioby`: the address, the flags, a token, a CA. It prints one line per requirement: `ok`, `warn` (what you will miss, and the fix) or `FAIL`. The log shows `probe fsync_wait attached`, `probe net_wait attached` and `CPU samples: 19 a second on each CPU`, then `flushed N series` every 10 s.

## What you see

Each service is an app on the Prioby page, under its unit's name: `shop.service`. What a user started by hand is `user-1000.slice` (user 1000). So `shop.service` is also the name for filters and for `compare.mjs --container shop.service`. Services have no `version` label: to compare two builds, compare the time before a deploy with the time after it ([compare.md](compare.md)).

## The Prioby page

Run it on one machine that reaches Parca. With Docker:

```sh
docker run -d --name prioby-ui --restart unless-stopped -p 127.0.0.1:7171:7171 \
  --read-only --security-opt no-new-privileges --cap-drop ALL \
  -e PARCA=http://<parca-host>:7070 ghcr.io/kalyanchowdary2000/prioby-ui:v1.5.0
```

Without Docker, from a copy of the repository, with Node.js 20.3 or newer and nothing to install: `PARCA=http://<parca-host>:7070 node ui/server.mjs`. Started like this it listens on every address of the machine: give it a [login](ui.md#login) or close port 7171 in the firewall.

Open http://localhost:7171. To show each collector's own status there too, let the page reach it: in `/etc/default/prioby` set `PRIOBY_FLAGS="-metrics <this host's private address>:9464"` (the last `-metrics` wins), and give the page `PRIOBY_STATUS=<address>:9464`, comma-separated for several hosts. That port has no login ([what it tells](../SECURITY.md#the-collectors-status-port-and-the-prioby-page)).

## Settings

In `/etc/default/prioby`, then `sudo systemctl restart prioby`:

| Setting | Default | What it does |
|---|---|---|
| `PARCA_URL` | `http://localhost:7070` | the Parca server (`-server`) |
| `PRIOBY_FLAGS` | none | more flags, for example `-lock -in` or `-calls main.scoreOrders` ([flags](install.md#flags)) |
| `PRIOBY_TOKEN` | none | bearer token for a proxy in front of Parca |
| `NODE_NAME` | the host name | `node` label |
| `SSL_CERT_FILE` | the system's CAs | your CA for an `https://` Parca |

The unit always passes `-fsync -net -metrics 127.0.0.1:9464`: `/metrics` and `/status` answer on this host only.

## What the unit may do

It runs as root, with seven capabilities and no others (`BPF`, `PERFMON`, `SYS_PTRACE`, `SYS_RESOURCE`, `SYSLOG`, `CHECKPOINT_RESTORE`, `DAC_READ_SEARCH`; [SECURITY.md](../SECURITY.md) says what each is for). The file system is read-only to it, except `/sys` and `/proc` (`ProtectSystem=strict`, `ProtectHome=read-only`), and it cannot gain rights (`NoNewPrivileges`). `/etc/default/prioby` is readable by root only, because it can hold the token.

## Upgrade and remove

Upgrade: [these commands](upgrade.md#systemd). They leave your settings in `/etc/default/prioby` as they are; those of a new [install](#install) would empty that file.

Remove:

```sh
sudo systemctl disable --now prioby
sudo rm /etc/systemd/system/prioby.service /usr/local/bin/prioby /etc/default/prioby
```
