# Compare two deploys

Did the new build make anything slower? `tools/compare/compare.mjs` compares one app before and after a change, function by function, and gives one of three answers:

| Answer | Exit code | What it means |
|---|---|---|
| `shop did not get slower` | 0 | Its functions were judged, and none got more than 25% slower for the same work. |
| `shop got slower` | 1 | These functions did: how much, where they are in the code, and what to look at next. |
| `could not compare` | 2 | No verdict, and the reason. Missing data never reads as "not slower". |

It reads your Parca server. It needs Node 20.3 or newer and no packages, and it is one file that you can copy anywhere:

```sh
curl -O https://raw.githubusercontent.com/kalyanChowdary2000/prioby-profiler/main/tools/compare/compare.mjs
```

**Compare** on the Prioby page runs the same code and gives the same answer. It also finds an app's restarts by itself, so it needs no version label ([ui.md](ui.md#compare)).

## 1. Try it on a running app

This needs no setup. Compare an app with itself: the last half hour with the half hour before it.

```sh
node compare.mjs --parca http://<parca>:7070 --container shop --a 60m/30m --b 30m/now
```

`--container` is the app's name in the page's Apps list. `shop did not get slower (9 functions judged)` means that the app has enough traffic for a gate: 9 of its functions could be judged. `could not compare` says what is missing ([what to do](#when-it-could-not-compare)).

The Parca of `compose.yml` answers only on its own host. There, without Node, in the folder with `compare.mjs`:

```sh
docker run --rm -u "$(id -u):$(id -g)" --network prioby_default -v "$PWD:/w" -w /w node:24-slim node compare.mjs --parca http://parca:7070 --container shop --a 60m/30m --b 30m/now
```

From another computer, `ssh -L 7070:localhost:7070 <server>` first, then `--parca http://localhost:7070`.

## 2. Label your builds

Give each build a version label, then deploy as usual:

- **Docker:** the image label `org.opencontainers.image.version` (in your Dockerfile: `LABEL org.opencontainers.image.version="1.4.2"`, or `docker run --label org.opencontainers.image.version=1.4.2`). An image without it inherits its base image's value (for example `24.04`), so set it.
- **Kubernetes:** the pod label `app.kubernetes.io/version: "1.4.2"`.
- **SDK data** uses the same container, so it needs nothing more. `PRIOBY_VERSION` also sets the SDK's own `version` label.

The collector writes them as the `version` label. A Parca agent of your own needs the relabel rules in [deploy/parca-agent.yaml](../deploy/parca-agent.yaml) for it ([existing-parca.md](existing-parca.md)).

## 3. Compare two builds

```sh
node compare.mjs --parca http://<parca>:7070 --container shop --a version=1.4.1 --b version=1.4.2 --since 6h
```

A side is all the time that its build ran within `--since`, in all of its containers. The report says from when to when that was. A Kubernetes StatefulSet's pods keep their names from build to build, and an SDK's data names only the pod: with an SDK there, a side is the latest time in which its pods ran no other build.

| Option | Meaning |
|---|---|
| `--container` | the app's name in the page's Apps list: the whole name (`shop` is not `shop-worker`), or a regular expression for it that takes several (replicas: `'shop-.*'`). In Kubernetes it is `<workload>/<container>` where the two differ: `orders/app`; the container's name alone does too, when one app has it |
| `--a`, `--b` | before and after: `version=<v>`, or a time window `<from>/<to>`. A time is `60m` (ago; `s`, `m`, `h`, `d`), `now`, an ISO time or epoch ms |
| `--since` | how far back `version=` looks (default `1h`; `30m`, `6h`, `2d`) |
| `--fail-over N` | exit 1 when something got more than N% slower. `25` needs no tuning. Without it you get the same report, judged at 25, and exit code 0 (2 when Parca has nothing at all of a side) |
| `--namespace` | only this Kubernetes namespace, when the same container name runs in several (staging and prod) |
| `--match` | judge and show only functions whose name matches this regular expression (`'^main\.'` in Go), or `own-files`: the app's own JavaScript, TypeScript, Python and Ruby files. You seldom need it: without it the whole app is judged, and the tables show its own code |
| `--fn` | the same for exact function names, separated by commas, as the report and the page show them; a comma inside brackets is part of a name: `--fn 'app.get("/orders", ...),listOrders'` |
| `--top` | rows per table (default 15). Every function is judged, not only these |
| `--out` | folder for the Markdown and JSON reports (default `results`) |

`PRIOBY_TOKEN`, if set, is sent as a bearer token. `--help` prints every option. An unknown option, a bad value, and a `--match` or `--fn` that fits no function are errors (exit 2), so a typo never turns a gate off.

## 4. Read the answer

This is the answer for a small Go shop in the lab (name and path shortened). Build 2.0 reads the items of an order one by one, ten queries instead of one. Each build ran for 12 minutes with `-in`: 1.0 at 30 requests a second, 2.0 at 20.

```
# Prioby: `shop` got slower

**More than 25% slower for the same work.**

1. `main.listItems`: 11 times the network calls to :5432 per request. In `shop/main.go:79`,
   called by `main.handleOrder`. Seen in 10 of 10 parts of B. Next: it calls more often for the
   same work: look for a call inside a loop (one query per item), or a cache or batch that is gone.
2. `POST /orders`: a request takes 42 ms, was 19 ms (2.2 times). Seen in 10 of 10 parts of B.
   Next: a route is slower because of its calls or its CPU: look at the other lines here first,
   then open the app on the page in B's time.
```

The tables follow, one per kind. Three rows of the network waits:

| function | calls (A → B) | wait ms (A → B) | ms per call (A → B) |
|---|---|---|---|
| ▲ `main.handleOrder` | 43852 → 116928 | 271592.2 → 403504.1 | 6.19 → 3.45 |
| ▲ `main.listItems` | 13411 → 97713 | 114113.1 → 317138.4 | 8.51 → 3.25 |
| `main.saveOrder` | 16141 → 10438 | 99889.8 → 57783.2 | 6.19 → 5.54 |

Each call of `main.listItems` got faster, and it makes 11 times as many for a request: that is what the ▲ says.

- **Each line is one cause**, the worst first. A slow function is named once, not again with every function above it. "Seen in 10 of 10 parts" says how steady it is ([how it decides](#5-how-it-decides)).
- **"For the same work"** means for each incoming request when the collector runs with `-in`. Without it, it means for each call that the app makes to its databases and services.
- **▲ in the tables** marks what got slower. A row can also rise without a ▲: the rise was not in nearly every part of B, or it follows the host or the traffic. The page and the JSON report say which. In the example, 2.0 also computes twice as long in `main.priceOrder`: its row says 2.23× without a ▲, because 2 and 3 seconds of CPU (38 and 57 samples) are too few to be sure.
- **Incoming requests** (with `-in`) are listed per route: the time from a request to its answer.
- **Totals (CPU ms, wait ms, calls) follow the traffic.** Compare the columns "per call", "per request" and "for the same work". A function's **share** moves when another function changes: 40% → 60% can be the same CPU in an app that got lighter.

## 5. How it decides

Each side is cut into ten parts with the same amount of work in each, or into up to twenty when its requests were counted for only some of the time, or when a job made most of its calls in a part of it. A function is slower when nearly every part of B is more than 25% above nearly every part of A.

So a slow minute, a database that hangs once, or a few very slow calls fail nothing: they are in one or two of the ten parts. Other traffic fails nothing either: B may have half or twice the requests of A, and more of one route and fewer of another.

What other traffic may explain fails nothing, and the answer says so (`8 functions judged; 2 rose, which other traffic may explain`) and names it: a loop or a timer that runs as often with fewer requests, or a function that did more while a route got as much busier. The same load on both sides leaves nothing to explain. When it is not sure how much more traffic B had, it says so, and counts a rise only if it shows for each second too. When the app's calls changed by different amounts, it goes by the ones that were made as often per second as before, or that moved like the app's CPU: ten times the calls of one function while the others stayed is an N+1, not ten times the traffic. Only `-in` knows for sure: without it, a route that got many times busier can be called slower.

A build fails for:

- **slower calls:** a database query or a request to a service takes longer, by at least 1 ms;
- **more calls** for the same work, by half or more, or from three times as many when it is not sure of the traffic (without `-in`: in an app with only a few kinds of calls, or when its CPU more than doubled too): an N+1, a cache that is gone;
- **more CPU** for the same work;
- **more failed calls:** no reply, reset or refused (and 5xx answers to the app's own requests, with `-in`): twice the share, and over 1%;
- **more waiting for locks** (with `-lock`);
- **something new** that makes its caller, or the app, 25% slower. A new function by itself has no "before". The report lists it under "New in B".

It shows these, and fails no build for them:

- **time that follows the host:** how long one disk flush or file read takes, the CPU queue, garbage collection pauses. On one unchanged build, a disk flush went from 2.2 to 4.0 ms between two adjacent 12-minute windows. Many more flushes for the same work do fail a build;
- **waiting for work:** gRPC streams, Go channels, a blocking pop from Redis, a Kafka consumer. The less there is to do, the longer they wait;
- **memory**, as shares per function.

### How much traffic it needs

Ten minutes at ten or more requests a second on each side is a good start. One minute is the least.

How often the gate names the function that got slower, by the calls of that function on each side (for CPU: by its CPU samples, 19 for each second of CPU):

| What changed in one function | 30 to 100 | 100 to 300 | 300 to 1,000 | 1,000 to 3,000 |
|---|---|---|---|---|
| its calls take 1.5 times as long | 3% | 7% | 18% | 25% |
| its calls take 2 times as long | 19% | 36% | 56% | 61% |
| its calls take 5 times as long | 66% | 81% | 94% | 97% |
| 10 more calls for each request (an N+1) | 61% | 78% | 88% | 94% |
| all of its calls fail | 88% | 95% | 100% | 100% |
| 2 times the CPU | 21% | 62% | 84% | 100% |
| 5 times the CPU | 95% | 100% | 98% | 92% (12 of 13) |

So "did not get slower" does not mean "equal". A small slowdown in a function with few calls passes. More traffic, or a longer time, finds more. A job that runs on a schedule needs ten runs or more on each side: one that runs every five minutes is judged when each side has an hour, not when it has half of one.

How often an unchanged build fails, at 25:

| B compared with A | Failed, of 1,800 |
|---|---|
| half to twice the traffic, on a normal host | 4 (0.2%) |
| a database that hangs for seconds every ten minutes | 8 (0.4%) |
| routes about 1.3 times busier or quieter | 3 (0.2%) |
| routes about 1.8 times busier or quieter | 9 (0.5%) |
| a host about 10% faster or slower | 53 (2.9%) |

At 10 it finds smaller slowdowns, and fails 3% of unchanged builds on a normal host and 9% on hosts that differ. At 50 it failed 3 of 4,500.

The closer the two sides' traffic, the better. When routes get about 3 times busier or quieter, it fails up to 4% of unchanged builds with `-in`, and 4% to 6% without. Another mix also hides more: of the functions that made 4 calls instead of 1, it named 7 in 10 under the same mix, and 4 in 10 with routes about 1.8 times busier or quieter (a Go app, with `-in`).

These numbers are from a simulation: apps with 7 or 28 routes, 20 functions that wait (with long tails), 10 that use CPU and a background loop, 1 to 30 minutes a side, 2 to 100 requests a second, B with half to twice the traffic of A, sampled the way that the collector samples.

## 6. Use it in CI/CD

```sh
node compare.mjs --parca "$PARCA" --container shop --a version="$OLD" --b version="$NEW" --since 2h --fail-over 25
```

Leave `--fail-over` out for the first week: the same report, and no build fails for a slower app or too little data. A version of which Parca has nothing, such as an old build without the label, still ends with exit code 2.

| You have | How to get two sides |
|---|---|
| a canary | Both builds serve users at the same time, on the same kind of host. This is the fairest comparison: `--a version="$OLD" --b version="$NEW"`. A canary that is a Deployment of its own is the same app when its name ends in `-canary` or [another usual ending](kubernetes.md#labels); with other names, give both: `--container '(orders|orders-new)/app'`. A new build starts with empty caches: let it run for 15 minutes, and `--since 10m` takes the last ten of both |
| a load test | Run the old build, then the new one, on the same host, with ten minutes of the same load each. Idle time before and after a test does no harm |
| a deploy to production | Ten minutes or more after it: `--a 40m/15m --b 10m/now`. Leave the deploy itself out of both windows. This needs no version labels |

- **Turn on `-in`** where you gate a service that answers HTTP (Compose: `PRIOBY_IN=true`, [what it costs](numbers.md#what-the-default-probes-cost-per-event)). It counts the app's requests, so work is measured. With time windows turn it on before A's window begins: of a build whose requests were counted for only some of the time, only that time is compared per request. A side with fewer than 100 requests is compared by the calls that the app makes, as without `-in`. The report says so in both cases. Without `-in`, an app with one or two kinds of calls can get "could not compare".
- **What counts as a request:** plain HTTP/1.x. Requests over HTTPS, HTTP/2 or gRPC are not seen, and health checks and metrics pages (`GET /healthz`, `/ready`, `/ping`, `/metrics` and the like) are no work. A service that gets only such requests is compared by its calls.
- **Parca must still hold both builds.** With its default settings it keeps everything in memory: a day or two of data, less on a very busy host. Then it drops all of it at once, and a restart loses it too ([keep more](install.md#parcas-memory-and-retention)).
- One comparison asks Parca 100 to 300 queries, by how many kinds of waits the app has, four at a time. When Parca answers each in 0.1 s, 300 take 8 s; a busy Parca takes longer.

## 7. A pull request comment (GitHub Actions)

`.github/actions/prioby-compare` runs the same gate. It writes the answer as one comment per app on the pull request and updates it on every run, with the tables folded under it. The whole report is also in the job summary. The job fails when the app got slower or could not be compared, and its error line says which function, or why.

```yaml
on: pull_request
permissions:
  contents: read
  pull-requests: write # the comment
jobs:
  prioby:
    runs-on: ubuntu-24.04 # needs Node 20.3 or newer, bash and gh: GitHub's runners have them
    steps:
      # ... deploy both builds, one after the other or side by side, each with version=<its commit> and ten minutes of load ...
      - uses: kalyanChowdary2000/prioby-profiler/.github/actions/prioby-compare@main # pin a release tag or commit
        with:
          parca: ${{ vars.PARCA_URL }}
          container: shop
          a: version=${{ github.event.pull_request.base.sha }}
          b: version=${{ github.event.pull_request.head.sha }}
          parca-token: ${{ secrets.PARCA_TOKEN }} # optional
```

The runner must reach your Parca server: a self-hosted runner, or Parca behind a proxy with a token ([protect Parca](install.md#protect-parca)).

| Input | Default | Meaning |
|---|---|---|
| `parca` | required | Parca server URL |
| `container`, `a`, `b` | required | as `--container`, `--a`, `--b` above (`a: 40m/15m`, `b: 10m/now` for time windows) |
| `namespace`, `since`, `match` | none, `2h`, none | as `--namespace`, `--since`, `--match` |
| `fail-over` | `25` | as `--fail-over`; `""`: a report that never fails the job for a slower app. Start with this |
| `parca-token` | none | sent as `PRIOBY_TOKEN` |
| `comment` | `true` | `false`: no comment, only the job summary and the exit code |
| `github-token` | `github.token` | the token that writes the comment |

Outputs: `result` (`pass`, `slower`, or `error` when it could not compare) and `report` (the Markdown file; after an error it says why). They are set when the step fails too: read them in a later step with `if: always()`.

- **Several apps:** use the step once per app. Each has its own comment.
- **Never fail the job:** set `continue-on-error: true` on the step.
- **A pull request from a fork** gets a read-only token, so it has no comment. The step prints a warning, and the job summary has the report. `pull_request_target` would allow the comment, but it runs with your secrets: use it only if you know what that exposes.

## When it could not compare

| It says | What to do |
|---|---|
| no data for app … | Look at what it lists: the apps or versions that do have data. Else the build did not run within `--since`, or Parca no longer holds that time |
| version … never ran alone in its pods | A StatefulSet's pods keep their names, and the SDK of an app on cgroup v2 knows only that name. Between two rollouts leave some minutes in which all pods run the same build |
| no function on either side matches …, no data on either side for … | Copy the name from the page, or from a report without `--match` and `--fn` |
| no data on this side for …, no function on this side matches … | The function is new, renamed or gone, so by itself it has nothing to be compared with. Leave out `--fn` or `--match`: then it is judged with the functions that call it |
| A was measured by Prioby v1.2.0 and B by Prioby v1.2.1 | Prioby was upgraded between the two sides, and versions can count or name things differently. Compare two sides from after the upgrade |
| The CPU of A was measured by the Parca agent and that of B by … | The same: compare two sides from after the change |
| has data in only … windows of 10 seconds | Give each side at least a minute of load, better ten |
| No function has enough calls or CPU on both sides, too few calls or CPU samples to judge … | More traffic, or a longer time |
| The CPU cannot be judged, … of its CPU at a time when it made few or no calls, … the calls of B for the same CPU | Nothing tells how much work each side did. Run the collector with `-in` during all of both sides. For a worker without HTTP requests that makes no calls, count its jobs with the collector's [`-calls`](install.md#flags) (Go, Rust, C) |
| B has no network calls and A has …, and nothing shows that B was measured | The collector did not run on B's host in that time (the page's **Health** shows it) or, for incoming requests, ran without `-in` |
| the same containers in the same time | Pick two versions, or windows that do not overlap |
| Parca … gave no complete answer, it broke off, Parca dropped data while it was read | Run it again. A half answer is never read as "no data" |

## Good to know

- **A slower host looks like a slower app.** Run both sides on the same hosts under similar load. When the answer names "the whole app" or "no function of yours", look at the host, the network and the services first. In the lab, an unchanged build used 1.5 to 2 times the CPU for the same requests while other work overloaded the machine, and one of two comparisons over that time failed.
- A side with time windows holds every build that ran in it.
- Compare can see that Prioby was upgraded between the two sides, but not that a Parca agent of your own was: its data does not say its version.
- Two faults in one function show one after the other: a handler that uses twice the CPU and also has a new N+1 is named for the one that costs more. Without `-in`, a new N+1 can also hide more CPU in other functions until it is fixed: the report lists them as what other traffic may explain.
- The collector's `[not unwound]` (a busy host's calls without a stack, [numbers.md](numbers.md)) counts in the totals and is never a row. Go's `-fm` method wrappers are left out: they are the same time as the method.
