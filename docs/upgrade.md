# Upgrade and remove

`prioby -version` prints the collector's version, and the page's **Health** view shows it for each host. What changed: [CHANGELOG.md](../CHANGELOG.md). Data already in Parca stays as it is.

**Compare** on the page and `compare.mjs` give no verdict on two sides that two versions of Prioby measured: after an upgrade, compare two sides from after it ([compare.md](compare.md#when-it-could-not-compare)).

On Debian, and on Ubuntu with a kernel from before February 2026, make [one setting](install.md#before-you-start) first: without it the collector does not start, on Docker, Kubernetes and systemd alike.

## From v1.3.0 or newer, with Compose

In the folder of your install, take the new file and start it:

```sh
curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.1/compose.yml
docker compose up -d
```

If you use `compose.parca-secure.yml`, download that and `parca-proxy.Caddyfile` again too. Your settings are in `.env` and stay. A change you made in `compose.yml` itself, such as taking out the line of the Docker socket, goes with the old file: make it again before you start the new one.

This replaces the collector and the page. The Parca server started here keeps running, with its profiles, as long as its part of the file is the same as before; if it changed, Compose starts a new one, and the profiles that the old one kept in memory are gone.

The old collector writes its current window before it stops (about a second, about 10 when Parca is slow). During the restart nothing is recorded: about two seconds, or about ten when you come from v1.3.0 or older, whose page is slow to stop. Windows that it kept because Parca was away are lost if Parca still does not answer then.

Installed with `docker run`: `docker stop prioby && docker rm -f prioby prioby-ui`, then the two `docker run` commands of [the guide](install.md#install-without-compose) again, with your settings.

## From v1.2.1 or older, with Compose

The Parca agent is no longer part of the install: the collector samples the CPU itself. Three things to do, in the folder of your install:

**1. Move your settings into `.env`.** What you gave in front of the command, or as `--profile parca`, becomes a line in the file `.env` beside `compose.yml`, where every later command finds it:

| Before | Line in `.env` |
|---|---|
| `docker compose --profile parca up -d` | `COMPOSE_PROFILES=parca` |
| `PARCA=10.0.0.5:7070 docker compose up -d` | `PARCA=10.0.0.5:7070` |
| `PRIOBY_LOCK=true`, `UI_USER=ops`, `PARCA_MEMORY=…`, … | the same |
| `NODE_NAME=$(hostname)` | none: that is the default now |
| `PARCA_BIND=<address>`, to open the page to others | `UI_BIND=<address>`; `PARCA_BIND` opens only Parca |
| `PARCA_INSECURE`, `PARCA_SKIP_VERIFY` | none: they were the agent's. A CA of your own is `PARCA_CA=./root.crt` |
| `PARCA_TOKEN=… PROXY_NAME=… docker compose -f compose.yml -f compose.parca-secure.yml --profile parca …` | `PARCA_TOKEN=…`, `PROXY_NAME=…`, `COMPOSE_PROFILES=parca`, `COMPOSE_FILE=compose.yml:compose.parca-secure.yml` |

If you no longer know them, `docker inspect prioby-prioby-1 prioby-ui-1 --format '{{.Config.Cmd}} {{.Config.Env}}'` shows what the running containers got.

**2. Take the new file and start it.** If you use `compose.parca-secure.yml`, download that and `parca-proxy.Caddyfile` again too.

```sh
curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.1/compose.yml
docker compose up -d --remove-orphans
```

`--remove-orphans` stops the agent of the old install. As long as it runs, the collector leaves the CPU to it and nothing is counted twice. (An agent that you run outside this Compose project stays: [existing-parca.md](existing-parca.md).) The Parca server started here is replaced as well, and loses the profiles it kept in memory, unless it stores them on a volume.

**3. Delete `parca.yaml` and `parca-agent.yaml`.** Nothing reads them any more. If your `parca.yaml` has `scrape_configs`, keep it: [Go's own profiles](install.md#gos-own-profiles-pprof) says how Parca gets it now.

What looks different afterwards:

- **The host has its own name.** The label `node` was `docker-host` unless you set `NODE_NAME`; now it is the host's name. Older data stays under the old one. `NODE_NAME=docker-host` in `.env` keeps it.
- **Services outside containers are apps too,** such as `shop.service`.
- **The page listens on `UI_BIND`,** 127.0.0.1 by default, whatever `PARCA_BIND` says.
- **The label `pid` is gone,** and `comm` is the process's name, no longer that of the thread that waited. Saved queries that use them find no newer data.

## Kubernetes

```sh
R=https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.1
kubectl apply -f $R/prioby.yaml -f $R/ui.yaml
```

With Helm, the second line is `helm upgrade prioby $R/prioby-1.4.1.tgz -n parca`.

**From v1.2.1 or older,** also stop the Parca agent, if you ran it for Prioby only: `kubectl -n parca delete daemonset/parca-agent`.

**A Parca agent that you keep** needs the new [`parca-agent-config.yaml`](existing-parca.md#kubernetes) and a restart, also when you come from v1.3.0: with the old one, the page goes on naming apps by their container alone. All workloads whose container is called `app` stay one app then, and the compare gate finds nothing under `orders/app`.

`kubectl apply` puts everything back to what the files say. If you changed something, such as the collector's flags or its memory limit, in the files or with `kubectl`, make the same change in the new files first. `helm upgrade` keeps the values you gave to Helm; if you add one with `--set` or `-f`, name all of yours again.

One node's collector is replaced after the other; `kubectl -n parca rollout status ds/prioby --timeout=5m` tells when all are. If one does not start, the update stops at that node, and [its log says why](kubernetes.md#2-the-collector). Each takes over the CPU samples some seconds after the agent on its node has stopped. On Kubernetes 1.29 and older, read [AppArmor](kubernetes.md#apparmor) first.

## systemd

```sh
A=$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')
for f in prioby-linux-$A prioby.service SHA256SUMS; do curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.1/$f; done
sha256sum --ignore-missing -c SHA256SUMS
sudo install -m 0755 prioby-linux-$A /usr/local/bin/prioby
sudo install -m 0644 prioby.service /etc/systemd/system/prioby.service
sudo systemctl daemon-reload && sudo systemctl restart prioby
```

Your settings in `/etc/default/prioby` stay. (The commands of a new install would empty that file.)

If a Parca agent ran beside it for Prioby only, stop it: `sudo systemctl disable --now parca-agent` (or whatever its unit is called).

## Roll back

Take the files of the version you had, and start them: the same commands with that version in the address. Your settings stay. v1.2.1 and older need three files with Compose:

```sh
V=v1.2.1
for f in compose.yml parca-agent.yaml parca.yaml; do curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/$V/$f; done
docker compose up -d
```

The old file reads the same `.env`. Two settings mean something else there: without `NODE_NAME` the host is `docker-host` again, and the page listens on `PARCA_BIND`. Kubernetes: `kubectl apply` that release's `prioby.yaml` and `ui.yaml`, or `helm rollback prioby -n parca`. systemd: install that release's binary and unit, then restart. On both, start the Parca agent again too: v1.2.1 and older take no CPU samples themselves ([how it was installed](https://github.com/kalyanChowdary2000/prioby-profiler/blob/v1.2.1/docs/kubernetes.md#1-parca-server-and-agent)). With Compose the old file starts it.

## Remove

- **Compose:** `docker compose down` in the folder of the install. With `COMPOSE_PROFILES=parca` this removes the Parca server and its profiles too; `docker compose down -v` also removes the volumes of `compose.parca-secure.yml`.
- **Kubernetes:** [kubernetes.md](kubernetes.md#remove). Parca keeps running.
- **systemd:** [systemd.md](systemd.md#upgrade-and-remove).

Nothing else is left on the host but the images: the collector writes no files, and its eBPF programs are gone when it stops. `docker compose down --rmi all` removes the images too. Profiles already written stay in a Parca server of your own. If you made the [setting for Debian or Ubuntu](install.md#before-you-start), take it back: `sudo rm /etc/sysctl.d/99-prioby.conf`; the old value is back after the next start of the host.

An SDK is switched off by unsetting `PRIOBY_SDK_ENABLED` and restarting the app; to remove it, take out the line that loads it.
