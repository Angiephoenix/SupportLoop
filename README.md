# SupportLoop

**Investigation Copilot for Customer Success Engineers**

SupportLoop turns a customer report into a traceable investigation: collect only useful evidence, find relevant repository issues, interpret repository state, re-run reported searches when possible, compare the customer's request with the reported request, capture a CSE-confirmed judgment about executable evidence relevance, and use that scoped judgment in the next support action and communication strategy without pretending the tool knows more than the evidence supports.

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

SupportLoop is currently a **CLI investigation prototype** with the Stage 1 investigation path implemented and persisted as a replayable Investigation Timeline.

```mermaid
flowchart TD
  A[Customer description] --> B[Guided Intake]
  B --> C[Investigation artifact]
  C --> D[Issue Matching]
  D --> E[Repository State and Match Confidence]
  E --> F[Reported and optional Customer Re-runs]
  F --> G[Request and Response Comparisons]
  G --> H{Successful re-run observation?}
  H -- Yes --> I[Pause for CSE relevance judgment]
  I --> J[Validate and persist submission]
  J --> K[Resume Verdict]
  H -- No --> L[Persist factual relevance skip]
  K --> M[Next Best Action]
  L --> M
  M --> N[Customer Communication Strategy]
  N --> O[Root Cause Explorer]
  O --> P[Finalized Investigation Timeline]
```

The current decision logic is deliberately deterministic. A model does not choose intake questions, repository-state meanings, re-run eligibility, confidence tiers, Timeline statuses, or the next support action.

The canonical Stage 1 flow is:

```text
intake.mjs
  -> data/investigations/<id>.json
  -> verdict.mjs --investigation <path>
  -> when successful observations exist:
       CSE-authored judgment JSON
       -> submission validation
       -> validated Timeline persistence
       -> verdict.mjs --investigation <path> --resume
  -> Root Cause Explorer consumes already-owned re-run Response Body evidence
     and repository-governed diagnostic knowledge
  -> same JSON artifact updated after each step
```

The JSON artifact is the source of truth. The printed Timeline is a compact view of that artifact.

## Investigation artifact and Timeline

`scripts/investigation.mjs` owns the shared investigation artifact contract.

The top-level v1 shape is deliberately small:

```text
schemaVersion
timelineContractVersion
investigation
context
timeline
```

No speculative top-level artifact families are added before they have a live consumer.

New investigations persist `timelineContractVersion: 2`, which makes Root Cause Explorer the twelfth canonical step. An artifact with no Timeline contract marker, or an explicit version `1`, retains the legacy 11-step contract. A complete legacy matched or no-match Timeline remains finalized. Ordinary Verdict resume and Root Cause Explorer recovery cannot append later capability to it. Any future migration or fresh re-analysis of a legacy investigation requires a separate explicit operation.

### Investigation identity and persistence

Each investigation receives:

- a UUID;
- `createdAt`;
- `updatedAt`;
- a local path under `data/investigations/`.

Investigation writes use an atomic sibling temporary file followed by rename. The artifact is updated after each downstream Stage 1 step so an interrupted investigation does not need to be reconstructed from terminal output.

`data/` is gitignored. Investigation artifacts are local working evidence, not committed repository data.

### InvestigationContext

Current context keeps the customer's report separate from structured evidence.

It currently contains:

- `customerDescription`;
- `matcherQueryText`;
- live Engine evidence;
- live Playground URL evidence.

`matcherQueryText` is derived from the customer description with Playground URLs removed. A manually supplied engine is stored as structured evidence and is not appended to matcher prose.

The original customer wording is preserved for investigation context except credential-bearing request parameters are sanitized before persistence.

Locked evidence categories are not added to current context as empty future fields. They remain visible in the Guided Intake Timeline snapshot with their `not requested` status and unlock reason until they have a live consumer.

### Response Body evidence foundation

Response Body remains locked in Guided Intake. The current build has no CLI that accepts or persists an external body. Slice 8 added the deterministic evidence model and safe-ingestion foundation. Slice 9 added the deterministic Root Cause Explorer consumer. Slice 10 added repository governance for diagnostic knowledge. Slice 11 now orchestrates that consumer in the canonical Timeline, but only for response bodies already owned by successful re-run steps.

Existing successful re-run bodies remain owned by their response-owning Timeline step. The Response Body evidence model references them through:

```text
responseOwnerStepId
cacheKey
```

It does not copy the body, create a second observation, or introduce a standalone observation ID. A same-cache customer path must continue to resolve to the reported re-run response owner. The foundation can recognize an externally supplied JSON body as already owned only when its content matches the body behind a system-established or CSE-confirmed request binding. Claimed or unbound evidence is never silently merged.

The legacy re-run `retrievedAt` field is not an exact response capture event. It remains unchanged on its owning Timeline step and is not promoted to `capturedAt`. Until the re-run producer records a genuine capture event, referenced re-run Response Body evidence records `capturedAt: null` with an `unknown` capture-time basis.

The external-body foundation accepts text only in memory and returns a strict evidence value without writing it anywhere. It distinguishes:

- `receivedAt`, when SupportLoop received the body;
- `providedAt`, when an external actor supplied it, when independently recorded;
- `capturedAt`, when the response was actually captured, only when explicitly established;
- capture-time basis: `system_established`, `cse_confirmed`, `claimed`, or `unknown`;
- request binding: `system_established`, `cse_confirmed`, `claimed`, or `unbound`.

Receipt or provision time never becomes capture time. An unbound response never acquires a request reference.
External provenance also fails closed on impossible chronology. `providedAt` and `capturedAt` cannot be later than `receivedAt`, and `capturedAt` cannot be later than `providedAt` when both are present.

Safe ingestion currently enforces:

- a 2 MiB limit measured on received bytes before UTF-8 decoding or JSON parsing;
- valid UTF-8;
- a maximum JSON nesting depth of 100 levels;
- atomic rejection above the byte limit, with no internal truncation;
- separate valid JSON, malformed JSON, and non-JSON states;
- deterministic redaction for the explicitly supported credential carriers;
- explicit source completeness provenance instead of assuming an externally supplied body is complete;
- a SHA-256 and byte count for the received raw input;
- a separate SHA-256 and byte count for the sanitized persisted representation;
- inert treatment of scripts, markup, links, command-like text, and instruction-like text.

The raw body is transient and is not included in the returned evidence value. Valid JSON keeps its original number lexemes and ordinary formatting while sensitive values are replaced. Malformed and non-JSON content remains usable as sanitized text evidence. JSON Pointer locators are available only for successfully parsed JSON. UTF-8 byte-range and whole-body locators support JSON, malformed JSON, and non-JSON content.

Credential sanitization is carrier-based, not generic secret detection. The current deterministic policy recognizes:

- JSON property names that normalize to `api_key`, `serpapi_key`, `authorization`, `proxy_authorization`, `x_api_key`, `access_token`, `refresh_token`, `client_secret`, `password`, `cookie`, or `set_cookie`;
- text assignments using those case-insensitive names with their literal, underscore, or hyphen spellings;
- URL query parameter names that match that normalized set either literally or after exactly one percent-decoding pass;
- `Authorization`, `Proxy-Authorization`, and `X-API-Key` header values;
- complete `Cookie` and `Set-Cookie` header values;
- URL userinfo between a URL scheme and the host.

The policy does not claim to find credentials stored under unrelated or custom names, inside opaque, encoded, encrypted, or base64 payloads, in parameter names requiring more than one decoding pass, or in arbitrary bearer-like strings outside a recognized carrier. Persisted body content therefore remains untrusted even after sanitization.

Slice 8 JSON Pointer validation is structural only. It validates pointer syntax and requires successfully parsed JSON, but it does not assert that the pointer exists. The Slice 9 consumer resolves every fact locator against the actual referenced response. A structurally valid nonexistent pointer becomes an explicit evidence gap and is never accepted as observable-fact provenance.

The strict evidence schema contains no observable facts, diagnostic branches, discriminating checks, `rootCause`, or `likelyRootCause`. Those are not ingestion concerns.

### Root Cause Explorer evidence consumer

Root Cause Explorer has this accepted boundary:

> Root Cause Explorer proposes evidence-backed diagnostic branches. The CSE determines the root cause.

Its result structurally separates:

```text
observableFacts
diagnosticBranches
discriminatingChecks
```

A diagnostic branch must cite both response-derived observable facts and supplied diagnostic knowledge whose schema and approval-content digest are internally valid. A discriminating check must identify the branch or branches it distinguishes and cite that knowledge record. A gap-closing check must also cite an explicit evidence gap already established from the response and relevant to a named branch. Model intuition alone is not response evidence or diagnostic knowledge.

`insufficient_diagnostic_evidence` is a legitimate successful semantic outcome. Root Cause Explorer must not manufacture a branch or check merely to avoid returning it. Machine-produced `rootCause` and `likelyRootCause` conclusions are outside the contract.

The implemented Slice 9 sequence is:

```text
trusted Response Body evidence
  -> resolve persisted representation
  -> resolve fact-rule locators against that representation
  -> record observable facts and explicit evidence gaps
  -> validate supplied diagnostic knowledge structure and digest consistency
  -> open only branches whose approved conditions match resolved facts
  -> emit checks for named open branches or real branch-relevant gaps
  -> branches_identified or insufficient_diagnostic_evidence
```

`scripts/root-cause-explorer.mjs` remains a pure consumer module. It has no CLI entry point, performs no write, and appends no Timeline step. `scripts/root-cause-explorer-lifecycle.mjs` is the separate canonical persistence and replay boundary, and `scripts/root-cause-explorer-cli.mjs` recovers an interrupted Root Cause Explorer prefix or validates a finalized historical step. Existing re-run bodies are still referenced by their response-owning Timeline step and cache key. External bodies can be consumed by the isolated pure module only after the Slice 8 safe-ingestion function has produced a strict in-memory evidence value; the live lifecycle accepts no external evidence and Guided Intake still cannot collect or persist one.

Observable fact rules contain only a `factId` and one Response Body locator. The consumer resolves the locator itself and records the exact persisted value plus:

- the existing response evidence reference;
- the persisted representation digest, byte size, and content kind;
- response receipt, provision, capture, request-binding, and origin provenance;
- source-completeness provenance.

JSON facts retain the exact persisted JSON lexeme, including large integer lexemes. JSON strings also retain their decoded scalar value. Non-JSON and malformed JSON facts use UTF-8 byte ranges or the persisted whole-body representation. Byte ranges must align with UTF-8 character boundaries.

A missing, inapplicable, out-of-range, ambiguous, or redacted locator produces an `evidenceGaps` entry instead of an observable fact. Duplicate JSON keys make the affected pointer ambiguous. A locator at or around redacted content cannot become a fact, and no fact is reconstructed from truncated or unavailable content. Present facts can still be recorded from an incomplete source, but the source-completeness limitation remains explicit.

Diagnostic knowledge is supplied separately from Response Body evidence. Every accepted knowledge record must carry:

- a stable knowledge ID and version;
- an approved rule, official documentation, or other approved source reference;
- the SHA-256 of that exact source;
- explicit approval status, approver identity, and approval time;
- an approval content SHA-256 that binds the normalized source, fact rules, branch rules, and check rules to that approval;
- fact rules, branch rules, and optional bounded check rules.

The consumer validates the schema and internal content/digest consistency of supplied approval records. It does not itself establish that the named approver is authorized, that the cited source is trusted by the repository, or that the record was admitted through a governed workflow. Slice 10 establishes those trust decisions separately through the repository-owned registry described below. Canonical live orchestration loads knowledge through that fixed registry boundary rather than accepting caller-supplied approval objects. A branch requires at least one fact condition, every condition must reference a fact rule in the same supplied record, and every condition must match the resolved response fact. The result cites both the fact IDs and diagnostic knowledge IDs that support each branch.

A check must identify named branches from its supplied knowledge record. Without a real branch-relevant evidence gap, it is emitted only to distinguish at least two named branches that are all open. With a real gap, a bounded check may be emitted when the gap is explicitly cited and is required by a named branch, even if that missing fact prevents the branch from opening. Every unopened named branch must otherwise have all of its resolved conditions match and be blocked by a declared actual fact gap. A resolved, nonexistent, or unrelated gap cannot justify the check. `insufficient_diagnostic_evidence` can therefore contain bounded gap-closing checks while still containing no manufactured branch. This keeps the result diagnostic and prevents the check machinery from becoming generic troubleshooting, workaround, or resolution generation.

Replay validation takes the original Response Body evidence, the Timeline when the body is a re-run reference, and the approved knowledge records. It recomputes the complete result and rejects changes to facts, gaps, branches, checks, knowledge provenance, outcomes, or claim boundaries. Slice 11 persists the complete reference-only Response Body evidence value, including the owning step, cache key, persisted representation digest, byte count, and response provenance. The body itself remains owned by the re-run step and is not copied.

New canonical Root Cause Explorer execution loads only active records from the fixed Slice 10 registry. The Timeline step records the fixed registry identity, the active-at-execution selection basis, and each exact selected knowledge ID, version, and approval digest. An empty selection is recorded as an empty selection and produces no guessed branch. Historical replay resolves only those persisted exact versions through the fixed exact-version registry boundary. A now-retired or revoked version remains usable for integrity verification with its current terminal state visible, but it is not reactivated or made eligible for new exploration. A higher current version is never substituted.

The current active registry contains exactly one approved knowledge record. It observes the exact JSON value at `/search_information/organic_results_state` and opens only the response-data-or-shape branch when the value equals SerpApi's documented spelling-fix state. Its repository-owned source bytes pin the reviewed relationship and cite the official [SerpApi Status and Error Codes](https://serpapi.com/api-status-and-error-codes) page. The documented `Results for exact spelling` value has the same successful response field but does not satisfy the exact predicate. Because the existing re-run evidence contract does not establish source completeness, the matching branch can emit only the fixed response-completeness check while preserving the existing request-binding provenance.

The Timeline step does not claim to preserve an integrity-validated whole-registry snapshot. Registry version, policy version, and whole-registry content digest are deliberately not persisted as replay-validated provenance because the repository does not yet retain an immutable registry history that could verify them later. New-run loading still verifies the current fixed registry through Slice 10. Replay integrity is intentionally narrower: it verifies the exact response evidence, exact selected knowledge versions and approval digests, and the recomputed Root Cause Explorer result.

Replay is read-only. It does not call SerpApi, rerun a historical request, collect or ingest another body, append another step, or use knowledge added after the original execution. Deterministic fact extraction is recomputed from the already persisted response owner only as the required integrity check for the persisted result. An investigation originally executed with zero approved knowledge therefore replays with zero knowledge even if the registry later gains active records. Fresh re-analysis is outside the current contract.

Every result carries a fixed exploration-only claim boundary. Root Cause Explorer does not establish current behavior, reproduction, fault, semantic correctness, a defect, a workaround, or a resolution commitment. Fixture and stale-cache provenance remains visible and never becomes stronger customer evidence. The CSE still determines the root cause. Any future persisted CSE-confirmed root-cause judgment requires a separate explicit contract.

### Repository-governed diagnostic knowledge

`knowledge/diagnostic-knowledge-registry.json` is the sole repository-owned diagnostic knowledge trust manifest and loader entry point. `scripts/diagnostic-knowledge-registry.mjs` resolves that path relative to its own module URL, so the runtime loader is independent of the process working directory. A caller cannot select another registry path. Repository-owned rule bytes become trusted only through a pinned manifest entry plus successful fixed-root byte verification.

The committed registry establishes:

- the exact approver IDs authorized for diagnostic knowledge and their authorization windows;
- the exact trusted source kind, reference, SHA-256, and trust window for each source ID;
- the approval time and approver for each knowledge version;
- append-only retired and revoked decisions for exact knowledge versions;
- one approval digest for each compiled Slice 9 knowledge record;
- one whole-registry digest covering governance, lifecycle, approvals, and rules.

Approval must fall inside both the approver authorization window and the source trust window. Active state is derived: an approved record is active only when its exact knowledge ID and version has no terminal lifecycle decision. An active knowledge ID can have only one active version. Active fact, branch, and check IDs must also be unique across the complete active registry.

Retirement and revocation are both terminal for the exact version. Retirement means the version was superseded or became obsolete. Revocation means its source, content, or approval was withdrawn or invalidated. A terminal version can never become active again. Returning the same knowledge ID requires a strictly higher version with a fresh approval recorded after every earlier terminal decision. Lifecycle entries are append-only governance history; repository review must reject their deletion or rewriting. Each terminal decision must name an authorized approver, occur within that approver's authorization window, follow the original approval, and use a bounded reason for its state.

New Root Cause Explorer work receives only the active records returned by `loadRepositoryDiagnosticKnowledgeRegistry()`. Historical replay instead resolves the exact persisted `knowledgeId` and `version` through `resolveRepositoryDiagnosticKnowledgeVersion()`. That fixed-path resolver validates the complete registry, approval and registry digests, governance windows, and repository-owned source bytes before returning the immutable compiled record together with its current derived lifecycle state and terminal decision. Unknown IDs or versions fail closed, and a higher active version is never substituted for the exact historical version requested. Resolving a retired or revoked version is provenance recovery only: it does not reactivate the version, make it eligible for new exploration, or erase the current terminal decision. A revoked result therefore remains visibly revoked even when its exact historical bytes are available for integrity checking.

Knowledge, fact, branch, check, source, and approver IDs are opaque identifiers. Registry authoring accepts no branch title, branch description, check instruction, root-cause conclusion, workaround, resolution, or commitment prose. Instead every branch selects one bounded semantic template. The template compiles to fixed diagnostic-only title and description text for:

- authentication or authorization conditions;
- request validation or parameter handling;
- upstream service or dependency conditions;
- response data or shape conditions.

Changing the selected branch template changes the compiled knowledge and therefore invalidates the approval digest. Check rules separately select one of three bounded templates:

- compare response facts associated with at least two named branches;
- obtain missing response facts required by named branches;
- obtain a complete response body while preserving the evidence's existing request-binding provenance.

The compiler rejects unknown authoring fields. A fact-gap check must cite a fact required by its named branch. A response-completeness check must cite only the established source-completeness gap. The existing Slice 9 consumer still decides whether a real resolved gap or open-branch discrimination makes a compiled check executable.

The exported in-memory compiler and exact-version review helper exist for deterministic authoring checks and tests. Passing an object to either does not establish repository trust. Canonical new-run orchestration calls `loadRepositoryDiagnosticKnowledgeRegistry()`, which reads only the fixed committed JSON file and returns active records after verifying every approval digest plus the whole-registry digest. Historical replay calls `resolveRepositoryDiagnosticKnowledgeVersion()` for each exact persisted identity; it uses the same fixed registry and trust checks but can return a terminal record only with its current lifecycle state attached.

For an `approved_rule` source, the trusted loader also resolves its `repo://knowledge/sources/...` reference beneath the fixed `knowledge/sources/` root. It rejects a missing path, directory, symbolic link, root escape, or any file whose actual byte SHA-256 differs from `source.sha256`. Repository-owned source trust therefore includes deterministic verification of the committed source bytes.

Official documentation and other approved external references remain repository-reviewed HTTPS URL plus SHA-256 tuples. The loader does not fetch them at runtime. Their authority and pinned digest are governance decisions made during repository review, not a claim that SupportLoop revalidated remote bytes during each load.

The committed registry contains one authorized approver, one byte-verified repository source, and one active version of the spelling-fix result-state diagnostic record. The record uses exact equality against the official successful response example and cannot open its branch for other result-state values. It is the first approved diagnostic capability, not a diagnostic library. Any additional fact, branch, check, source, approver, version, or lifecycle decision still requires a separate reviewed repository change with recomputed approval and registry digests.

Repository review is the authority boundary for this stage. The loader does not authenticate Git commit signatures, decide that an organizational actor should be an approver, or prove that an external source still serves the bytes named by its recorded digest. Those are governance inputs to repository review, not conclusions inferred by Root Cause Explorer.

### Timeline semantics

Every Stage 1 Timeline step uses exactly one orchestration status:

- `completed`
- `skipped`
- `failed`

These statuses describe whether the investigation step executed. They do not replace domain-specific outcomes.

For example, Live Re-run still has its own four machine states:

- `reran`
- `no_search`
- `not_reproducible`
- `failed`

A re-run step can therefore be Timeline `completed` while its nested domain outcome is `no_search` or `not_reproducible`. A re-run step is Timeline `skipped` only when orchestration does not attempt that step, such as when no issue matched or no customer Playground URL was supplied. A re-run domain state of `failed` maps to Timeline `failed`.

Every skipped or failed step carries a reason.

The current Stage 1 Timeline for newly created version 2 investigations is:

1. `guided_intake`
2. `issue_matching`
3. `repository_state`
4. `match_confidence`
5. `reported_search_rerun`
6. `customer_search_rerun`
7. `request_comparison`
8. `response_shape_comparison`
9. `playground_evidence_relevance`
10. `next_best_action`
11. `customer_communication_strategy`
12. `root_cause_explorer`

If Issue Matching finds no candidate above the evidence floor, `issue_matching` is still `completed`, because the matcher did its job. Every downstream Stage 1 step is then persisted as `skipped` with the reason that no issue matched above the evidence floor.

If an issue matches but neither re-run produces a successful executable observation, `playground_evidence_relevance` is persisted as `skipped` with a factual zero-observation reason. Verdict then continues to Next Best Action and Customer Communication Strategy in the same invocation. No CSE judgment submission or resume command is required.

If one or more unique successful observations exist, Verdict stops after `response_shape_comparison`. It does not append a relevance result. A CSE-authored submission must pass the shared relevance validator and be persisted as one completed `playground_evidence_relevance` step before Verdict can resume. A completed relevance step may contain `deferred` judgments. `deferred` is a judgment state, not a Timeline status, so the Timeline step remains `completed`.

Canonical Verdict orchestration recognizes strict ordered Timeline phases:

- fresh evidence collection: only completed `guided_intake` is present;
- awaiting relevance: comparisons are complete and successful observations require judgment;
- relevance complete: a valid completed judgment step is present, or a factual zero-observation skip is ready to continue;
- awaiting Root Cause Explorer: a version 2 investigation has the complete 11-step Verdict prefix and only canonical Root Cause Explorer work remains;
- finalized: all 12 version 2 canonical steps are present exactly once, or all 11 legacy canonical steps are present exactly once.

No-match skip prefixes can be completed without rerunning matching. Gaps, duplicate IDs, reordering, invalid sequence numbers, malformed status mappings, historical relevance insertion, and attempts to resume a finalized artifact are rejected.

If an interrupted relevance-complete artifact already contains Next Best Action, resume recomputes the expected relevance-aware actions and scoped effects from the persisted relevance step. A consistent existing step is preserved exactly before Customer Communication Strategy is appended. Missing or inconsistent relevance effects, or actions that do not match the recomputed output, fail closed without mutating the artifact.

After Customer Communication Strategy, Verdict runs Root Cause Explorer automatically. One completed step contains exactly one exploration for each distinct response-owning re-run body. Same-cache request roles preserve one shared response identity; distinct cache keys remain distinct. If no successful re-run body exists, the step is factually `skipped`. If a body exists but no active knowledge matches its facts, the step is `completed` with the successful semantic outcome `insufficient_diagnostic_evidence`.

The Root Cause Explorer persistence boundary calls the shared Verdict phase validator before any write and accepts only the exact legal version 2 `awaiting_root_cause_explorer` checkpoint. `scripts/root-cause-explorer-cli.mjs` can append only the missing twelfth step after a genuine version 2 interruption. A legacy 11-step artifact is already finalized and cannot acquire Root Cause Explorer through ordinary recovery. On a version 2 finalized artifact, `--replay` validates the exact persisted evidence and selected knowledge meaning without writing the artifact. A second execution without replay is rejected.

### Replay evidence

The Timeline stores enough structured evidence to understand how the investigation reached its result without rerunning SupportLoop.

Issue Matching records:

- matcher query text;
- detected query engine;
- structured engine supplied by Intake when present;
- effective engine used for matching;
- query terms;
- production ranking;
- pre-multiplier BM25 ranking;
- per-term contributions;
- raw score;
- engine multiplier;
- final score;
- selected issue;
- exact corpus provenance.

Corpus provenance includes:

- path;
- SHA-256;
- byte size;
- modified timestamp;
- issue count.

The SHA-256 is the exact corpus identity. The modified timestamp is descriptive provenance, not identity.

Re-run steps persist execution provenance and the response evidence needed by downstream comparison.

When the reported and customer requests resolve to the same cache key, SupportLoop stores the response once and records a reference from the customer path to the reported-search observation. It does not persist the same response twice and present one observation as two.

The relevance step stores exactly one assessment per unique successful observation. A shared cache key remains one observation with every reported and customer role preserved. Each role scope receives exactly one CSE-confirmed judgment, and judgments for `reported_request` and `customer_request` may differ.

Judgment provenance includes `decisionSource: cse_confirmed` and `decidedAt`. Every non-null `behaviourUnderReview` carries its own source and reference to either `context.customerDescription` or the matched issue and corpus provenance. Identical observation identity never erases claim provenance.

Next Best Action and Customer Communication Strategy consume every persisted scoped judgment without changing its scope, state, or classification. Each downstream result records a `relevanceEffects` entry for every consumed scope, including the observation reference, judgment state, classification, evidence provenance, and the consumer-specific instruction. The persisted relevance step remains the source of truth.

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

Guided Intake owns evidence provenance because it knows whether evidence was:

- detected;
- supplied;
- skipped;
- invalid;
- not requested.

Intake creates the investigation artifact before the first Timeline step completes, then records the Guided Intake result into that artifact.

Current context keeps only the evidence categories that are live now. The full evidence-contract snapshot, including locked categories, is preserved inside the `guided_intake` Timeline result.

Intake prints one canonical downstream handoff:

```bash
node scripts/verdict.mjs --investigation 'data/investigations/<id>.json'
```

The old split handoff between Verdict and Re-run is no longer the canonical workflow. `scripts/rerun.mjs` remains available as a standalone manual and diagnostic entry point.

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

The normal direct matcher entry point remains available. Investigation orchestration can additionally supply a structured engine from Guided Intake so engine evidence does not need to be injected into query text.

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

Credential safety also applies to durable investigation artifacts. `api_key` query parameters are removed before customer request evidence becomes persisted investigation provenance, and the shared investigation writer defensively omits secret-named object properties.

If a Playground URL omits `engine`, SupportLoop uses the Playground default of `google`.

Other controls:

- monthly live-search cap: **200**;
- fresh local cache window: **7 days**;
- committed fixtures can demonstrate the path without an API key or search spend;
- one CLI invocation can send at most two live requests: one reported search and one customer-supplied search;
- there is no pagination loop or automatic retry;
- stale cached evidence is clearly labeled when it must be used as a fallback.

For no-credit validation, explicitly remove an exported key from the process environment:

```bash
env -u SERPAPI_KEY node scripts/verdict.mjs --investigation 'data/investigations/<id>.json'
```

This matters because a shell-level `SERPAPI_KEY` remains available even when `--env-file` is omitted.

### Customer vs reported search

When both paths run, SupportLoop performs two different comparisons:

- **Parameter comparison:** did the customer run the same request that was reported?
- **Response-shape comparison:** did the two responses return the same top-level result arrays and counts?

If both links resolve to the same cache key, SupportLoop treats them as one search with one stored response. It does not compare a response against itself and call that evidence. The customer re-run Timeline record references the reported-search observation instead of persisting a duplicate response payload.

If the requests differ, response differences are reported with an explicit warning that the parameter difference may explain the response difference.

## Playground evidence relevance

Executable Playground evidence is judged per unique successful re-run observation, not once for the whole investigation. Observation identity is the stored response owner plus cache key. Reported and customer paths with the same cache key therefore share one assessment while retaining both roles and scopes.

Each scoped CSE judgment has one of two states:

- `classified`
- `deferred`

The classifications are:

- `direct_reproduction_evidence`
- `relevant_baseline_evidence`
- `non_material_executable_context`

`deferred` is not a fourth classification. It means the CSE confirmed that the persisted observation does not expose enough semantic evidence to answer the behavioural question. It does not mean baseline evidence, non-material context, rerun failure, skipped orchestration, or evidence that the behaviour was absent.

Direct reproduction evidence is deliberately narrow:

> The referenced observation directly displayed the stated behaviour for that request at the recorded retrieval time.

It never silently becomes a conclusion that the customer's issue was reproduced. `observedBehaviour` is required only for `direct_reproduction_evidence`. It remains optional for the other two classifications and may be null for `deferred`.

Relevance and freshness are orthogonal. A stale cache entry may directly display a behaviour at its recorded retrieval time while remaining insufficient evidence about current behaviour. Cache age does not automatically change its relevance classification. Committed fixtures remain test and demo machinery and cannot support direct reproduction evidence.

SupportLoop does not infer relevance from request equality, response-shape counts, issue type, Match Confidence, repository state, or cache age. It does not extract a behavioural predicate or manufacture `cse_confirmed`, `behaviourUnderReview`, `deferred`, or a classification. The current capture boundary is an explicit CSE-authored JSON submission validated against the persisted Investigation artifact.

After that judgment is persisted, the two existing downstream consumers apply the frozen scope-preserving effects:

- customer-scoped direct evidence may describe only the exact observed behaviour for that request and recorded retrieval time, never that the customer's issue was reproduced;
- reported-scoped direct evidence remains limited to the issue-attached request and never transfers to the customer request;
- relevant baseline evidence directs the CSE to the remaining behavioural check and never becomes a reproduction claim;
- non-material executable context is explicitly excluded from evidence supporting the behaviour;
- deferred observations cannot support behavioural claims until sufficient semantic evidence exists;
- stale direct evidence is retrieval-time scoped and requires a fresh check before a current-behaviour claim;
- committed fixtures remain test or demo provenance and cannot support customer-facing empirical reproduction language.

This consumption does not reclassify an observation, merge scopes, or create new evidence. A direct judgment paired with fixture provenance fails closed even if an artifact was altered outside the approved submission and persistence path.

## Corpus and analysis tooling

The local corpus is built from **open issues only** in `serpapi/public-roadmap`.

The currently verified snapshot was pulled on **3 August 2026** and contains:

- **943** open issues;
- **479** issues with a Playground link, or **50.8%**;
- **189** distinct bracketed title prefixes;
- **37** unprefixed titles.

Because the corpus is open-only, absence from this snapshot is **not** evidence about closed issues. In particular, terminal labels such as `completed` and `wontfix` require separate closed-issue verification when repository-wide behavior matters.

Every investigation that performs Issue Matching records exact corpus provenance, including the SHA-256 of `data/issues.json`, so the ranking evidence can be tied to the precise snapshot used.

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

Use **Node.js 20.6+** for the commands shown below. The current scripts rely on the platform `fetch` API, and examples that load `.env.local` use Node's built-in `--env-file` flag.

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

### 2. Start a canonical investigation with Guided Intake

```bash
node scripts/intake.mjs "Google Shopping is returning duplicate results across pages"
```

If the Engine or Playground URL is missing, Intake asks only for the live evidence it can immediately use.

Intake creates:

```text
data/investigations/<id>.json
```

and prints the canonical continuation command:

```bash
node scripts/verdict.mjs --investigation 'data/investigations/<id>.json'
```

Dry-run the question selection without prompting:

```bash
node scripts/intake.mjs "Google Shopping is returning duplicate results across pages" --dry
```

### 3. Continue the canonical investigation

If a live re-run may be needed, expose your own SerpApi key as `SERPAPI_KEY`. One option is a local `.env.local` file:

```text
SERPAPI_KEY=your_key_here
```

Then run the handoff printed by Intake:

```bash
node --env-file=.env.local scripts/verdict.mjs \
  --investigation 'data/investigations/<id>.json'
```

The initial Verdict invocation has three legal outcomes:

1. no issue matches, so every downstream step including Playground Evidence Relevance is skipped with the existing no-match reason;
2. an issue matches but no successful re-run observation exists, so relevance is skipped factually and downstream guidance completes immediately;
3. one or more unique successful observations exist, so Verdict pauses after response comparison and prints the CSE judgment workflow.

For the third outcome, author a judgment submission JSON file outside SupportLoop. SupportLoop does not prefill semantic behaviours, classifications, deferred states, or CSE confirmation. Validate the explicit file:

```bash
node scripts/playground-evidence-relevance-submission.mjs \
  --investigation 'data/investigations/<id>.json' \
  --submission '<cse-judgment.json>'
```

Persist the same validated submission:

```bash
node scripts/playground-evidence-relevance-persistence.mjs \
  --investigation 'data/investigations/<id>.json' \
  --submission '<cse-judgment.json>'
```

Then resume Verdict:

```bash
node scripts/verdict.mjs \
  --investigation 'data/investigations/<id>.json' \
  --resume
```

Resume loads the persisted Timeline, validates its exact ordered phase, validates the completed relevance result through the shared Slice 1 contract, consumes each scoped relevance judgment, appends Next Best Action and Customer Communication Strategy, then executes Root Cause Explorer against already-owned re-run bodies and the fixed diagnostic knowledge registry. It never reruns matching, repository-state interpretation, Match Confidence, SerpApi, either re-run, request comparison, or response comparison. A finalized artifact rejects another resume before any append.

If execution was interrupted after Customer Communication Strategy but before Root Cause Explorer, recover only the missing canonical step:

```bash
env -u SERPAPI_KEY node scripts/root-cause-explorer-cli.mjs \
  --investigation 'data/investigations/<id>.json'
```

Validate a finalized historical Root Cause Explorer result read-only:

```bash
env -u SERPAPI_KEY node scripts/root-cause-explorer-cli.mjs \
  --investigation 'data/investigations/<id>.json' \
  --replay
```

Replay uses the persisted Response Body evidence references and exact selected knowledge versions from the Root Cause Explorer step. It does not use newly active knowledge to improve an old result. Legacy finalized investigations have no persisted Root Cause Explorer result to replay and are not silently upgraded.

The repository ignores `.env.local`. Never commit API keys.

Without a key, matching and repository-state interpretation still run. A re-run can also be served from a usable fixture or cache. An uncached request that needs a key fails safely rather than silently inventing a result.

For a deliberate no-credit investigation:

```bash
env -u SERPAPI_KEY node scripts/verdict.mjs \
  --investigation 'data/investigations/<id>.json'
```

Submission validation, relevance persistence, and Verdict resume do not perform live searches. Keeping `SERPAPI_KEY` unset during regression tests still provides defense against accidental credit use.

### 4. Inspect matcher candidates directly

```bash
node scripts/match.mjs "Google Shopping is returning duplicate results across pages"
```

### 5. Use direct Verdict mode for diagnostics

The original direct-query Verdict entry point remains available for manual diagnostics:

```bash
node scripts/verdict.mjs "Google Shopping is returning duplicate results across pages"
```

The investigation artifact flow is the canonical workflow when replayable provenance and CSE relevance judgment are required. Direct-query diagnostics do not create a replay artifact and therefore do not provide the pause, submission, persistence, or resume contract.

### 6. Run Re-run directly for manual diagnostics

```bash
node --env-file=.env.local scripts/rerun.mjs \
  "Google Shopping is returning duplicate results across pages" \
  --link "https://serpapi.com/playground?..."
```

Standalone Re-run remains useful for manual and debugging work, but the canonical Stage 1 workflow passes customer request evidence through the investigation artifact instead.

### 7. Run the no-credit regression suite

The repository owns regression coverage for the strict Verdict Timeline phase machine and the validate, persist, and resume lifecycle. The suite uses synthetic investigation artifacts and invokes the real submission, persistence, and Verdict runtime boundaries.

Run it with `SERPAPI_KEY` explicitly removed from the process environment:

```bash
env -u SERPAPI_KEY node --test \
  tests/verdict-timeline.test.mjs \
  tests/verdict-lifecycle.test.mjs \
  tests/playground-evidence-relevance-consumption.test.mjs \
  tests/response-body-evidence.test.mjs \
  tests/root-cause-explorer.test.mjs \
  tests/root-cause-explorer-lifecycle.test.mjs \
  tests/diagnostic-knowledge-registry.test.mjs
```

The lifecycle suites do not require `data/issues.json`, a committed re-run fixture, a local cache entry, or an API key. A successful resume therefore demonstrates that Verdict consumed the persisted Timeline checkpoint rather than rerunning matching or evidence collection. Coverage includes exact preservation of a valid partial Next Best Action, fail-closed rejection of missing or inconsistent partial consumption, automatic Root Cause Explorer persistence, genuine version 2 interrupted-prefix recovery, legacy matched and no-match finalization without implicit upgrade, direct persistence rejection of malformed prefixes, read-only replay from an isolated working directory, exact response identity, same-cache deduplication, distinct response preservation, factual no-body skips, result and evidence tampering, deliberately narrowed registry-selection provenance, zero-knowledge non-upgrade, and retired or revoked exact-version replay without reactivation. The canonical first-record regression covers the exact documented spelling-fix result-state match, the documented exact-spelling success non-match, bounded completeness-check emission, persistence, and exact version 1 replay. The Playground relevance consumer suite covers every frozen classification and judgment state, both scopes, same-cache role preservation, distinct-observation preservation, stale direct evidence, and fixture restrictions. The Response Body evidence suite covers the locked Intake boundary, provenance, existing re-run reference reuse, JSON and non-JSON locators, sanitization, invalid UTF-8, exact byte limits, source truncation provenance, and inert treatment of embedded content. The Root Cause Explorer consumer suite covers real locator resolution, exact JSON lexemes, non-JSON ranges, redaction and truncation gaps, approved diagnostic knowledge, bounded checks, replay validation, re-run identity, and the successful insufficient-evidence outcome. The diagnostic knowledge registry suite covers fixed-path loading from an isolated working directory, authorization and trust windows, deterministic repository-source byte verification, external-source non-fetch behavior, approval binding for bounded branch and binding-neutral check templates, terminal lifecycle decisions, exact historical version resolution without reactivation or version substitution, whole-registry integrity, and opaque identities.

## Repository layout

```text
SupportLoop/
├── knowledge/
│   └── diagnostic-knowledge-registry.json
├── fixtures/
│   └── ...                         # committed re-run fixture(s)
├── scripts/
│   ├── audit-status-combinations.mjs
│   ├── diagnostic-knowledge-registry.mjs
│   ├── fetch-issues.mjs
│   ├── inspect-corpus.mjs
│   ├── intake.mjs
│   ├── investigation.mjs
│   ├── match.mjs
│   ├── playground-evidence-relevance.mjs
│   ├── playground-evidence-relevance-consumption.mjs
│   ├── playground-evidence-relevance-submission.mjs
│   ├── playground-evidence-relevance-persistence.mjs
│   ├── rerun.mjs
│   ├── response-body-evidence.mjs
│   ├── root-cause-explorer-cli.mjs
│   ├── root-cause-explorer-lifecycle.mjs
│   ├── root-cause-explorer.mjs
│   ├── verdict-timeline.mjs
│   └── verdict.mjs
├── tests/
│   ├── support/
│   │   └── verdict-fixtures.mjs    # synthetic persisted artifact builders
│   ├── diagnostic-knowledge-registry.test.mjs
│   ├── playground-evidence-relevance-consumption.test.mjs
│   ├── response-body-evidence.test.mjs
│   ├── root-cause-explorer-lifecycle.test.mjs
│   ├── root-cause-explorer.test.mjs
│   ├── verdict-lifecycle.test.mjs  # validate, persist, resume CLI coverage
│   └── verdict-timeline.test.mjs   # strict phase and malformed-prefix coverage
└── data/                            # generated locally and gitignored
    ├── issues.json
    ├── prefixes.txt
    ├── investigations/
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
- turn a scoped direct-reproduction judgment into a claim that the customer's issue is reproduced;
- manufacture CSE confirmation, a behaviour under review, a deferred judgment, or a relevance classification;
- hide conflicting repository labels;
- compare one cached response against itself and call it corroboration;
- persist or reuse API keys found in Playground links;
- ask customers for evidence that has no live consumer;
- turn a skipped Timeline step into an implied conclusion;
- autonomously send customer replies.

The CLI footer states the governing boundary directly:

> This tool ranks candidates. The Customer Success Engineer decides.

## Current limitations and open design work

These are known boundaries of the current build, not hidden assumptions:

- **Open-issue corpus:** automated retrieval currently excludes closed issues.
- **Single-engine query detection:** a description naming multiple engines resolves to one detected engine.
- **Free-text engine detection:** engine-like phrases in ordinary title text can sometimes be resolved instead of the explicit first prefix. This is known matcher technical debt and is separate from Investigation Timeline work.
- **Multi-prefix issue titles:** engine extraction is based on the first bracketed title prefix, so issues carrying more than one engine prefix can be harder to match reliably.
- **Playground selection:** the issue re-run uses the first Playground link deterministically and reports when more than one exists.
- **CSE judgment authoring:** the current capture boundary is an explicit CSE-authored JSON file. SupportLoop validates and persists it but does not yet provide an interactive editor or another decided authoring surface.
- **Semantic evidence limits:** current re-run summaries may not expose enough response content to answer every behavioural question. A CSE can persist `deferred` without forcing a classification.
- **Response Body remains locked:** the deterministic evidence model, safe-ingestion foundation, and canonical Root Cause Explorer lifecycle exist, but Guided Intake cannot collect or persist an external body. The live lifecycle accepts only bodies already owned by re-run Timeline steps.
- **First diagnostic record is deliberately narrow:** the only active record recognizes one exact documented SerpApi spelling-fix result-state value. Other result-state values, missing values, other response fields, and other products are not covered.
- **Useful lifecycle consumption does not unlock collection:** the canonical lifecycle can persist and replay the first governed branch and bounded completeness check from an already-owned re-run body. Guided Intake still cannot collect an external Response Body, and the live lifecycle still accepts no external body.
- **Root-cause confirmation:** Root Cause Explorer remains diagnostic exploration. No contract exists yet for a persisted CSE-confirmed root-cause judgment.
- **Guidance, not drafted reply:** classification-aware relevance consumption constrains Next Best Action and Customer Communication Strategy, but SupportLoop still does not draft or send a customer reply.
- **`type: improvement` re-runs:** settled. Issue type does not gate Live Re-run eligibility. Improvement issues receive no special exclusion and no special execution path.

## Planned, not yet implemented

The following remain in SupportLoop's product scope but should not be mistaken for current capabilities:

- Official Documentation retrieval
- API Reference retrieval
- SDK examples for curl, Python, and JavaScript
- SerpApi Blog search
- Parameter Intelligence
- Code Review for pasted SDK snippets
- Investigation Summary
- Suggested Customer Reply
- Cost Estimator

Deferred beyond the first release:

- Interview Mode
- Ticket Simulator
- Learning Center
- Playground Builder

Persisted Playground relevance judgments have classification-aware, scope-preserving consumers in Next Best Action and Customer Communication Strategy. Root Cause Explorer now has a canonical append-only Timeline step, fixed-registry new-run orchestration, interruption recovery, and exact historical replay using response bodies SupportLoop already owns. The first reviewed diagnostic record proves useful canonical consumption for one exact SerpApi spelling-fix result-state response while a nearby documented success response remains non-matching. This proof does not change Guided Intake or the live evidence boundary. Any future external Response Body collection requires a separate design and repository review.

---

SupportLoop is designed to make a CSE **better informed, not less responsible**.
