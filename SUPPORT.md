# Getting help

- **Question or problem:** open an issue (Issues → New issue → "Bug report", or "Feature request" for an idea). Search the existing issues first.
- **Security problem:** do not open an issue. Follow [SECURITY.md](SECURITY.md).
- **Install and settings:** [docs/install.md](docs/install.md). **SDKs:** [docs/sdk/](docs/sdk/README.md).

## What to put in a bug report

Most problems depend on the host, so please include all of this:

```sh
docker compose ps                                              # which containers run, and their health
docker compose logs --tail 50 prioby                           # the collector's log
docker compose run --rm prioby -check -server http://parca:7070   # what the host has and what is missing (your PARCA address if it is not on this host)
uname -r                                                       # kernel version (5.10 or newer is needed)
uname -m                                                       # x86_64 or aarch64
ls /sys/kernel/btf/vmlinux                                     # BTF: must exist
```

Run them in the folder with your `compose.yml`. Without Docker: `prioby -check -server <your Parca>` and `journalctl -u prioby -n 50`; on Kubernetes: `kubectl -n parca logs ds/prioby --tail 50`.

Also say:

- what you ran (the command, and any settings such as `PARCA` or `PRIOBY_CALLS`),
- what you expected and what happened,
- the language and runtime version of the app you profile, and whether it runs in a container,
- the Prioby version (`docker compose exec prioby /prioby -version`, and the commit if you built it yourself).

Remove anything private (host names, function names you cannot share) before you post.
