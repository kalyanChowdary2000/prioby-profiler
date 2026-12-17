# Getting help

- **Question or problem:** open an issue (Issues → New issue → "Bug report", or "Feature request" for an idea). Search the existing issues first.
- **Security problem:** do not open an issue. Follow [SECURITY.md](SECURITY.md).
- **Install and settings:** [docs/install.md](docs/install.md). **SDKs:** [docs/sdk/](docs/sdk/README.md).

## What to put in a bug report

Most problems depend on the host, so please include all of this:

```sh
docker compose -f deploy/compose.yml ps                         # which containers run, and their health
docker logs prioby-prioby-1 2>&1 | tail -50                    # the collector's log
docker logs prioby-parca-agent-1 2>&1 | tail -50               # the stock agent's log
uname -r                                                       # kernel version (5.10 or newer is needed)
uname -m                                                       # x86_64 or aarch64
ls /sys/kernel/btf/vmlinux                                     # BTF: must exist
```

The container names above are the ones `deploy/compose.yml` creates; `docker compose -f deploy/compose.yml ps` shows yours.

If your version has it, `prioby -check` prints a report of the host (kernel, BTF, capabilities). Paste its output too.

Also say:

- what you ran (the command, and any settings such as `PARCA` or `PRIOBY_CALLS`),
- what you expected and what happened,
- the language and runtime version of the app you profile, and whether it runs in a container,
- the Prioby version (`docker compose -f deploy/compose.yml exec prioby /prioby -version`, and the commit if you built it yourself).

Remove anything private (host names, function names you cannot share) before you post.
