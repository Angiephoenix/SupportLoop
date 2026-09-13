# Slice 14 - Governed Investigation Continuation

Status: implementation contract approved.

## Governing invariant

SupportLoop can continue investigating without pretending the old investigation was never finished.

A finalized Timeline v3 investigation remains immutable. Slice 14 creates a separate child `investigation_continuation` artifact. No continuation step is appended to the parent v3 Timeline and the parent artifact is never rewritten to add continuation metadata.

## Persistence and lineage

A continuation is stored beside its root investigation in `<investigation-id>.continuations/<continuation-id>.json`.

Each child persists:

- its own continuation UUID and ordinal;
- the exact finalized root investigation SHA-256;
- the exact finalized predecessor-continuation SHA-256, when one exists;
- one immutable bounded evidence action;
- its own six-stage Continuation Contract v1 Timeline.

Continuation Contract v1 is a linear chain. Only a finalized predecessor may receive a successor. Successor creation is protected by an atomic exclusive predecessor slot (`open(..., "wx")`). The slot is permanent after successful child creation. Therefore two concurrent creators cannot both observe an empty child set and create siblings. The second creator fails cleanly. Lineage verification is transitive: before creation, acquisition, request resolution, `rce_check` provenance resolution, resume, or replay may consume an ancestor, SupportLoop verifies every predecessor hash back to the root investigation. A changed older ancestor therefore invalidates all descendants before new evidence can be persisted. Hash continuity is necessary but not sufficient: before a finalized predecessor can be accepted and hashed into a successor, that predecessor and every finalized ancestor must also pass full deterministic continuation semantic validation. Descendant replay performs the same recursive semantic validation, so a hash-matching ancestor whose persisted lifecycle meaning is invalid is never canonized as trustworthy history.

## Six-stage Continuation Contract v1

1. `continuation_intake`
2. `evidence_acquisition`
3. `continuation_evidence_relevance`
4. `continuation_root_cause_explorer`
5. `continuation_next_best_action`
6. `continuation_customer_communication_strategy`

One continuation contains one CSE-approved evidence action. There are no autonomous loops, retries, parameter sweeps, or hidden follow-up actions.

## Clarification 5 - immutable intake before live mutation

`continuation_intake` is the immutable authoring contract for the child lifecycle. `artifact.context` is only its persisted mirror and may never drift independently. Before acquisition, relevance persistence, resume, or any lifecycle operation that consumes continuation context, SupportLoop runs the same deterministic intake validator used by finalized replay. The validator requires exact equality between the current immutable context and the original persisted `continuation_intake.inputs`, including trigger, target scopes, evidence subject, requested evidence action, and `originatingRce` provenance.

Any mismatch fails before network access, external-file ingestion, evidence persistence, relevance persistence, RCE execution, or downstream mutation. A changed Playground URL cannot cause a different live search to execute merely because `artifact.context` was edited after creation. A changed target scope cannot alter the relevance contract after intake. Resume never repairs or silently accepts such drift.

## Clarification 6 - semantic ancestor validity before successor canonization

A finalized predecessor is eligible for successor creation only if its bytes satisfy the recorded hash lineage and its complete deterministic continuation lifecycle replays successfully. SupportLoop validates the predecessor semantically before persisting that predecessor's SHA-256 in a new child and before acquiring the exclusive successor slot. An invalid predecessor therefore consumes no successor reservation.

The semantic check is recursive. Every finalized ancestor back to the root must replay under its own immutable intake, acquisition, relevance, RCE, knowledge, downstream, and terminal rules. Historical descendant validation uses the same shared finalized-continuation semantic validator. A descendant cannot make a corrupted ancestor trustworthy by recording the ancestor's already-corrupted hash. Exact bytes and valid historical meaning are both required.

## Clarification 7 - semantic validity of the finalized v3 root trust anchor

The finalized Timeline v3 root is itself subject to semantic admission before its SHA-256 can become continuation lineage authority. Structural finalization and byte identity are necessary but not sufficient. Before `createContinuation()` may reserve the root successor slot, and before any continuation lifecycle or replay operation may trust the recorded root hash, SupportLoop runs the existing canonical v3 historical validators read-only:

- canonical Root Cause Explorer historical validation against the exact persisted response evidence and exact historical diagnostic-knowledge versions;
- finalized Timeline v3 deterministic Next Best Action and Customer Communication Strategy validation from the persisted repository, relevance, and RCE context.

This root admission performs no network activity and no mutation. It reuses the canonical v3 replay validators rather than defining a continuation-specific interpretation of root validity. A root whose RCE semantics, RCE provenance, downstream actions, communication effects, inputs, or provenance no longer replay exactly cannot create C1 and cannot be trusted by an existing descendant, even when a descendant records the SHA-256 of those corrupted bytes. Root semantic validation occurs before successor reservation, so an invalid root consumes no root successor slot.

## Scope versus request identity

`reported_request` and `customer_request` remain relevance scopes/roles. They do not identify a concrete HTTP request.

Concrete request identity uses a typed `requestRef`:

```json
{
  "artifactKind": "investigation | continuation",
  "artifactId": "...",
  "stepId": "reported_search_rerun | customer_search_rerun | evidence_acquisition",
  "cacheKey": "..."
}
```

A continuation may target the `reported_request` scope while executing a new follow-up request. That follow-up does not become the original reported request. `targetScopes` records investigative intent only. Evidence-owned role eligibility is derived separately from the persisted request relationship. A request owns a relevance role only when its exact canonical request identity matches that root role; a same-cache identity may legitimately own both reported and customer roles.

## Clarification 1 - cross-observation evidence for relational behavior

The #3906 pagination report is relational. Page 2 alone cannot establish duplicate products across page 1 and page 2.

Slice 14 therefore admits a deterministic `prior_response_new_response_relation` evidence subject when `continuation_intake.evidenceSubject.kind` is `cross_observation_relation`.

The relation persists:

- the prior exact `requestRef`;
- the new continuation `requestRef`;
- both response identities;
- deterministic request-parameter comparison;
- deterministic response-shape comparison;
- `semanticConclusion: null`.

SupportLoop does not infer duplication or reproduction from these facts. The CSE may classify the persisted relation. For a relational continuation, a relevance submission aimed only at the new response is rejected. `direct_reproduction_evidence` is therefore a CSE judgment about the two-response relation, not a claim that page 2 alone proves a cross-page behavior. The relation also preserves the provenance of both observations so the same fixture, stale, request-binding, source-completeness, and scope boundaries continue to apply to the relational judgment. In Continuation Contract v1, admitting a relation subject does not independently admit either constituent Response Body to Root Cause Explorer. Relation subjects therefore factually skip Response Body RCE unless a future contract introduces an explicit, separately judged response subject. Slice 14 does not invent that second judgment.

## Acquisition Mode A - follow-up Playground execution

Mode: `playground_follow_up`.

SupportLoop reuses the existing rerun machinery:

- Playground parsing;
- API-key/newPara/no_cache stripping;
- canonical cache key;
- current cache/fixture freshness behavior;
- current monthly budget;
- at most one live request;
- no retry.

The resulting request is owned by the continuation `evidence_acquisition` step and gets its own typed `requestRef`. The sanitized response body is persisted in the child continuation as `continuation_rerun` Response Body evidence for deterministic replay.

## Acquisition Mode B - strongly bound external complete Response Body

Mode: `external_response_body`.

The CSE must identify one exact request already owned by the root investigation or a finalized ancestor continuation. SupportLoop does not infer request identity from similarity, issue number, engine, body contents, filename, or timing.

Only system-established or CSE-confirmed request binding may enter diagnostic continuation. Ambiguous/unbound evidence fails closed.

Existing Slice 8 safety rules remain authoritative: 2 MiB ceiling, no ingestion truncation, UTF-8 validation, deterministic sanitization/redaction, inert embedded content, explicit capture-time basis, explicit source completeness, and no raw-body persistence.

Automatic Search Inspect/archive request creation remains out of scope because body-only evidence cannot establish the archived request identity required by this contract.

## Clarification 2 - failed-acquisition terminal semantics

`evidence_acquisition` may fail once. There is no automatic retry.

On failure:

1. the failed acquisition is persisted exactly once;
2. relevance is factually skipped because no observation exists;
3. continuation RCE is factually skipped;
4. continuation Next Best Action is factually skipped;
5. continuation Customer Communication Strategy is factually skipped;
6. the continuation persists `continuation.terminalState = "failed_acquisition"` and is finalized/replayable.

Resume after a persisted acquisition failure never reruns acquisition. It only appends any missing factual skip steps required to reach the terminal six-stage artifact.

An explicit retry is a new CSE-created successor continuation whose predecessor is the finalized failed continuation.

## Clarification 3 - race-safe single-successor invariant

The linear-chain invariant is contractual, not best effort.

All immutable authoring and schema fields are validated before a predecessor slot is acquired. Invalid scope, trigger, evidence subject, acquisition mode, request-reference shape, Playground URL, external-evidence metadata, or `rce_check` provenance creates neither a slot nor a child artifact.

Only after that validation succeeds does SupportLoop atomically create an exclusive predecessor-successor slot. At most one slot can exist for each predecessor. A concurrent second creation receives an `EEXIST` conflict and fails without creating a sibling artifact.

If a process fails after reserving a slot but before committing the child, the orphaned reservation fails closed rather than allowing a competing sibling. Availability may require repair, but history cannot fork silently.

## Clarification 4 - exact-body equivalence basis

Response identity reuse does **not** mean raw-response-byte equality. Raw transport bytes are not retained for existing rerun responses and therefore cannot be compared later.

Slice 14 defines the equality basis `canonical_sanitized_json_v1`:

1. exact strong request binding is resolved first;
2. both the existing response value and supplied external JSON are reduced through the approved Response Body sanitization boundary;
3. the sanitized JSON data model is deterministically serialized with recursively sorted object keys;
4. a SHA-256 digest of each canonical sanitized representation is computed;
5. the equivalence basis name and both digests are persisted.

Only equal canonical digests under this named rule permit identity reuse.

When equivalence succeeds:

- the existing response identity remains the subject identity;
- no duplicate response record is created;
- the external evidence remains a continuation-owned capture/completeness attestation;
- continuation RCE may use that attestation representation while explicitly retaining the pre-existing subject response identity.

When equivalence does not succeed exactly under the approved rule, SupportLoop never merges by similarity. A strongly bound distinct external response receives a continuation subject identity under `bound_replayable_sanitized_content_v1`. That subject identity is composed from the exact bound `requestRef`, content kind, and a named replay-verifiable content digest: `canonical_sanitized_json_v1` for JSON or `sanitized_persisted_body_v1` for other accepted content. The raw transport SHA remains acquisition-time provenance only and is not the replay-validated response identity. Otherwise acquisition fails closed.

## Relevance gate

Every successful acquisition requires an explicit CSE-confirmed continuation relevance submission before diagnostic effects can influence downstream guidance.

The existing classifications remain available:

- `direct_reproduction_evidence`;
- `relevant_baseline_evidence`;
- `non_material_executable_context`;
- deferred judgment.

Every scope declared at continuation intake must receive exactly one explicit judgment. A judgment may not introduce a scope that intake did not target, and a reported-request judgment never transfers to customer-request scope merely because the evidence came from the same response or continuation. `direct_reproduction_evidence` and `relevant_baseline_evidence` are admitting classifications and therefore require that the persisted evidence subject actually owns that scope. A targeted scope that the evidence does not own may still receive an explicit `non_material_executable_context` or deferred exclusion judgment so scope coverage remains complete without silently transferring evidence. For a cross-observation relation, role eligibility is inherited from the exact prior request being compared, while the new follow-up request retains its own distinct `requestRef`.

Every continuation relevance judgment, including a deferred judgment, must carry `decisionSource: cse_confirmed`, a non-empty CSE rationale, and a canonical UTC `decidedAt` timestamp before state-specific semantic validation is applied.

Continuation consumption preserves the frozen provenance rules instead of weakening them in a parallel contract:

- committed-fixture evidence cannot be classified or consumed as `direct_reproduction_evidence`;
- stale direct evidence remains historical and time-scoped, and downstream guidance requires current evidence before it can be described as current;
- request binding and source completeness are copied into continuation effects without strengthening them;
- fixture-derived baseline evidence remains test or demo provenance rather than customer-facing empirical reproduction evidence;
- for a cross-observation relation, the restrictions apply to both the prior and the new observation.

For `trigger: rce_check`, continuation intake must carry the exact persisted originating artifact identity, response identity, check ID, diagnostic knowledge ID/version/approval digest, and evidence-gap references. SupportLoop validates that value against the actual root or ancestor RCE artifact before reserving a successor slot and again during replay. An arbitrary or incomplete `originatingRce` payload fails closed.

## RCE scope

Continuation RCE evaluates only a newly admitted `single_observation` continuation response subject. It never re-runs RCE over the root investigation's historical evidence, and a `cross_observation_relation` subject does not authorize Response Body RCE over either constituent response. RCE persists a `scopeAdmission` snapshot derived from relevance: admitting direct/baseline scopes are listed explicitly, while deferred and non-material scopes are persisted as exclusion boundaries. Every continuation diagnostic branch and discriminating check effect carries only the admitted scopes. Each effect also preserves the exact subject-response reference, the exact Response Body evidence reference, request-binding/capture/source-completeness/freshness provenance, the CSE relevance boundary that admitted it, and the full persisted diagnostic-knowledge records referenced by the branch or check, including their approved versions and approval digests. Continuation Next Best Action and Customer Communication Strategy carry those provenance-rich effects forward rather than collapsing them to identifiers. Downstream guidance therefore cannot detach a branch/check from the response, knowledge, freshness, completeness, request binding, or relevance scope that made it admissible.

New continuation execution uses diagnostic knowledge active at continuation execution time and persists the exact selected IDs, versions, approval digests, and lifecycle state. Replay resolves those exact historical versions.

The parent RCE and all parent downstream conclusions remain unchanged and historically replayable.

No continuation result can confirm root cause. Fact, diagnostic branch, discriminating check, and confirmed root cause remain distinct; confirmed root cause is always false in Slice 14 guidance.

## Downstream regeneration

Only continuation-scoped successors are produced:

- `continuation_next_best_action`;
- `continuation_customer_communication_strategy`.

The original v3 Next Best Action and Customer Communication Strategy are not rerun or edited.

The continuation guidance may consume the new CSE relevance judgment and new continuation RCE checkpoint. It cannot rematch the issue, reinterpret repository state, recompute Match Confidence, rerun original searches, or draft a customer reply.

## Interruption and recovery

Only legal ordered prefixes are resumable. Before any resume mutation, the immutable intake contract and all finalized ancestor semantics are validated read-only.

- after intake: resume may execute the exact persisted action;
- after successful acquisition: resume does not reacquire and waits for CSE relevance;
- after relevance: resume runs only continuation RCE and missing continuation guidance;
- after RCE: resume appends only missing guidance;
- after failed acquisition: resume only terminalizes factual skips;
- after six stages: resume is rejected.

All continuation writes use complete temporary files followed by atomic rename.

## Replay

Root v1/v2/v3 replay is unchanged and does not read continuation artifacts.

Continuation replay verifies:

- canonical finalized v3 root semantic replay before trusting the root as lineage authority;
- root hash;
- every predecessor hash transitively back to the root investigation;
- full deterministic semantic replay of every finalized predecessor and older ancestor, not only hash equality;
- legal six-stage contract;
- exact equality between immutable continuation context and the persisted `continuation_intake` inputs;
- the requested Playground action or external-evidence action against the persisted acquisition request identity;
- exact `rce_check` originating response/check/knowledge/gap provenance when applicable;
- persisted acquisition evidence;
- cross-observation relation, when applicable;
- exact persisted canonical equivalence basis for Mode B;
- CSE relevance subject, exact request-role eligibility, complete target-scope coverage, and rationale/decision-time provenance for every judgment;
- provenance-aware fixture/stale/request-binding/source-completeness restrictions;
- the expected RCE execution decision from the admitted evidence subject, including mandatory Response Body RCE skip for cross-observation relation subjects, plus the exact admitted/excluded scope join;
- exact historical diagnostic knowledge versions when RCE execution is required;
- recomputed RCE result with exact response, evidence-provenance, relevance-boundary, and diagnostic-knowledge provenance on every branch/check effect;
- recomputed continuation Next Best Action and Customer Communication Strategy from the recomputed RCE result.

A persisted RCE step cannot be changed from required completion to `skipped`, or from required skip to completion, merely by making downstream fields internally consistent. Replay derives whether RCE must run before validating its persisted result. Acquisition request identity, action URL, role ownership, subject response identity, relation identity, and external binding/equivalence decisions are also replay-validated read-only. For a distinct Mode B response, replay derives the subject identity from the exact bound request plus persisted sanitized/canonical content digest; it does not use the unavailable raw transport bytes as historical identity proof.

Replay performs no network request and no external-file re-ingestion.

## First implementation scope

Implemented in Slice 14:

- child continuation artifact and cryptographic lineage;
- race-safe linear successors;
- immutable intake validation before every live continuation mutation;
- recursive finalized-ancestor semantic validation before successor creation and descendant replay;
- full Mode A follow-up Playground execution;
- deterministic cross-observation relation evidence;
- narrow Mode B complete Response Body intake bound to an exact owned request;
- canonical sanitized exact-equivalence rule and persisted digest basis;
- replay-verifiable distinct external response identity based on bound request plus sanitized/canonical content digest;
- request-role eligibility separated from investigative target scope;
- CSE continuation relevance gate;
- continuation-only subject-aware RCE with provenance-complete branch/check effects;
- continuation-scoped downstream guidance;
- failed-acquisition terminal state;
- resume and replay.

Explicitly deferred:

- Search Inspect/archive request identity creation;
- autonomous troubleshooting;
- unbounded retry;
- generic parameter experiments;
- new diagnostic knowledge for demonstration;
- documentation retrieval;
- root-cause confirmation;
- customer-reply drafting;
- branching continuation graphs;
- v1/v2 continuation.
