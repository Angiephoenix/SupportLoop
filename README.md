# SupportLoop

**Investigation Copilot for Customer Success Engineers**

SupportLoop turns a customer report into a traceable investigation: collect only useful evidence, find relevant repository issues, interpret repository state, re-run reported searches when possible, compare the customer's request with the reported request, and suggest the next support action without pretending the tool knows more than the evidence supports.

> It asks only the questions an experienced Customer Success Engineer would ask, and only when the answers can immediately influence the investigation.

SupportLoop is not a chatbot, a generic RAG layer, an issue-search wrapper, or an autonomous support agent. **The investigation is the primary object.** Search, re-runs, repository labels, comparisons, and communication guidance are evidence producers or consumers attached to that investigation.

## North star

> Would an experienced CSE naturally do this while helping a customer?

If yes, it belongs in SupportLoop. If not, it does not ship merely because it is technically possible.

Four principles govern the current build:

1. **Copilot, not Autopilot**<br>
   SupportLoop surfaces evidence and recommends what to check next. The CSE decides.

2. **Evidence before Answers**<br>
   A conclusion should be tied to observable evidence, not confident wording.

3. **Investigate Like an Experienced CSE**<br>
   The workflow follows the steps a support engineer would actually take: understand the request, locate related work, check current state, reproduce what can be reproduced, compare evidence, then communicate.

4. **Never Collect Orphan Evidence**<br>
   Every requested input must have a live consumer. Name the consumer or the question does not ship.

## Current state

SupportLoop is currently a **CLI investigation prototype** with the Stage 1 investigation path implemented:

```text
Customer description
        |
        v
Guided Intake
        |
        v
Issue Matching
        |
        v
Repository-state Interpretation
        |
        v
Match Confidence
        |
        v
Live Re-run of Reported Search
        |
        +-----------------------------+
        |                             |
        | customer Playground URL     | no customer URL
        v                             |
Request Parameter Comparison          |
        |                             |
Response Shape Comparison             |
        +---------------+-------------+
                        |
                        v
              Next Best Action
                        |
                        v
        Customer Communication Strategy
```

The current decision logic is deliberately deterministic. A model does not choose intake questions, repository-state meanings, re-run eligibility, or confidence tiers.

## Guided Intake and the evidence contract

Intake asks at most the live questions that the current investigation can immediately use.

| Evidence | Current status | Consumer |
|---|---|---|
| Engine | Live | Issue matcher, engine multiplier |
| Playground URL | Live | Live re-run, parameter comparison |
| Environment: location, domain, device, language | Locked | Live re-run parameters |
| Response body | Locked | Root Cause Explorer |
| SDK and language | Locked | SDK examples, Code Review |

Engine is asked first because it can change which repository issues rank as candidates. A Playground URL comes next because it can strengthen or challenge a candidate by comparing the customer's actual request with the search attached to the issue.

If evidence is already present in the customer's description, Intake detects it instead of asking again. A skipped answer does not block the investigation.

The handoff commands printed by Intake shell-quote customer-controlled arguments before they are copied into a POSIX shell. Intake does not itself load `.env.local`; if a copied handoff may perform a live request, either export `SERPAPI_KEY` in the shell first or run the target command with `--env-file=.env.local`.

## Issue matching

`scripts/match.mjs` searches the local issue corpus using BM25 over issue titles and bodies.

Current matching behavior includes:

- title terms weighted **3x**;
- query stopword removal;
- small, explicit synonym expansion;
- a single-term evidence floor to reject thin matches;
- engine detection from the repository's title-prefix catalog;
- exclusion of known non-engine prefixes such as account, billing, documentation, and cache categories;
- a wrong-engine multiplier of **0.16**;
- no penalty when one engine prefix is a parent/child form of the other;
- no penalty for engine-neutral issues;
- top-result diagnostics showing raw BM25 score, engine multiplier, final score, and strongest term contributions.

The matcher returns up to ten candidates. It ranks candidates; it does not declare that an issue is a duplicate.

### Match confidence

The verdict layer currently evaluates four independent signals:

1. the query engine matches the top issue's engine;
2. the top final score is at least 1.5x the second result;
3. at least two distinct non-engine query terms appear in the top issue;
4. the top three pre-engine-multiplier BM25 results share the same engine.

Current tiers are:

- **Strong:** 4 of 4 signals
- **Possible:** 2 or 3 signals
- **Weak:** 0 or 1 signal

Signal 4 deliberately observes the raw BM25 ranking before engine-aware scoring. Signal 1 already checks direct engine agreement, and the production matcher already uses the engine multiplier. Keeping Signal 4 pre-multiplier makes it independent evidence about whether the strongest lexical candidates naturally concentrate on one engine instead of awarding confidence for engine consistency created by the multiplier itself.

## Repository-state interpretation

SerpApi status labels are modeled as four separate dimensions instead of one flat status list.

| Dimension | Labels |
|---|---|
| Priority / planning | `freezer`, `queued`, `prioritized`, `urgent`, `doom` |
| Workflow | `triage`, `wip` |
| Outcome | `completed`, `wontfix` |
| Customer communication | `users notified` |

The headline verdict uses the strongest operational evidence while still printing every dimension:

- terminal outcome is interpreted before workflow;
- workflow is interpreted before priority/planning;
- `wip` can coexist with a planning label without the planning label being discarded;
- a priority label alone never means engineering work has started;
- multiple values inside the same family produce **Repository State Needs Verification** rather than arbitrary precedence;
- a terminal outcome coexisting with planning/workflow state is surfaced as a verification warning;
- `users notified` is an independent communication facet.

Repository activity is also kept separate from label meaning:

- **Recent activity:** last update 30 days ago or less
- **No recent activity:** more than 30 days ago but less than 365 days ago
- **Dormant:** 365 days ago or more

Activity can trigger a verification note, but it does not rewrite the repository label.

## Live re-run

`scripts/rerun.mjs` makes a deliberately narrow claim:

> It re-runs a reported search and shows what came back.

It does **not** claim that an arbitrary bug has been reproduced.

Issue type does not itself determine re-run eligibility. In particular, `type: improvement` receives no special exclusion and no special execution path. If the re-run layer has a technically runnable reported search, it can execute that request and report what came back. That output is evidence about the request, not automatic proof that the requested improvement was reproduced.

Two searches can enter the same re-run machinery:

1. the first Playground link attached to the matched repository issue;
2. an optional Playground link supplied by the customer.

The re-run layer has exactly four machine states:

- `reran`
- `no_search`
- `not_reproducible`
- `failed`

### Request safety and budget controls

Before a Playground request is sent, SupportLoop removes:

- `api_key`, so a key pasted into a public issue is never reused;
- `newPara`, which is a Playground-interface parameter rather than a search parameter;
- `no_cache`, so an old report cannot force a fresh paid search unnecessarily.

If a Playground URL omits `engine`, SupportLoop uses the Playground default of `google`.

Other controls:

- monthly live-search cap: **200**;
- fresh local cache window: **7 days**;
- committed fixtures can demonstrate the path without an API key or search spend;
- one CLI invocation can send at most two live requests: one reported search and one customer-supplied search;
- there is no pagination loop or automatic retry;
- stale cached evidence is clearly labeled when it must be used as a fallback.

### Customer vs reported search

When both paths run, SupportLoop performs two different comparisons:

- **Parameter comparison:** did the customer run the same request that was reported?
- **Response-shape comparison:** did the two responses return the same top-level result arrays and counts?

If both links resolve to the same cache key, SupportLoop treats them as one search with one stored response. It does not compare a response against itself and call that evidence.

If the requests differ, response differences are reported with an explicit warning that the parameter difference may explain the response difference.

## Corpus and analysis tooling

The local corpus is built from **open issues only** in `serpapi/public-roadmap`.

The currently verified snapshot was pulled on **3 August 2026** and contains:

- **943** open issues;
- **479** issues with a Playground link, or **50.8%**;
- **189** distinct bracketed title prefixes;
- **37** unprefixed titles.

Because the corpus is open-only, absence from this snapshot is **not** evidence about closed issues. In particular, terminal labels such as `completed` and `wontfix` require separate closed-issue verification when repository-wide behavior matters.

### Corpus tools

`scripts/fetch-issues.mjs`
- fetches all open issues from `serpapi/public-roadmap`;
- excludes pull requests;
- writes a trimmed local snapshot to `data/issues.json`.

`scripts/inspect-corpus.mjs`
- reports evidence completeness, type cross-tabs, prefixes, status counts, age, and staleness;
- writes `data/prefixes.txt`;
- prints an explicit UTC report timestamp;
- uses one shared timestamp for all time-relative calculations.

`scripts/audit-status-combinations.mjs`
- audits exact status combinations in the open snapshot;
- checks same-family conflicts across priority/planning, workflow, and outcome;
- reports unknown and missing status labels;
- explicitly warns that an open-only corpus cannot prove what does or does not occur among closed issues.

## Running SupportLoop

Run commands from the repository root.

### Prerequisite

Use **Node.js 20.6+** for the commands shown below. The current scripts rely on the platform `fetch` API, and the examples that load `.env.local` use Node's built-in `--env-file` flag.

### 1. Build or refresh the local issue corpus

```bash
node scripts/fetch-issues.mjs
```

A `GITHUB_TOKEN` is optional. If GitHub rate-limits unauthenticated requests, set it in your shell and run the command again.

Then inspect the snapshot:

```bash
node scripts/inspect-corpus.mjs
```

Audit repository-state combinations when needed:

```bash
node scripts/audit-status-combinations.mjs
```

### 2. Start with Guided Intake

```bash
node scripts/intake.mjs "Google Shopping is returning duplicate results across pages"
```

Dry-run the question selection without prompting:

```bash
node scripts/intake.mjs "Google Shopping is returning duplicate results across pages" --dry
```

### 3. Inspect matcher candidates directly

```bash
node scripts/match.mjs "Google Shopping is returning duplicate results across pages"
```

### 4. Run the full verdict path

If a live re-run may be needed, expose your own SerpApi key as `SERPAPI_KEY`. One option is a local `.env.local` file:

```text
SERPAPI_KEY=your_key_here
```

Then:

```bash
node --env-file=.env.local scripts/verdict.mjs "Google Shopping is returning duplicate results across pages"
```

The repository ignores `.env.local`. Never commit API keys.

Without a key, matching and repository-state interpretation still run. A live request can also be served from a usable fixture or cache. An uncached request that needs a key fails safely rather than silently inventing a result.

### 5. Compare a customer Playground search with the reported search

```bash
node --env-file=.env.local scripts/rerun.mjs \
  "Google Shopping is returning duplicate results across pages" \
  --link "https://serpapi.com/playground?..."
```

## Repository layout

```text
SupportLoop/
├── fixtures/
│   └── ...                         # committed re-run fixture(s)
├── scripts/
│   ├── audit-status-combinations.mjs
│   ├── fetch-issues.mjs
│   ├── inspect-corpus.mjs
│   ├── intake.mjs
│   ├── match.mjs
│   ├── rerun.mjs
│   └── verdict.mjs
└── data/                            # generated locally and gitignored
    ├── issues.json
    ├── prefixes.txt
    ├── cache/
    └── budget.json
```

The current scripts use Node built-ins and the platform `fetch` API; there is no third-party runtime package dependency in this stage.

## Safety boundaries

SupportLoop intentionally refuses to turn weak evidence into strong claims.

It does not:

- predict whether or when engineering will ship something;
- infer active implementation from a priority label;
- declare a repository issue a duplicate;
- call one successful re-run proof that a bug is reproduced;
- hide conflicting repository labels;
- compare one cached response against itself and call it corroboration;
- reuse API keys found in public issue links;
- ask customers for evidence that has no live consumer;
- autonomously send customer replies.

The CLI footer states the governing boundary directly:

> This tool ranks candidates. The Customer Success Engineer decides.

## Current limitations and open design work

These are known boundaries of the current build, not hidden assumptions:

- **Open-issue corpus:** automated retrieval currently excludes closed issues.
- **Single-engine query detection:** a description naming multiple engines resolves to one detected engine.
- **Multi-prefix issue titles:** engine extraction is based on the first bracketed title prefix, so issues carrying more than one engine prefix can be harder to match reliably.
- **Structured investigation context:** Intake currently carries some supplied evidence through the query text. A dedicated `InvestigationContext` must land before Response Body becomes live evidence.
- **Playground selection:** the issue re-run uses the first Playground link deterministically and reports when more than one exists.
- **Evidence relevance for runnable links:** the current re-run layer establishes technical runnability and shows what a reported search returned, but it does not yet classify whether that execution is direct reproduction evidence, relevant baseline evidence, or executable context that does not materially answer the investigation question. That distinction should be represented in the structured investigation model and Timeline rather than inferred from issue type.
- **`type: improvement` re-runs:** settled. Issue type does not gate Live Re-run eligibility. Improvement issues receive no special exclusion and no special execution path.
- **No Investigation Timeline yet:** the CLI prints evidence blocks, but a replayable timeline artifact has not been implemented.
- **No formal automated test runner yet:** changes are currently defended with syntax checks, controlled imports, corpus audits, fixtures, and targeted regression runs.

## Planned, not yet implemented

The following remain in SupportLoop's product scope but should not be mistaken for current capabilities:

- Official Documentation retrieval
- API Reference retrieval
- SDK examples for curl, Python, and JavaScript
- SerpApi Blog search
- Root Cause Explorer
- Parameter Intelligence
- Code Review for pasted SDK snippets
- Investigation Summary
- Suggested Customer Reply
- Investigation Timeline
- Cost Estimator

Deferred beyond the first release:

- Interview Mode
- Ticket Simulator
- Learning Center
- Playground Builder

The next near-term architectural step is to make the investigation replayable through a first-class Investigation Timeline. A structured `InvestigationContext` must land before Response Body becomes live evidence.

---

SupportLoop is designed to make a CSE **better informed, not less responsible**.
