# Upgrade and remove

## Versions

`prioby -version` prints the collector's version; the image carries it as the label `org.opencontainers.image.version`, with the git commit in `org.opencontainers.image.revision`. Changes per version: [CHANGELOG.md](../CHANGELOG.md).

Tested together: Parca server v0.30.1, parca-agent v0.52.1. Other versions have not been tested.

## Upgrade

An upgrade does not change data already in Parca. Read the CHANGELOG for renamed labels or profile types before you upgrade.

Compose:

```sh
git pull
docker compose -f deploy/compose.yml up -d --build
```

Kubernetes: change `image:` in `deploy/kubernetes/prioby.yaml`, then `kubectl apply -f deploy/kubernetes/prioby.yaml`. The DaemonSet replaces one node's pod after the other.

During the restart (a few seconds) waits are not recorded. Data the old collector had not sent yet is lost with it; data written already stays in Parca.

## Roll back

Compose: `git checkout <previous tag>` and `docker compose -f deploy/compose.yml up -d --build`. Kubernetes: set the previous image and apply.

## Remove

Compose (keeps your Parca server and its data, unless you started it with `--profile parca`):

```sh
docker compose -f deploy/compose.yml --profile parca down
```

Only the collector, leaving the agent: `docker compose -f deploy/compose.yml rm -sf prioby`, or `docker rm -f prioby` without Compose.

Kubernetes: `kubectl delete -f deploy/kubernetes/prioby.yaml`. Parca and its agent keep running.

Nothing is left on the host: the collector writes no files, and its eBPF programs are removed when it stops. Profiles already written stay in Parca until its retention removes them.

## SDKs

Remove the activation line (or unset `PRIOBY_SDK_ENABLED`) and restart the app. With the variable unset an SDK does nothing.
