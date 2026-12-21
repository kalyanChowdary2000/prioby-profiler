# Upgrade and remove

## Versions

`prioby -version` prints the collector's version; the image carries it as the label `org.opencontainers.image.version`, with the git commit in `org.opencontainers.image.revision`. Changes per version: [CHANGELOG.md](../CHANGELOG.md).

Tested together: Parca server v0.30.1, parca-agent v0.52.1. Other versions have not been tested ([existing-parca.md](existing-parca.md#versions)). The SDKs carry the release's version from v1.1.0 on (they were 0.1.0 in v1.0.0).

**Breaking in v1.1.0** (from v1.0.0):

- Take the new release's `compose.yml` together with its image: its new flags stop a v1.0.0 image at start. On Kubernetes, re-apply `prioby.yaml` (its liveness probe no longer writes to Parca).
- Network data written by v1.0.0 has no `proto` label, so the page and `compare.mjs` do not read it like v1.1.0's (Explore still shows it under `prioby_net`): do not gate a build recorded by v1.0.0 against one recorded by v1.1.0.
- `prioby_slow` keeps the slowest call per process and window (was 5); `PRIOBY_SLOW=5` (`-slow 5`) brings back the old count.
- Python and Ruby SDKs send memory only with `PRIOBY_MEMORY=1`, as `window_inuse_space` (was `inuse_space`): saved queries and alerts on `prioby_memory:inuse_space` need the new type.

## Upgrade

An upgrade does not change data already in Parca. Read the CHANGELOG for renamed labels or profile types before you upgrade.

**From a build before 0.1.0:** the profile types were renamed `fireweave_net` → `prioby_net`, `fireweave_fsync` → `prioby_fsync`, `fireweave_ping` → `prioby_ping`. Data written before the upgrade stays under the old names in Parca; pick the old type in Parca's page to see it. Saved Parca links and alerts that name the old types need the new names.

Compose:

```sh
git pull   # or download the new version's compose.yml (install.md); its image tags name the version
docker compose -f deploy/compose.yml up -d
```

Kubernetes: change `image:` in `deploy/kubernetes/prioby.yaml` (or take the new release's file), then `kubectl apply -f deploy/kubernetes/prioby.yaml`. Helm: `helm upgrade prioby <the new chart> -n parca`. The DaemonSet replaces one node's pod after the other.

systemd: replace `/usr/local/bin/prioby` with the new release's binary, then `sudo systemctl restart prioby` ([systemd.md](systemd.md)).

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
