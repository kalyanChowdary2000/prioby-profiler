# The Prioby page: UI plan

> **History.** This page is a record and is not kept up to date: it describes older versions, with a Parca agent beside the collector. What is open today is in [gaps.md](gaps.md); how Prioby works today is in the [docs](../README.md).

Status, 2026-12-20: partly built. Written 2026-12-17 as a plan; the page was redesigned after it (99e6bb7d and later), and the redesign replaced some elements in its own way. What the page has now:

- **Built as planned.** The time range in the URL (`since=`, or `from=`/`to=`), which wins over the remembered one; Back undoes a drag; typed From/To fields; **Copy link** with the range pinned. The coverage line ("Data in this range starts at …"), from the first slice with data, or from a server `first` field when the server sends one. Dates on axes and times from 24 h ranges, and the time zone named. Compare: the gate at 25 in one constant, the verdict from the server's gate (`regressions`, listed in the verdict), the scope text (judged, not judged, memory not gated), function links, sign/arrow/word cells, **Reproduce in CI**. Explore's Phase 1 fixes (unique filter-row ids, flame search in the URL, the note when Split by hides the per-call charts, the Table's 0.1% note). Accessibility: a polite status region, flame boxes reachable by Tab with Enter to zoom and Escape to reset, column titles with `scope` and Enter/Space to sort. Since 2026-12-20: **Getting started** as the Apps empty state (also when Parca does not answer), from `/api/hosts` and `/api/types`: steps 1–6 and "your apps show up", each ok/waiting/problem with its fix, in a polite live region, refreshed with Live (no 10 s poll of its own; steps 7–9 and the "Try it" box left out: the install commands follow it); the **health strip** (`/api/hosts?since=5m` every 30 s, one line, a click opens Health); **Group versions** (on by default) and the **100-row cap** with Show all; the Kubernetes namespace in the key (server, and a `namespace/` prefix on the row); charts' **Show as table** (filled when opened); Compare's **time-range mode** (`mode=time`, `aFrom/aTo/bFrom/bTo` on `/api/compare`, presets "the period just before" and "the same time yesterday", the 10 s warning, Reproduce with `--a <from>/<to>`); and on a route change the old page stays, dimmed under the progress bar, until the new one is ready (each page still draws its main part at once; its later parts already drew as they arrived).
- **Replaced by the redesign.** The answer strip is the "Biggest wait in your code" line plus the tiles; the app page is one scroll with kind buttons instead of tabs; the function side panel is the trace under the row plus a page per function (`#/fn`); Explore is reached from a function, not the menu.
- **Not built (each its own change).** "—" vs "0" (server); Health merged with the SDK page, redirects and `netUnjoined` (the server does not return it); Compare running on change (it still has a Compare button); more y ticks; the rest of Phase 2 (`first` everywhere, "vs previous", `regressionRows`, `compare.mjs --page`, SDK waits in Apps totals, node filter, `stepOf`).

The sections below are the plan as written; "today" in them means 2026-12-17.

It was written from four inventories:
- the current page
- the data the backend has
- the users and their jobs
- seven other profilers

Three designs were drafted, each from one angle: first run, incident, and regressions/CI. They were merged into this one. Two reviewers then checked every element against the code, and their 36 findings are applied below.

Tags on each element:
- **EXISTS**: there today.
- **NEW (page)**: a change in `ui/app.js`, `ui/views.js` or `ui/index.html` only.
- **NEW (server)**: a change in `ui/server.mjs` or `tools/compare/compare.mjs`. The data is already in Parca.
- **NEW (collector)**: the data does not exist yet.

Parca stays unmodified. The page stores nothing. It reads only Parca and the collectors' `/status`.

## 1. Principles

1. **Answer first.** Every page opens with a sentence that answers its question. Charts and tables come under it.
2. **Never show an unexplained zero or empty table.**
   - "—" means no data. "0" means it was measured and nothing happened.
   - Every empty state names its cause:
     - not set up
     - no traffic yet
     - before the data Parca still holds
     - filtered out
     - Parca unreachable
3. **Time per call sits next to calls, everywhere.** More traffic is not a slowdown. Rows with fewer than 10 calls on a side are marked "few calls", the gate's own rule.
4. **Every function name is a link** to its panel: on the app page, in callers and callees, on Compare, in the gate list and in Explore.
5. **The URL holds the whole state:** range, tab, filter, open function, flame search. URL parameters always win over remembered settings. A link is the evidence for a bug report.
6. **"Is data arriving?" is visible on every page,** in a small health strip in the header.
7. **Plain words first; raw queries on request** ("Show query").
8. **Limits are explained where they show.** Examples:
   - `[handed off to another thread]`
   - `0x…` names
   - a network "call" is a round on a connection
   - "exact" (Prioby waits) vs "sampled" (agent CPU)
9. **Change is never shown by color alone.** Use a sign, an arrow and a word, then the color.
10. **Fewer pages.** Four nav items instead of five.

## 2. Sitemap

```
Header: Prioby | Apps | Compare | Explore | Health     [health strip] [range chip ×] [Time range ▾] [Copy link]
        └ coverage line, only when the range starts before the data Parca holds

#/apps                        Apps (home). With no data ever written, it shows Getting started in its place.
  └ #/app?container=&version=&namespace=&tab=&match=&fn=&kind=
        tabs: Network | Disk | SDK | CPU | Memory | Versions   (a tab shows only if it has data)
        fn= and kind= open the function side panel
#/compare?container=&namespace=&a=&b=&aFrom=&aTo=&bFrom=&bTo=&match=&top=&failOver=
#/explore?query=&by=&search=&view=
#/health?tab=collectors|data|sdk
```

- Every route carries `since=` or `from=&to=`.
- Old links redirect: `#/hosts` goes to `#/health?tab=collectors`, and `#/sdk` goes to `#/health?tab=sdk`.
- **No separate "Getting started" route.** It is the Apps page's empty state, because a route that redirects sends a working install to "waiting for data" whenever the range is merely empty.
- **No separate "Now" page.** Apps gets a "vs previous" column (Phase 2).

**How a user moves:**

| From | Action | To |
|---|---|---|
| Apps | click a row | the app |
| Apps or app | "Compare 2.0 with 1.9" | Compare, pre-filled, runs at once |
| App | click a function | the side panel |
| Side panel | click a caller or callee | that function's panel |
| Side panel | "Open in Explore" | Explore, with the query, search and range |
| Compare | click a function | its panel for build B |
| Any page | click the health strip | Health |

## 3. Pages

### Common to every page

- **Loading.** The header and the old content stay. Each section draws when its request returns, under a thin progress bar. Today the whole of `<main>` blanks to "Loading…" on every route change (app.js `render()`).
- **Parca error (502).** "Parca did not answer (address)", with the raw text under "Details".
- **400 errors.** Plain sentences for the `since:`, `match:` and `from, to:` messages.
- **Coverage line.** When the range starts before the first data, it shows:
  - "Parca has data from 14:02 (18 min). Earlier parts of this range are empty."
  - On the try-it Parca it adds: "It keeps minutes, in memory only."
  - Source: a NEW (server) `first` field. It is cheap, because `series()` already returns `points` (compare.mjs). It is read once per range change, not polled.

### 3.1 Apps (`#/apps`), home

**Getting started: the empty state.** It shows when no app is left after hiding Prioby's and Parca's own containers (app.js `OWN_STACK`) **and** nothing has ever been written. "Nothing written" means two things:
- no collector reports `seriesWritten > 0`;
- Parca's `/api/types` lists no `prioby_*` or `parca_agent` type.

In every other empty case the page names the cause instead: "no data in this range, Parca has data from X", "Parca restarted, history lost", or "Parca unreachable".

The checklist:
- Each step shows ok, waiting or problem, plus a one-line fix.
- Each step loads on its own.
- The checklist refreshes every 10 s.
- Status changes are announced politely (`aria-live`) and never move the focus.

| # | Step | Data (all EXISTS) | Fix text |
|---|---|---|---|
| 1 | The page reaches Parca | `/api/types`; `/api/hosts.parcaError` | "Parca cannot be reached at <address>" |
| 2 | A collector answers | `/api/hosts.configured`, with no `error` per collector | Empty: the `-metrics :9464` and `PRIOBY_STATUS` hint. Unreachable: "run `prioby -check`, see `docker compose logs prioby`". A collector that fails a start-up check exits before it serves `/status`, so a failing host shows here, not in step 3 |
| 3 | Start-up warnings | `collectors[].checks` (only ok and warn reach `/status`) | Each warning with its `detail` |
| 4 | The collector writes to Parca | `lastWrite`, `pendingWindows`; whether `/api/types` has a `prioby_ping` type yet | "No write yet: send traffic." With pending windows: "check the Parca address and PRIOBY_TOKEN". No `prioby_ping` type means "waiting", not an error (`/api/chart` answers 400 for an unknown type) |
| 5 | The agent sends CPU | `/api/hosts.nodes[].agent` | "The agent is not running or not sending" |
| 6 | Apps are labelled | CPU arrives, but no app is left after the own-stack filter | "Add the relabel rules" (existing-parca.md) |
| 7 | First wait seen | some app with `netCalls` or `fsyncCalls` > 0 | "No network or disk waits yet" |
| 8 | Optional: versions | an app with a `version` | Link to compare.md; never blocks |
| 9 | Optional: SDK | `/api/sdk.senders` | Link to sdk/README.md; never blocks |

Under the checklist:
- a "Try it" box with the demo-shop command;
- "Open <first app>" once steps 1–7 are ok.

`prioby_ping` has no `node` label, so step 4 checks the Parca as a whole, not each host.

**Toolbar:**
- name filter (EXISTS)
- "Show Prioby's and Parca's own containers" (EXISTS)
- "Group versions", on by default: one row per app, with its versions folded under it (NEW, page; Phase 1, because many versions make the table long)

**Table** (`/api/apps`, EXISTS):
- **App.** On Kubernetes there is also a **Namespace** column. Rows are keyed by namespace as well (NEW, server; Phase 1). The reason: the `container` label is the pod's container name, such as `app` or `server`, so different deployments merge into one row today. Both the agent and the collector already carry a `namespace` label (deploy/kubernetes).
- **Versions:** the count and the latest seen (from `last`). "Newest" needs `first` (Phase 2).
- **Time waiting:** network plus disk, with the bar (EXISTS).
- **Calls (rounds)**, Avg per call, Disk flushes, Avg per flush.
- **CPU,** marked "sampled".
- **Hosts:** links to Health.
- **Last data.** Read from a short fixed window at a 10 s step, so "8 s ago" stays exact on a 7-day range.
- **Compare:** a "2.0 vs 1.9" link when there are 2 or more versions.
- Every column sorts, and the sort goes in the URL (NEW, page).
- The table shows 100 rows, then "Show all".

**"—" vs "0".** Today the server starts every row at 0, so "no collector on this node" also shows 0. NEW (server): return null when no collector wrote for the app's node, using the node's last write from `/api/hosts`, so the page shows "—".

**Known gaps, stated on the page:**
- Node and Bun waits come from the SDK and are not in Time waiting (Phase 2 adds `prioby_async` totals).
- An app with waits but no agent CPU has no row (Phase 3).

**Empty states:** Getting started (above); "No app matches 'x'"; the coverage line.

### 3.2 One app (`#/app`)

**1. Header:**
- breadcrumb, name, Version menu (EXISTS)
- "Compare 2.0 with 1.9" when there are 2 or more versions
- "Show query", folded
- The truncated container IDs leave the lead text.
- The version list comes from `/api/app` itself: NEW (server), one label-values call without the version filter. Today the page fetches all of `/api/apps` just to build the menu.

**2. Answer strip.** It replaces the four tiles. NEW (page); the data EXISTS in `/api/app`.
- Up to three sentences, one per kind with data, for example: "`listProducts` waits **31 ms per call** on the network · 1,643 calls · 51 s in all".
- Each sentence opens that function's panel.
- The function picked is the slowest per call (at least 10 calls) among the top N by total time, and the sentence says so. A true "slowest per call in the app" needs a NEW (server) option that sorts by time per call before cutting to the top N. That is Phase 2.

**3. Code filter line** (EXISTS: `match=auto`, the namespace chips):
- It always says the filter in words: "Showing your code: functions in `cartservice`", with × for all functions.
- What "your code" can mean per language:

| Language | Picked automatically | Otherwise |
|---|---|---|
| Go | package `main` | package chips (`net/http`, …) |
| .NET, Java | a namespace named like the container (`cartservice`); Java `com.x`-style | namespace chips |
| Python, Ruby, Node.js, Bun, Rust, C | nothing: their names carry no namespace Prioby can read | "All functions: Prioby cannot tell your code apart here. Type a function or module name." Matching by file path is a later NEW (server) option |

**4. Tabs.**
- `tab=` goes in the URL. Tabs use a real `tablist` with arrow keys.
- A tab shows only when it has data. The tab with the most wait opens first. NEW (page).

- **Network** (`prioby_net`):
  - Charts: calls per second and time per call (`/api/chart`, EXISTS).
  - **Waiting on, by port** (`/api/chart` with `by=dport`, EXISTS):
    - Names from a fixed list, marked "usually": 5432 Postgres, 3306 MySQL, 6379 Redis, …
    - 6379 notes that pipelined commands may count as one round.
    - Go gRPC has no port. It shows as "no port (Go gRPC, per call)".
    - A port click filters the charts. The tables cannot be filtered by port: `collect()` builds its own queries.
  - **Function table:** Function, **Calls (rounds)** with a "?" linking to numbers.md#what-a-call-is, Total, Per call.
    - It sorts by Total; Per call is one click.
    - "Show more" asks again with `top=50` (EXISTS parameter).
  - Row notes:
    - `[handed off to another thread]`: "called through a writer thread; the time starts at the send".
    - `0x…`: "not named yet: no symbols, or debug info not uploaded".
  - Flame graph, folded, loaded when opened (`/api/flame`, EXISTS). It keeps the kernel frames; the tables leave them out (EXISTS).
- **Disk** (`prioby_fsync`): the same parts, without ports. "Exact count."
- **SDK:** sub-tabs DB, HTTP and gRPC (`prioby_async` `kind`, EXISTS), with the same parts as Network.
- **CPU:** as today. "Sampled at 19 Hz." It keeps the `-calls` note.
- **Memory:** the SDK memory types (EXISTS), with the "live vs allocated" table moved here from the SDK page.
- **Versions** (Phase 2): one row per version with first and last seen, calls, avg per call, CPU, and "Compare with previous" / "Compare with…".

**5. "Why is my function not here?"**, folded. Shown when the filter has a match and the top network row falls outside it, or starts with `0x`. It lists:
- runtimes that send from another thread (the Go HTTP client; Node without the SDK)
- writer-thread libraries Prioby does not follow (Lettuce, Netty)
- inlined functions
- `0x…` names
- cleartext HTTP/2, which is not timed

**6. Function side panel** (`/api/function`, EXISTS; the panel content EXISTS today under the row).
- It opens on the right, and the table stays visible. Focus moves into it; Esc closes it and returns focus to the name.
- URL: `fn=` and `kind=`, with kind one of `net`, `fsync`, `cpu`, `db`, `http`, `grpc` or `mem:<type>`. This makes a shared link rebuild the same panel.
- Header: name, total, calls, per call, file and the busiest lines.
- Two charts: calls per slice and time per call.
- Called from / Calls into: every name is a link to its panel.
- Buttons: "Open in Explore"; "Compare across builds" (Phase 2).
- Cost: 22–42 Parca queries per open (2 merges plus 20 slices of 1–2 queries).
  - Use 10 slices for ranges of 6 h or more (12–22 queries).
  - The loading text says so.
- Empty state: "`fn` has no <kind> samples between X and Y. It may be outside the range, or Parca no longer holds it." Offer "Widen the range" and "Open in Explore".

**States:**
- **404 "no CPU profiles for X":** "The agent sent no CPU for X in this range. Prioby may still have waits." Link to Explore with `container="X"`.
- **An empty tab:** a reason per kind, for example "This app made no fsync calls in this range."

### 3.3 Compare (`#/compare`)

**Form** (one bar). Every change updates the URL and runs as soon as App, A and B are set; the Compare button goes away.
- **App:** a searchable field, not a long menu. With nothing in the URL it opens on the first app with 2 or more versions. A remembered last app is used only when the URL names none.
- **Mode** (Phase 2): two builds (default), or two time ranges, with presets "previous period" and "same time yesterday".
  - The CLI already takes a window (`--a <from>/<to>`). The page needs NEW (server) `aFrom/aTo/bFrom/bTo` on `/api/compare`; `collect()` already takes a range per side.
  - The page shows the CLI's "windows less than 10 s apart" warning.
- **Version A and B:**
  - Order: by first seen (NEW `first`), with B the newest and A the one before. This also works for git SHAs and dates.
  - Fallback until then: a numbers-aware sort, because today's text sort puts 1.10 before 1.9.
- **Only functions matching:** the same `auto` rule as the app page (NEW, server: `/api/compare` has no `auto` today).
- **Top N** (`top=`, EXISTS; default 15).
- **Fail if slower by more than %:** default **25**.
  - docs/compare.md uses 25 in its CI example and says unchanged code moves "about 20%". docs/ui.md records +21% on unchanged fsync code.
  - The default moves into one constant. The page has it in two places today, so a change in one leaves the cell colors on 20.

**Results, top to bottom:**
1. **Verdict.** "Gate: fail. 3 functions slower by more than 25%", or "Gate: pass".
   - Under it: "Judged: the top 15 functions by total in each table, matching `<match>`."
   - It also gives what was not judged:
     - wait rows with fewer than 10 calls on a side;
     - CPU rows that have neither call counts nor a share of at least 1%.
   - And: "Memory is not gated."
   - The gate only sees the rows shown (compare.mjs cuts to the top N before it judges), so `top` and `match` are part of the verdict and go in the URL.
2. **The two sides:** window, version, containers, app CPU A → B (`cpuTotalNs`, EXISTS and drawn today). "Calls A → B" is NEW (server): a per-side total, because the rows are only the top N.
3. **Regressions first:** only the failing rows, with Kind, Function (a link), Calls A → B, Per call A → B and Change.
   - Phase 1: the page matches each gate string to its row by function name **and** table title, because one function can be in several tables.
   - Phase 2: NEW (server) `regressionRows` in `compare()`, shared with the CLI JSON.
4. **Per-kind tables** (EXISTS):
   - Function names are links.
   - Change cells show a sign, an arrow and a word.
   - The tables sort by change.
5. **Reproduce,** folded. The exact `compare.mjs` command for this view, with absolute windows, `--top`, `--match` and `--fail-over` (all EXISTS in the CLI), plus a Copy button.
6. **Where the shares moved:** the diff flame graph (EXISTS). Tooltip A, B and change; a click opens the function. Phase 3: also draw functions that exist only in A (today the tree has B's shape).

**States:**
- **Fewer than 2 versions:** say so and name the two label sources, `org.opencontainers.image.version` (Docker) and `app.kubernetes.io/version` (Kubernetes). (`PRIOBY_VERSION` sets only the SDK's own label, so it does not help here.) Offer "Compare two time ranges instead" (Phase 2). On the try-it Parca: "both builds must run inside the minutes Parca keeps".
- **One side has no data:** name the side, and list the versions seen in range from the `/api/apps` call the page already makes.
- **Link older than the data:** "Parca no longer holds this window (first data 14:02). The CI job's `--out` report is the record."
- **CPU without `-calls`:** "Share only. CPU per call needs `prioby -calls` (compiled languages)."

**From CI** (Phase 2): `compare.mjs --page <url>` prints a page link with absolute windows, `top` and `match`; the JSON gets a `link` field. The page has no login, so teams decide who can open it.

### 3.4 Explore (`#/explore`), the expert tool

- **Phase 1 fixes:**
  - unique ids for the filter rows
  - flame search in the URL
  - a note when Split by hides the per-call charts
  - the Table view says that functions under 0.1% are merged
- **Phase 2:**
  - changes apply at once, with no Show button
  - the raw query is folded under "Show query"
  - the default comes from context (the last app and kind), not `prioby_net` across all apps
  - function clicks open the side panel; they already open the panel today, only the position changes
- **Later:** label lists filtered by profile type, if Parca's labels API accepts a type (not sure; `labels()` sends only start and end today).

### 3.5 Health (`#/health`), Hosts plus SDK data

- **Collectors tab** (`/api/hosts`, EXISTS), today's cards plus:
  - `netUnjoined`, returned today but never shown.
  - **Colors.** Red when Parca is unreachable, when `pendingWindows > 0`, or when `writeErrors` grew since the last poll. `writeErrors` and `windowsDropped` count up from collector start and never reset, so a fixed "red on errors" rule would stay red until a restart. Dropped windows show as "N since start", with no lasting color.
  - "quiet" reworded: "No waits written for 2 min (normal on an idle host)". The threshold is 120 s today.
  - The checklist from Getting started, folded when all is ok.
- **Data tab:** the per-node table, with a "first data" column (NEW `first`).
  - Each node links to Apps filtered by that node (Phase 2, with `node=` carried into the app and Compare queries; NEW, server).
  - Note: with several Docker hosts, only the local collector card shows, because the other hosts' status ports are not published.
- **SDK tab:** today's senders table plus a gRPC column (the data EXISTS).
  - A sender with no known container links to Explore with `prioby_async{service="…"}`.
  - It explains: "not joined to an app: the agent sent no CPU for this container_id".
- **Empty:** with no `PRIOBY_STATUS`: "Collector status is off. Set PRIOBY_STATUS to the collectors' -metrics addresses." The node table still shows.

## 4. Global elements

- **Time range:**
  - Presets 15m, 1h (default), 6h, 24h, 7d.
  - A dragged range goes in the URL as `from`/`to` and shows as a chip with ×. Back undoes a drag.
  - A drag re-fetches the data parts only: open panels, flame zoom and scroll stay.
  - Typed from/to fields allow the same without a mouse.
  - The remembered range (EXISTS) applies only when the URL has none.
- **Health strip:**
  - A dot and text, for example "3 hosts writing · last data 8 s ago". One click opens Health.
  - Polled every 30 s with a fixed `since=5m` and the collectors' `/status` only, never the page's range: a 7-day `/api/hosts` call every 30 s from every tab is too heavy.
  - Colors as on Health.
- **Coverage line:** section 3 above.
- **Query step:** NEW (server). Pass `stepOf(range)` to every `series()` call, as `/api/chart` already does:
  - `apps`, `hosts`, `sdk`, `values`
  - and `collect()`'s `labelValues()`, which `/api/app` and `/api/compare` use.

  "Last data" keeps a short 10 s window so it stays exact. To check on a long-lived Parca before shipping:
  - whether the 10 s step is a cause of "24 h shows zero" (the known cause is the try-it Parca's in-memory store);
  - whether the totals stay the same with a larger step.
- **Numbers:**
  - Time in µs, ms or s (s from 1 s, EXISTS); thousands separators; "—" vs "0".
  - Markers: "exact" for Prioby waits, "sampled 19 Hz" for agent CPU.
- **Axes:** the day appears from 24 h ranges; more than three y ticks.
- **Help:** one "?" per section, with one sentence and a docs/ui.md anchor.
- **Copy link:** pins absolute `from`/`to`. A hint says the address bar link moves with time.
- **Dark mode** (EXISTS through `prefers-color-scheme`). Check every color in both themes:
  - the diff colors
  - flame boxes, the "other" pattern, faint boxes and search hits (hard-coded light colors today)
  - chart tooltip shadows
- **Accessibility:**
  - names are `<a>` or `<button>`; tables use `<th scope>`
  - tabs follow the tablist pattern
  - the panel moves focus in and back
  - polite live regions for refreshing text
  - charts get "Show as table"
  - flame boxes get `tabindex`, Enter to zoom and Esc to reset; `role="img"` goes, because they can be clicked
- **Scale:**
  - Apps shows 100 rows, then "Show all", with versions grouped.
  - The Compare app field is searchable.
  - The app page stops fetching all apps.

## 5. Key flows (clicks from the first page load; today in brackets)

1. **Fresh install:** 0 clicks. Getting started fills in by itself. [Today: "No containers…" with no reason.]
2. **First answer:** Apps, then the app row (1). The strip says "`main.listProducts` waits about 30 ms per call". [Today: 1 click, then reading a table sorted by total.]
3. **"24 hours shows zero":** 0 clicks. The coverage line says where the data starts and why. [Today: zeros with no reason.]
4. **Which database:** on the Network tab, read "Waiting on, by port" (0 more). [Today: about 4 steps in Explore.]
5. **Walk the call path:** click the function (2), then a caller (3), then one click per step. [Today: callers are plain text.]
6. **Slowest per call:** click the Per call header (1). It is the slowest among the top N by total until the Phase 2 server sort. [Today: not possible.]
7. **Compare two builds:** the app, then "Compare 2.0 with 1.9" (2, runs at once), then a regression (3). [Today: about 5, then a dead end.]
8. **CI gate failed** (Phase 2): the link in the CI log (1), the failing function (2), the caller that grew (3). [Today: 6 or more steps, and the window may not match.]
9. **On call, "what got worse now"** (Phase 2):
   - Pick 15m (1).
   - Sort Apps by "vs previous" (2). It is computed per app with all versions summed, and a row says "new version since 14:05" when a deploy happened inside the window.
   - Open the app (3).
   - Drag across the spike (4).
10. **"The app or our data?":** glance at the health strip (0); if it is not green, click it (1). [Today: 2.]
11. **Is my SDK sending:** Health, then SDK (2). [Today: 1.]
12. **"Why only one version?":** Compare names the label sources (0 more).
13. **Gate noise floor** (Phase 2): Compare, two time ranges, "previous period" on one build (3). The largest change on unchanged code is the floor.

## 6. What goes away

- **The SDK data and Hosts nav items:** they become Health.
- **The four tiles on the app page:** replaced by the answer strip.
- **The long app scroll:** replaced by tabs.
- **Truncated container IDs in the app lead:** they move to Compare's side summary.
- **Show and Compare buttons:** changes apply at once.
- **The raw query in Explore:** folded.
- **"No data in this time range." as the only empty text:** replaced by causes.
- **The blank "Loading…" on every route change:** replaced by sections drawing as they arrive.
- **Color-only change cells:** a sign, an arrow and a word are added.
- **The gate default of 20:** becomes 25.
- **docs/img screenshots:** retaken after Phase 1.

## 7. Phasing

**Phase 1: trust the numbers and reach the answer fast.** Mostly page changes.
1. The coverage line and cause-specific empty states, with Getting started as the Apps empty state (`first`: server).
2. The health strip (short fixed window). Plain error text.
3. Full URL state (`kind`, `tab`, dragged range); URL wins over remembered settings.
4. App page:
   - the answer strip
   - tabs with "Calls (rounds)", sortable tables and "Show more"
   - the port chart
   - the per-language code filter text
5. The function side panel, with clickable callers and callees, focus handling and an empty state.
6. Apps:
   - Group versions
   - 100-row cap
   - sorting
   - "—" vs "0" (server)
   - the Kubernetes namespace in the key (server)
7. Compare:
   - entry links from Apps and the app page
   - runs on change
   - numbers-aware version sort
   - default 25 in one constant
   - verdict scope text
   - regressions table (matched by name and table)
   - function links, sign/arrow/word cells
   - Reproduce
8. Explore fixes. Health: merge, colors that clear, `netUnjoined`, the SDK gRPC column, redirects.

**Phase 2: what changed, and CI.**
- `first` everywhere (version order, the Versions tab, "newest").
- "vs previous" on Apps. Previous-period lines in the panel. Compare time-range mode (server).
- The server sort by time per call.
- `regressionRows`, `compare.mjs --page`, JSON `link`, auto match on Compare.
- SDK waits in Apps "Time waiting" (server).
- The node filter carried through app and Compare (server).
- `stepOf` everywhere, after the check on a long-lived Parca.
- Explore applies changes at once.

**Later.**
- Rows for apps with waits but no agent CPU. This needs the collector's `-meta` for the `container` label; the `container_id` join already works today.
- Matching own code by file path for Python, Ruby, Node, Bun and Rust.
- A full-page function view with split by version.
- A diff tree with functions that exist only in A.
- Streaming progress for the function panel.
- Explore labels filtered by type.
- NEW (collector), only if wanted: hand-off and frame-name counts on `/status` (log only today), and a destination address label (only the port today).
- **Out of scope:** CI run history. The page stores nothing; the CLI's `--out` reports are the record.

## 8. Risks

- **Query load.** "vs previous", per-version splits and time-range compare multiply Parca queries. The function panel already runs 22–42 queries a click. Measure on a long-lived Parca before Phase 2.
- **Unknown cause.** Whether a larger query step fixes any part of "24 h shows zero" is untested. The coverage line is the fix that surely helps.
- **The own-code guess** can be wrong (a namespace named like the container that is not the app). It is always shown in words, with a one-click way to see all functions.
