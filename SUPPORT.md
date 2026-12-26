# Getting help

- **Question or problem:** open an issue (Issues → New issue → "Bug report", or "Feature request" for an idea). Search the existing issues first.
- **Security problem:** do not open an issue. Follow [SECURITY.md](SECURITY.md).
- **Install and settings:** [docs/install.md](docs/install.md). **SDKs:** [docs/sdk/](docs/sdk/README.md).

## What to put in a bug report

Most problems depend on the host, so please include all of this:

```sh
docker compose ps
docker compose logs --tail 50 prioby
docker compose run --rm prioby -check -server http://parca:7070
uname -rm
ls /sys/kernel/btf/vmlinux
```

Run them in the folder with your `compose.yml`. The third asks the host what Prioby needs and what is missing; write your own Parca server's address if it is not on this host. `uname` prints the kernel's version (5.10 or newer is needed) and the processor. Without Docker: the two commands of [Check](docs/systemd.md#check); on Kubernetes: `kubectl -n parca logs ds/prioby --tail 50`.

Also say:

- what you ran (the command, and any settings such as `PARCA` or `PRIOBY_CALLS`),
- what you expected and what happened,
- the language and runtime version of the app you profile, and whether it runs in a container,
- the Prioby version (`docker compose exec prioby /prioby -version`, and the commit if you built it yourself).

Remove anything private (host names, function names you cannot share) before you post.
