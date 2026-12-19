# Prioby documentation

**Start here**

1. [Is my system supported?](support.md): hosts, kernels, platforms, and what you get per language
2. [Quick start in 5 minutes](quickstart.md): Prioby, a Parca server and a demo shop with known slow functions
3. [How to use Prioby](how-to-use.md): the whole guide in one place: Docker, Kubernetes, plain hosts, when you need an SDK, the page, CI
4. [The Prioby page](ui.md): apps, a function's call paths and history, Explore with flame graphs, compare, SDK data, hosts

**Install**

- [Install with Docker](install.md): one command, settings, flags, install without Compose
- [Install on Kubernetes](kubernetes.md): manifests or the Helm chart
- [Install without Docker (systemd)](systemd.md)
- [Add Prioby to a Parca you already run](existing-parca.md)
- [Upgrade and remove](upgrade.md)

**Use**

- [Understanding the numbers](numbers.md): profile types, exact vs sampled, what a call is, memory
- [Compare two deploys](compare.md): before and after per function, and a CI/CD gate with a pull request comment
- [The page's HTTP API](api.md): every endpoint, pprof downloads, Prometheus metrics and an alert rule
- [SDKs](sdk/README.md): async waits and memory for Node.js, Bun, Python, Ruby, Java, .NET
- [Troubleshooting](troubleshooting.md)
- [Alerts on the collector](install.md#alerts)

**Background**

- [Security](../SECURITY.md): what the collector can access and what it sends
- [How the collector works](architecture.html) (download and open in a browser; GitHub shows its source)
- [Measured results, compared with other tools](../README.md#compared-with-other-tools) and the evidence behind them ([NOTES](project/NOTES.md))
- [What is still open before release](project/release-readiness.md)
- [End-to-end test](../tests/e2e/README.md): the scenarios and how to run them
- Project records: [plan](project/plan.md), [implementation log](project/IMPLEMENTATION.md)
