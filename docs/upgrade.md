# Upgrade and remove

## Versions

`prioby -version` prints the collector's version; the image carries it as the label `org.opencontainers.image.version`, with the git commit in `org.opencontainers.image.revision`. Changes per version: [CHANGELOG.md](../CHANGELOG.md).

Tested together: Parca server v0.30.1, parca-agent v0.52.1. Other versions have not been tested.

## Upgrade

An upgrade does not change data already in Parca. Read the CHANGELOG for renamed labels or profile types before you upgrade.

**From a build before 0.1.0:** the profile types were renamed `fireweave_net` → `prioby_net`, `fireweave_fsync` → `prioby_fsync`, `fireweave_ping` → `prioby_ping`. Data written before the upgrade stays under the old names in Parca; pick the old type in Parca's page to see it. Saved Parca links and alerts that name the old types need the new names.

Compose:

```sh
git pull   # or download the new version's compose.yml (install.md); its image tags name the version
docker compose -f deploy/compose.yml up -d
```

Kubernetes: change `image:` in `deploy/kubernetes/prioby.yaml`, then `kubectl apply -f deploy/kubernetes/prioby.yaml`. The DaemonSet replaces one node's pod after the other.

During the restart (a few seconds) waits are not recorded. Data the old collector had not sent yet is lost with it; data written already stays in Parca.

## Roll back

Compose: `git checkout <previous tag>` (or that tag's compose.yml) and `docker compose -f deploy/compose.yml up -d`. Kubernetes: set the previous image and apply.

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
