# Prioby documentation

**Start here**

1. [Overview](overview.md): how it works, in one picture, and what it cannot do
2. [Is my system supported?](support.md): hosts, kernels, platforms, and what you get per language
3. [Quick start in 5 minutes](quickstart.md): Prioby, a Parca server and a demo shop with known slow functions
4. [How to use Prioby](how-to-use.md): the whole guide in one place: Docker, Kubernetes, when you need an SDK, the page, CI
5. [The Prioby page](ui.md): apps, a function's call paths and history, Explore with flame graphs, compare, SDK data, Health

**Install**

- [Install with Docker](install.md): one file, settings, flags, install without Compose
- [Install on Kubernetes](kubernetes.md): manifests or the Helm chart
- [Install without Docker (systemd)](systemd.md)
- [Add Prioby to a Parca you already run](existing-parca.md)
- [Upgrade and remove](upgrade.md)

**Use**

- [Understanding the numbers](numbers.md): what is exact, what is an estimate, what is not timed, what it costs
- [Compare two deploys](compare.md): before and after per function, and a CI/CD gate with a pull request comment
- [The page's HTTP API](api.md): every endpoint, pprof downloads, Prometheus metrics and an alert rule
- [SDKs](sdk/README.md): async waits and memory for Node.js, Bun, Python, Ruby, Java, .NET
- [Troubleshooting](troubleshooting.md)
- [Alerts on the collector](install.md#alerts)

**Background**

- [Security](../SECURITY.md): what the collector can access and what it sends
- [Compared with other tools](overview.md#compared-with-other-tools)
- [What is still open](project/gaps.md)
- [End-to-end test](../tests/e2e/README.md): the scenarios and how to run them
- [Raw results](../lab/tool-matrix/results/README.md): the files behind the main numbers in these pages
- Project records, not kept up to date: [plan](project/plan.md), [implementation log](project/IMPLEMENTATION.md), [measurements](project/NOTES.md), [release readiness](project/release-readiness.md), [plan of the page](project/ui-plan.md), [picture of the first collector](architecture.html)
