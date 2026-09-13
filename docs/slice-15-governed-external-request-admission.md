# Slice 15 - Governed External Request Admission

Status: architecture approved with trust clarifications incorporated.

## Governing objective

SupportLoop may establish a trustworthy SupportLoop-owned request identity from a request that originated outside SupportLoop, so that later evidence may bind to that request without fabricated provenance.

Request admission is identity establishment. It is not evidence acquisition and is not a continuation action.

## Artifact and lifecycle

A request admission is a separate immutable-root-bound artifact:

`data/investigations/<investigation-id>.requests/<admission-id>.json`

It never mutates the finalized Timeline v3 root or any Slice 14 continuation.

Request Admission Contract v1 has two ordered stages:

1. `request_admission_intake`
2. `request_admission_resolution`

Only a finalized `admitted` resolution creates a usable request identity. Resolution is exactly-once: after read-only intake/root validation, SupportLoop acquires an exclusive per-admission resolution claim before appending the resolution step. A concurrent second resolver fails cleanly. An orphaned claim fails closed rather than permitting two finalized histories.

## Secret-free persistence boundary

For `cse_supplied_exact_url`, the raw URL is transient input only. It is parsed and credential-sanitized before any artifact, temporary file, intake step, source locator, loggable persistence value, or request-admission context is created.

Contract v1 credential carriers are query parameter names that normalize to `apikey` or `serpapikey` after ASCII lower-casing and removal of `_` and `-`. This covers `api_key`, `apikey`, `serpapi_key`, `serpapikey`, and case/hyphen variants. Every occurrence is removed before persistence.

The persisted sanitized request representation is structured rather than a raw URL: fixed method/scheme/host/port/path fields, a `queryPresent` bit, and the exact remaining credential-free raw query segments. This preserves empty query segments and other noncredential request distinctions without retaining secret-bearing source bytes.

The persisted credential record is an acquisition-time attestation only. It may record the policy version, normalized carrier names, and occurrence counts, but it never records secret values. Because raw secret-bearing bytes are intentionally discarded, replay does not claim to recompute whether a credential existed in the original input. Replay verifies only:

- the persisted request representation itself is credential-free;
- the redaction-attestation shape is legal for Contract v1;
- canonical request identity is recomputable from the persisted sanitized representation.

Unsafe or unparseable input fails before any request-admission file is written.

## Request scope, representation, and identity

These remain separate concepts.

- Request scope/role: `reported_request` or `customer_request`. Roles are relevance ownership claims, not request identifiers.
- Request representation: one source-specific representation of a request, for example a CSE-supplied exact URL or a future trusted archive assertion.
- Request identity: SupportLoop's deterministic credential-neutral canonical identity under a named/versioned identity contract.

An admitted request may exist without a relevance role. Roles require explicit bindings and never arise from `targetScopes` or similarity.

## Canonical identity: `serpapi_search_request_v1`

Contract v1 admits only exact GET requests for the SerpApi search endpoint.

### Authority and path

- Scheme is case-insensitive on input and must resolve to `https`; canonical scheme is `https`.
- Userinfo is forbidden.
- Host is case-insensitive on input and must resolve exactly to `serpapi.com`; canonical host is `serpapi.com`.
- Port may be omitted or explicitly `443`; canonical port is empty and does not distinguish those two forms. Any other port fails admission.
- Path is case-sensitive and must be the literal `/search.json`. Percent-encoded path spellings, dot-segment variants, alternate paths, and trailing slash variants are not admitted in Contract v1.
- Fragments are forbidden. Fragment text is not an HTTP request target and cannot participate in request identity.
- Literal ASCII control characters, DEL, and unescaped space in the supplied URL fail admission.

### Query parsing

The raw query is parsed without `URLSearchParams` identity semantics.

- Query absence and an explicitly present empty query are distinct through a persisted `queryPresent` bit.
- A non-empty query is split on literal `&` octets/characters. Empty segments are preserved.
- Each segment is split on its first literal `=`. Presence or absence of `=` is identity-bearing through `hasEquals`.
- `+` is decoded as U+0020 SPACE, following `application/x-www-form-urlencoded` query semantics.
- `%HH` escapes are decoded to octets. A `%` not followed by exactly two hexadecimal digits fails admission.
- Literal non-ASCII Unicode scalar values are encoded as UTF-8 octets before component decoding. Unpaired UTF-16 surrogates fail admission.
- The complete component octet stream must decode as valid UTF-8 with fatal error handling. Invalid UTF-8 fails admission.
- Unicode is not NFC/NFKC normalized. Distinct Unicode scalar sequences remain distinct.
- Empty names and empty values are allowed and identity-bearing.
- Credential-bearing pairs are removed only after exact component decoding identifies their names under the credential policy.

### Canonical query serialization

For every remaining query pair, name and value are re-encoded from UTF-8 using uppercase percent hex. Only RFC 3986 unreserved ASCII bytes `[A-Za-z0-9-._~]` remain literal. SPACE serializes as `%20`, never `+`.

Pairs are canonicalized as follows:

1. group pairs by decoded parameter name;
2. sort distinct name groups by the bytewise ASCII order of their canonical percent-encoded names;
3. preserve original occurrence order within one decoded-name group;
4. serialize each pair as canonicalName plus either:
   - nothing, when `hasEquals` is false; or
   - `=` plus canonicalValue, when `hasEquals` is true;
5. join pairs with `&`.

Therefore unique-name order is normalized, while duplicate-name value/occurrence order remains identity-bearing.

No omitted parameter is invented. In particular:

- no default `engine=google` is inserted;
- `no_cache` remains identity-bearing;
- unknown noncredential parameters remain identity-bearing;
- all approved API-key carriers are excluded from identity.

### Canonical request byte serialization

The canonical request fields are:

- method `GET`;
- scheme `https`;
- host `serpapi.com`;
- port empty;
- path `/search.json`;
- query-present flag `0` or `1`;
- decimal canonical query-pair count;
- canonical query string.

Contract v1 serializes those fields with UTF-8 netstrings. A netstring is the base-10 ASCII byte length with no leading zeroes except the single digit `0`, then `:`, the exact UTF-8 bytes, then `,`. SHA-256 values below are lowercase hexadecimal strings.

Let:

`payload = netstring("GET") || netstring("https") || netstring("serpapi.com") || netstring("") || netstring("/search.json") || netstring(queryPresent ? "1" : "0") || netstring(decimalPairCount) || netstring(canonicalQuery)`

Let the canonical-request domain separator be the UTF-8 bytes:

`SupportLoop:canonical_request:serpapi_search_request_v1\0`

Then:

`canonicalRequestSha256 = SHA256(domainSeparator || payload)`

Let the request-subject domain separator be:

`SupportLoop:request_subject:serpapi_search_request_v1\0`

Then:

`requestSubjectId = "request_" + lowercaseHex(SHA256(requestSubjectDomain || ASCII(lowercaseHex(canonicalRequestSha256Bytes))))`

Equivalently, the second hash consumes the 64 lowercase ASCII hexadecimal characters persisted as `canonicalRequestSha256`; it does not consume the first hash's 32 raw bytes.

The formulas are Contract v1 semantics, not implementation-library behavior.

## Source trust model

### `cse_supplied_exact_url`

Trust level: `cse_confirmed`.

The CSE explicitly attests that the supplied request representation is exact rather than reconstructed. Required provenance includes a non-empty rationale and canonical UTC `decidedAt`.

This proves only the CSE-confirmed representation. It does not prove SupportLoop independently observed the historical request or response.

### `system_established_archive`

Trust level: `system_established`.

This provenance may only be produced by a fixed SupportLoop trusted-adapter registry. Callers cannot pass arbitrary adapter code/results and cannot self-declare `system_established`.

Contract v1 defines an adapter assertion shape including:

- fixed adapter ID and version;
- stable source locator;
- exact request representation;
- request capture provenance when available;
- source assertion digest;
- optional response association to the same archive record.

No production trusted archive adapter ships in the first implementation. Production `system_established_archive` request admission therefore fails closed. Test helpers may validate the adapter assertion contract but cannot persist production `system_established` admissions.

A future production adapter must also implement a race-safe exclusive source-assertion claim keyed by `(adapterId, adapterVersion, sourceLocator)` before system-established persistence. The claim must prevent the same immutable archive record from being canonized concurrently as contradictory request identities. Until such an adapter and claim exist, production system-established archive admission remains disabled.

## Role bindings

Role binding is separate from identity and source trust.

A CSE role binding contains:

- one of `reported_request` or `customer_request`;
- `decisionSource: cse_confirmed`;
- non-empty rationale;
- canonical UTC `decidedAt`.

Duplicate role bindings are forbidden. A request may be admitted with no role binding. Identity equality never merges or transfers role bindings.

## Admission semantic validation before consumption

Every consumer of a finalized admitted request must run the same shared deterministic Request Admission semantic validator read-only before recording the admission artifact digest, constructing/accepting its `requestRef`, ingesting external evidence, performing source/network work, or mutating a continuation.

The validator checks at minimum:

- canonical finalized-v3 root semantic replay;
- recorded root SHA-256;
- immutable context equals `request_admission_intake.inputs`;
- legal source-trust provenance;
- credential-free persisted sanitized representation;
- legal acquisition-time redaction-attestation shape;
- canonical request recomputation;
- identity scheme/version;
- canonical request serialization/digest;
- `requestSubjectId`;
- explicit role bindings;
- CSE provenance or trusted-adapter provenance;
- legal two-stage lifecycle;
- terminal `admitted` outcome.

A corrupted admission cannot become trustworthy merely because a later continuation hashes its current bytes.

## Request references and Slice 14 composition

A finalized admitted request is referenced as:

- `artifactKind: request_admission`;
- admission artifact ID;
- `stepId: request_admission_resolution`;
- `requestSubjectId`;
- `canonicalRequestSha256`;
- finalized admission artifact SHA-256.

Before a continuation accepts that reference, it semantically validates the admission and requires every field and artifact hash to match.

This dependency remains part of continuation history even when Mode B evidence acquisition fails. A finalized `failed_acquisition` continuation that names a `request_admission` requestRef must replay-validate the referenced admission before the failed acquisition record or factual downstream skips can be accepted. The same validation is therefore inherited by predecessor semantic validation during successor creation and by recursive ancestor replay. Failure to acquire a response never weakens or drops the historical claim about which admitted request was attempted.

Mode B remains the evidence bridge. It still requires strong binding. Slice 15 only adds a new valid request owner after admission semantics are proven.

An admitted request has no existing response body by default. Therefore the first external body bound to it cannot claim response-identity reuse. It receives the existing Slice 14 replay-verifiable distinct external-response identity derived from the exact requestRef plus persisted sanitized/canonical response content digest.

Mode A is unchanged.

## Execution semantics

Request admission performs no HTTP request.

The first implementation does not execute admitted requests. A live executor would be a separate future capability and must prove that it executes the exact supported admitted request semantics rather than silently applying rerun transformations such as default insertion or `no_cache` stripping.

## Historical semantics

Request identity is independent from observation time.

A historical archived request remains historical. A later response attached to it retains its own capture/freshness provenance. A future live response to the same admitted request would be a new observation, not a rewrite of the historical response.

## Same-request equivalence and multiple attestations

Two admission artifacts attest the same credential-neutral request subject only when all of these match exactly:

- identity scheme/version;
- `requestSubjectId`;
- `canonicalRequestSha256`.

Provenance and role bindings remain separate even when identity matches.

Different identities never merge by similarity.

Because production archive admission is disabled initially, the race-safe contradiction invariant for one archive source locator is enforced only when a real trusted adapter ships with the required exclusive source-assertion claim.

## Fail-closed rules

Admission fails without usable request ownership when:

- raw input is unsafe or unparseable;
- a secret-bearing representation cannot be sanitized before persistence;
- scheme, authority, port, path, method, or fragment violates Contract v1;
- percent escapes are malformed;
- decoded query bytes are invalid UTF-8;
- method/body/header semantics required by the actual request are unavailable;
- the CSE says the representation was reconstructed rather than exact;
- source provenance is incomplete or contradictory;
- an external caller attempts to self-promote to `system_established`;
- a production archive admission is requested while no trusted registered adapter/source-claim mechanism exists;
- canonical request identity cannot be recomputed exactly;
- the finalized v3 root no longer semantically replays;
- the admission artifact is semantically invalid or tampered before consumption.

A response body never establishes request identity.

## First implementation scope

Implement:

- immutable `external_request_admission` artifact;
- Request Admission Contract v1 two-stage lifecycle;
- secret-free CSE exact-URL pre-persistence boundary;
- `serpapi_search_request_v1` canonicalization and domain-separated identities;
- explicit CSE source provenance and role bindings;
- finalized admission replay/semantic validator;
- typed admitted-request reference with finalized artifact digest;
- Mode B strong binding to a semantically valid admitted request;
- continuation creation/acquisition validation before mutation or body ingestion;
- generic trusted archive assertion schema validation;
- production `system_established_archive` disabled until a real fixed adapter registry entry and race-safe source assertion claim ship;
- read-only replay.

Explicitly deferred:

- Search Inspect networking/authentication;
- production archive adapters;
- curl/Postman/SDK parsing;
- generic HTTP or SDK execution;
- admitted-request live execution;
- POST/header/body request identity;
- account/principal equivalence;
- arbitrary parameter reconstruction;
- chained-token semantics for #4078;
- richer #3906 relation semantics;
- autonomous troubleshooting;
- new diagnostic knowledge;
- documentation retrieval;
- root-cause confirmation;
- customer reply drafting.
