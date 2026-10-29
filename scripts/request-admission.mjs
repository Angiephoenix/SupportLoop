// scripts/request-admission.mjs
// Slice 15 governed external request admission.
// Raw CSE input is transient and credential-sanitized before persistence.

import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { TextDecoder, TextEncoder, isDeepStrictEqual } from 'node:util';
import path from 'node:path';

import {
  assertFinalizedV3RootSemanticReplay,
  assertRootSnapshotCurrent,
  loadFinalizedV3Investigation,
  sha256Text,
} from './continuation.mjs';
import { sanitizeForPersistence } from './investigation.mjs';

export const REQUEST_ADMISSION_SCHEMA_VERSION = 1;
export const REQUEST_ADMISSION_KIND = 'external_request_admission';
export const REQUEST_ADMISSION_CONTRACT_VERSION = 1;
export const REQUEST_ADMISSION_INTAKE_STEP_ID = 'request_admission_intake';
export const REQUEST_ADMISSION_RESOLUTION_STEP_ID = 'request_admission_resolution';
export const REQUEST_ADMISSION_PHASE_AWAITING_RESOLUTION = 'awaiting_resolution';
export const REQUEST_ADMISSION_PHASE_FINALIZED = 'finalized';
export const REQUEST_ADMISSION_TERMINAL_ADMITTED = 'admitted';
export const REQUEST_ADMISSION_SOURCE_CSE_EXACT_URL = 'cse_supplied_exact_url';
export const REQUEST_ADMISSION_SOURCE_SYSTEM_ARCHIVE = 'system_established_archive';
export const REQUEST_ADMISSION_TRUST_CSE_CONFIRMED = 'cse_confirmed';
export const REQUEST_ADMISSION_TRUST_SYSTEM_ESTABLISHED = 'system_established';
export const SERPAPI_REQUEST_IDENTITY_SCHEME = 'serpapi_search_request_v1';
export const SERPAPI_CREDENTIAL_POLICY_VERSION = 'serpapi_query_credentials_v1';
export const REQUEST_ADMISSION_REPRESENTATION_KIND = 'credential_sanitized_exact_url_v1';
export const TRUSTED_ARCHIVE_ASSERTION_CONTRACT_VERSION = 1;
export const TRUSTED_ARCHIVE_ADAPTER_REGISTRY = Object.freeze([]);

const CANONICAL_REQUEST_DOMAIN = 'SupportLoop:canonical_request:serpapi_search_request_v1\0';
const REQUEST_SUBJECT_DOMAIN = 'SupportLoop:request_subject:serpapi_search_request_v1\0';
const ALLOWED_ROLES = new Set(['reported_request', 'customer_request']);
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });
const UTF8 = new TextEncoder();
const UNRESERVED = /^[A-Za-z0-9._~-]$/;

function clone(value) { return JSON.parse(JSON.stringify(value)); }
function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = Object.getPrototypeOf(value);
  return p === Object.prototype || p === null;
}
function requireString(value, label) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${label} must be a non-empty string`);
  return value;
}
function requireSha256(value, label) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error(`${label} must be a lowercase SHA-256`);
  return value;
}
function requireUuid(value, label) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) {
    throw new Error(`${label} must be a canonical UUID v4`);
  }
  return value;
}
function canonicalTimestamp(value, label) {
  requireString(value, label);
  const d = new Date(value);
  if (Number.isNaN(d.getTime()) || d.toISOString() !== value) throw new Error(`${label} must be a canonical UTC timestamp`);
  return value;
}
function isoNow(now = new Date()) { return now instanceof Date ? now.toISOString() : new Date(now).toISOString(); }
function sha256(value) { return createHash('sha256').update(value).digest('hex'); }

function normalizeCredentialCarrierName(name) {
  return String(name).replace(/[A-Z]/g, (c) => c.toLowerCase()).replaceAll('_', '').replaceAll('-', '');
}
function isCredentialCarrier(name) {
  const n = normalizeCredentialCarrierName(name);
  return n === 'apikey' || n === 'serpapikey';
}
function carrierLabel(name) { return normalizeCredentialCarrierName(name) === 'serpapikey' ? 'serpapikey' : 'apikey'; }

function parseAbsoluteSerpApiUrl(rawUrl) {
  requireString(rawUrl, 'external request URL');
  if (/[\u0000-\u001f\u007f ]/.test(rawUrl)) throw new Error('external request URL contains a literal ASCII control, DEL, or space');
  const match = rawUrl.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?([^#]*))?(#.*)?$/u);
  if (!match) throw new Error('external request URL is not a supported absolute URL');
  if (match[6] !== undefined) throw new Error('external request URL fragments are not admitted');
  if (match[1].toLowerCase() !== 'https') throw new Error('external request URL scheme must be https');
  const authority = match[2];
  if (authority.includes('@')) throw new Error('external request URL userinfo is not admitted');
  if (authority.includes('[') || authority.includes(']')) throw new Error('external request URL host is not supported');
  const colonCount = [...authority].filter((c) => c === ':').length;
  if (colonCount > 1) throw new Error('external request URL authority is not supported');
  const colon = authority.lastIndexOf(':');
  const rawHost = colon === -1 ? authority : authority.slice(0, colon);
  const rawPort = colon === -1 ? null : authority.slice(colon + 1);
  if (rawHost.toLowerCase() !== 'serpapi.com') throw new Error('external request URL host must be serpapi.com');
  if (rawPort !== null && rawPort !== '443') throw new Error('external request URL port must be omitted or 443');
  if (match[3] !== '/search.json') throw new Error('external request URL path must be the literal /search.json');
  return { queryPresent: match[4] !== undefined, rawQuery: match[5] ?? '' };
}

function hexValue(code) {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 65 + 10;
  if (code >= 97 && code <= 102) return code - 97 + 10;
  return -1;
}
function decodeFormComponent(raw, label) {
  const bytes = [];
  for (let i = 0; i < raw.length;) {
    const code = raw.charCodeAt(i);
    if (code === 0x25) {
      if (i + 2 >= raw.length) throw new Error(`${label} contains a malformed percent escape`);
      const hi = hexValue(raw.charCodeAt(i + 1));
      const lo = hexValue(raw.charCodeAt(i + 2));
      if (hi < 0 || lo < 0) throw new Error(`${label} contains a malformed percent escape`);
      bytes.push((hi << 4) | lo); i += 3; continue;
    }
    if (code === 0x2b) { bytes.push(0x20); i += 1; continue; }
    const cp = raw.codePointAt(i);
    if (cp >= 0xd800 && cp <= 0xdfff) {
      throw new Error(`${label} contains an unpaired Unicode surrogate`);
    }
    const ch = String.fromCodePoint(cp);
    bytes.push(...UTF8.encode(ch));
    i += ch.length;
  }
  try { return UTF8_FATAL.decode(Uint8Array.from(bytes)); }
  catch { throw new Error(`${label} is not valid UTF-8 after percent decoding`); }
}
function encodeCanonical(value) {
  let out = '';
  for (const byte of UTF8.encode(value)) {
    const ch = String.fromCharCode(byte);
    out += byte < 0x80 && UNRESERVED.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}
function parseAndSanitizeSegments(segments) {
  const pairs = [], safeRawSegments = [], credentialOccurrences = new Map();
  for (const [sourceIndex, rawSegment] of segments.entries()) {
    const eq = rawSegment.indexOf('=');
    const hasEquals = eq !== -1;
    const rawName = hasEquals ? rawSegment.slice(0, eq) : rawSegment;
    const rawValue = hasEquals ? rawSegment.slice(eq + 1) : '';
    const name = decodeFormComponent(rawName, 'query parameter name');
    const value = decodeFormComponent(rawValue, 'query parameter value');
    if (isCredentialCarrier(name)) {
      const label = carrierLabel(name);
      credentialOccurrences.set(label, (credentialOccurrences.get(label) ?? 0) + 1);
      continue;
    }
    pairs.push({ name, value, hasEquals, sourceIndex });
    safeRawSegments.push(rawSegment);
  }
  return { pairs, safeRawSegments, credentialOccurrences };
}
function parseAndSanitizeQuery(rawQuery) {
  if (rawQuery === '') return { pairs: [], safeRawSegments: [], credentialOccurrences: new Map() };
  return parseAndSanitizeSegments(rawQuery.split('&'));
}
function canonicalizePairs(pairs) {
  const groups = new Map();
  for (const pair of pairs) {
    if (!groups.has(pair.name)) groups.set(pair.name, []);
    groups.get(pair.name).push(pair);
  }
  const names = [...groups.keys()].sort((a, b) => {
    const ea = encodeCanonical(a), eb = encodeCanonical(b);
    return ea < eb ? -1 : ea > eb ? 1 : 0;
  });
  const out = [];
  for (const name of names) for (const p of groups.get(name)) out.push({ name: p.name, value: p.value, hasEquals: p.hasEquals });
  return out;
}
function serializeCanonicalQuery(pairs) {
  return pairs.map((p) => p.hasEquals ? `${encodeCanonical(p.name)}=${encodeCanonical(p.value)}` : encodeCanonical(p.name)).join('&');
}
function netstring(value) {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([Buffer.from(String(bytes.length), 'ascii'), Buffer.from(':'), bytes, Buffer.from(',')]);
}
function identityFor(queryPresent, canonicalPairs) {
  const canonicalQuery = serializeCanonicalQuery(canonicalPairs);
  const queryPairCount = canonicalPairs.length;
  const payload = Buffer.concat([
    netstring('GET'), netstring('https'), netstring('serpapi.com'), netstring(''),
    netstring('/search.json'), netstring(queryPresent ? '1' : '0'),
    netstring(String(queryPairCount)), netstring(canonicalQuery),
  ]);
  const canonicalRequestSha256 = sha256(Buffer.concat([Buffer.from(CANONICAL_REQUEST_DOMAIN), payload]));
  const requestSubjectId = `request_${sha256(Buffer.concat([Buffer.from(REQUEST_SUBJECT_DOMAIN), Buffer.from(canonicalRequestSha256, 'ascii')]))}`;
  return {
    identityScheme: SERPAPI_REQUEST_IDENTITY_SCHEME,
    canonicalRequest: {
      method: 'GET', scheme: 'https', host: 'serpapi.com', port: '', path: '/search.json',
      queryPresent, queryPairCount, queryPairs: canonicalPairs, canonicalQuery,
    },
    canonicalRequestSha256,
    requestSubjectId,
  };
}
function credentialAttestation(map) {
  return {
    policyVersion: SERPAPI_CREDENTIAL_POLICY_VERSION,
    performedBeforePersistence: true,
    rawInputRetained: false,
    replayVerification: 'attestation_only_raw_input_discarded',
    excludedCarriers: [...map.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([normalizedName, occurrences]) => ({ carrier: 'query_parameter', normalizedName, occurrences })),
  };
}
function assertCredentialAttestation(value) {
  if (!isPlainObject(value)) throw new Error('credentialSanitization must be a plain object');
  const keys = Object.keys(value).sort();
  const expected = ['excludedCarriers','performedBeforePersistence','policyVersion','rawInputRetained','replayVerification'].sort();
  if (!isDeepStrictEqual(keys, expected)) throw new Error('credentialSanitization contains unsupported fields');
  if (value.policyVersion !== SERPAPI_CREDENTIAL_POLICY_VERSION || value.performedBeforePersistence !== true || value.rawInputRetained !== false || value.replayVerification !== 'attestation_only_raw_input_discarded') throw new Error('credentialSanitization attestation is not canonical');
  if (!Array.isArray(value.excludedCarriers)) throw new Error('credentialSanitization.excludedCarriers must be an array');
  const seen = new Set();
  for (const item of value.excludedCarriers) {
    if (!isPlainObject(item) || item.carrier !== 'query_parameter' || !['apikey','serpapikey'].includes(item.normalizedName) || !Number.isInteger(item.occurrences) || item.occurrences <= 0 || seen.has(item.normalizedName)) throw new Error('credential carrier attestation is invalid');
    seen.add(item.normalizedName);
  }
}

export function prepareCseExactUrlForAdmission(rawUrl) {
  const parsed = parseAbsoluteSerpApiUrl(rawUrl);
  const query = parseAndSanitizeQuery(parsed.rawQuery);
  const canonicalPairs = canonicalizePairs(query.pairs);
  return {
    sanitizedRepresentation: {
      kind: REQUEST_ADMISSION_REPRESENTATION_KIND,
      method: 'GET',
      scheme: 'https',
      host: 'serpapi.com',
      port: '',
      path: '/search.json',
      queryPresent: parsed.queryPresent,
      querySegments: query.safeRawSegments,
    },
    credentialSanitization: credentialAttestation(query.credentialOccurrences),
    ...identityFor(parsed.queryPresent, canonicalPairs),
  };
}
export function canonicalizePersistedSanitizedRequest(value) {
  if (!isPlainObject(value) || value.kind !== REQUEST_ADMISSION_REPRESENTATION_KIND) throw new Error('sanitized request representation kind is not supported');
  const expectedKeys = ['host','kind','method','path','port','queryPresent','querySegments','scheme'].sort();
  if (!isDeepStrictEqual(Object.keys(value).sort(), expectedKeys)) throw new Error('sanitized request representation contains unsupported fields');
  if (value.method !== 'GET' || value.scheme !== 'https' || value.host !== 'serpapi.com' || value.port !== '' || value.path !== '/search.json' || typeof value.queryPresent !== 'boolean' || !Array.isArray(value.querySegments)) throw new Error('sanitized request representation is not canonical');
  if (!value.queryPresent && value.querySegments.length !== 0) throw new Error('query segments cannot exist when queryPresent is false');
  for (const [index, segment] of value.querySegments.entries()) {
    if (typeof segment !== 'string') throw new Error(`sanitized request querySegments[${index}] must be a string`);
    if (/[\u0000-\u001f\u007f ]/.test(segment)) throw new Error('sanitized request query segment contains an unsafe literal character');
  }
  const parsed = parseAndSanitizeSegments(value.querySegments);
  if (parsed.credentialOccurrences.size !== 0) throw new Error('persisted sanitized request representation contains a credential carrier');
  const canonicalPairs = canonicalizePairs(parsed.pairs);
  return {
    sanitizedRepresentation: clone(value),
    credentialSanitization: credentialAttestation(new Map()),
    ...identityFor(value.queryPresent, canonicalPairs),
  };
}

function normalizeCseDecision(value, label) {
  if (!isPlainObject(value)) throw new Error(`${label} must be a plain object`);
  if (!isDeepStrictEqual(Object.keys(value).sort(), ['decidedAt','decisionSource','rationale'].sort())) throw new Error(`${label} contains unsupported fields`);
  if (value.decisionSource !== 'cse_confirmed') throw new Error(`${label}.decisionSource must be cse_confirmed`);
  return { decisionSource: 'cse_confirmed', rationale: requireString(value.rationale, `${label}.rationale`), decidedAt: canonicalTimestamp(value.decidedAt, `${label}.decidedAt`) };
}
function normalizeCseSourceProvenance(value) {
  if (!isPlainObject(value)) throw new Error('sourceProvenance must be a plain object');
  if (!isDeepStrictEqual(Object.keys(value).sort(), ['decidedAt','decisionSource','rationale','representationBasis'].sort())) throw new Error('sourceProvenance contains unsupported fields');
  if (value.representationBasis !== 'verbatim_exact') throw new Error('sourceProvenance.representationBasis must be verbatim_exact; reconstructed requests are not admissible');
  return { ...normalizeCseDecision({ decisionSource: value.decisionSource, rationale: value.rationale, decidedAt: value.decidedAt }, 'sourceProvenance'), representationBasis: 'verbatim_exact' };
}
function normalizeRoleBindings(roleBindings = []) {
  if (!Array.isArray(roleBindings)) throw new Error('roleBindings must be an array');
  const seen = new Set();
  return roleBindings.map((binding, i) => {
    if (!isPlainObject(binding) || !isDeepStrictEqual(Object.keys(binding).sort(), ['decidedAt','decisionSource','rationale','role'].sort())) throw new Error(`roleBindings[${i}] contains unsupported fields`);
    const role = requireString(binding.role, `roleBindings[${i}].role`);
    if (!ALLOWED_ROLES.has(role) || seen.has(role)) throw new Error('roleBindings contain an unsupported or duplicate role');
    seen.add(role);
    return { role, ...normalizeCseDecision({ decisionSource: binding.decisionSource, rationale: binding.rationale, decidedAt: binding.decidedAt }, `roleBindings[${i}]`) };
  });
}

export function validateTrustedArchiveAdapterAssertion(value) {
  if (!isPlainObject(value)) throw new Error('trusted archive assertion must be a plain object');
  const expected = ['adapterId','adapterVersion','contractVersion','exactRequestUrl','requestCapturedAt','responseAssociation','retrievedAt','sourceAssertionSha256','sourceLocator'].sort();
  if (!isDeepStrictEqual(Object.keys(value).sort(), expected)) throw new Error('trusted archive assertion contains unsupported fields');
  if (value.contractVersion !== TRUSTED_ARCHIVE_ASSERTION_CONTRACT_VERSION) throw new Error('trusted archive assertion contract version is not supported');
  requireString(value.adapterId, 'trusted archive adapterId');
  requireString(value.adapterVersion, 'trusted archive adapterVersion');
  requireString(value.sourceLocator, 'trusted archive sourceLocator');
  requireString(value.exactRequestUrl, 'trusted archive exactRequestUrl');
  canonicalTimestamp(value.retrievedAt, 'trusted archive retrievedAt');
  if (value.requestCapturedAt !== null) canonicalTimestamp(value.requestCapturedAt, 'trusted archive requestCapturedAt');
  requireSha256(value.sourceAssertionSha256, 'trusted archive sourceAssertionSha256');
  if (value.responseAssociation !== null) {
    if (!isPlainObject(value.responseAssociation) || !isDeepStrictEqual(Object.keys(value.responseAssociation).sort(), ['recordId','responseCapturedAt'])) throw new Error('trusted archive responseAssociation is invalid');
    requireString(value.responseAssociation.recordId, 'trusted archive responseAssociation.recordId');
    if (value.responseAssociation.responseCapturedAt !== null) canonicalTimestamp(value.responseAssociation.responseCapturedAt, 'trusted archive responseAssociation.responseCapturedAt');
  }
  return clone(value);
}

function admissionDir(rootState) { return path.join(path.dirname(rootState.filePath), `${rootState.artifact.investigation.id}.requests`); }
export function requestAdmissionPath(rootState, admissionId) {
  requireUuid(admissionId, 'request admission ID');
  return path.join(admissionDir(rootState), `${admissionId}.json`);
}
async function acquireResolutionClaim(admissionState, now) {
  const dir = path.join(path.dirname(admissionState.filePath), '.resolutions');
  await mkdir(dir, { recursive: true });
  const claimPath = path.join(
    dir,
    `${admissionState.artifact.admission.id}.json`
  );
  let handle;
  try {
    handle = await open(claimPath, 'wx', 0o600);
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new Error('request admission resolution has already been claimed');
    }
    throw error;
  }
  try {
    await handle.writeFile(
      `${JSON.stringify({
        admissionId: admissionState.artifact.admission.id,
        claimedAt: isoNow(now),
      }, null, 2)}\n`,
      'utf8'
    );
    await handle.sync();
  } finally {
    await handle.close();
  }
  return claimPath;
}

async function saveRequestAdmission(filePath, artifact, { now = new Date() } = {}) {
  artifact.admission.updatedAt = isoNow(now);
  const persisted = sanitizeForPersistence(artifact);
  await mkdir(path.dirname(filePath), { recursive: true });
  const temp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  try { await writeFile(temp, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8'); await rename(temp, filePath); }
  finally { await rm(temp, { force: true }).catch(() => {}); }
}
function assertEnvelope(artifact) {
  if (!isPlainObject(artifact) || artifact.schemaVersion !== REQUEST_ADMISSION_SCHEMA_VERSION || artifact.kind !== REQUEST_ADMISSION_KIND || artifact.requestAdmissionContractVersion !== REQUEST_ADMISSION_CONTRACT_VERSION) throw new Error('request admission envelope is not supported');
  if (!isPlainObject(artifact.admission)) throw new Error('request admission metadata is required');
  requireUuid(artifact.admission.id, 'admission.id');
  if (artifact.admission.terminalState !== null && artifact.admission.terminalState !== REQUEST_ADMISSION_TERMINAL_ADMITTED) throw new Error('request admission terminalState is not recognized');
  if (!isPlainObject(artifact.lineage?.rootInvestigation)) throw new Error('request admission root lineage is required');
  requireString(artifact.lineage.rootInvestigation.investigationId, 'request admission root investigation ID');
  requireSha256(artifact.lineage.rootInvestigation.finalizedArtifactSha256, 'request admission root artifact hash');
  if (!isPlainObject(artifact.context) || !Array.isArray(artifact.timeline)) throw new Error('request admission context and timeline are required');
}
export async function loadRequestAdmission(filePath) {
  const raw = await readFile(filePath, 'utf8');
  const artifact = JSON.parse(raw); assertEnvelope(artifact);
  return { artifact, filePath: path.resolve(filePath), raw };
}
export function assertLegalRequestAdmissionPhase(artifact) {
  assertEnvelope(artifact);
  if (artifact.timeline.length < 1 || artifact.timeline.length > 2) throw new Error('request admission timeline must be a legal non-empty prefix');
  const ids = [REQUEST_ADMISSION_INTAKE_STEP_ID, REQUEST_ADMISSION_RESOLUTION_STEP_ID];
  artifact.timeline.forEach((step, i) => {
    if (!isPlainObject(step) || step.id !== ids[i] || step.sequence !== i + 1 || step.status !== 'completed') throw new Error('request admission timeline order, sequence, or status is not canonical');
  });
  if (artifact.timeline.length === 1) {
    if (artifact.admission.terminalState !== null) throw new Error('partial request admission cannot carry terminalState');
    return { phase: REQUEST_ADMISSION_PHASE_AWAITING_RESOLUTION };
  }
  if (artifact.admission.terminalState !== REQUEST_ADMISSION_TERMINAL_ADMITTED) throw new Error('final request admission must be terminal admitted');
  return { phase: REQUEST_ADMISSION_PHASE_FINALIZED };
}
function appendStep(artifact, { id, reason, inputs, provenance, result, completedAt }) {
  artifact.timeline.push({ sequence: artifact.timeline.length + 1, id, status: 'completed', reason, startedAt: completedAt, completedAt, inputs, provenance, result });
  artifact.admission.updatedAt = completedAt;
}
function validateContext(context) {
  if (!isPlainObject(context) || !isDeepStrictEqual(Object.keys(context).sort(), ['credentialSanitization','representation','roleBindings','sourceKind','sourceProvenance'].sort())) throw new Error('request admission context contains unsupported fields');
  if (context.sourceKind !== REQUEST_ADMISSION_SOURCE_CSE_EXACT_URL) throw new Error('production request admission source kind is not supported');
  canonicalizePersistedSanitizedRequest(context.representation);
  assertCredentialAttestation(context.credentialSanitization);
  return { sourceKind: context.sourceKind, representation: clone(context.representation), credentialSanitization: clone(context.credentialSanitization), sourceProvenance: normalizeCseSourceProvenance(context.sourceProvenance), roleBindings: normalizeRoleBindings(context.roleBindings) };
}
async function verifyRoot(rootState, artifact) {
  assertFinalizedV3RootSemanticReplay(rootState.artifact);
  const rootHash = await assertRootSnapshotCurrent(rootState);
  const lineage = artifact.lineage.rootInvestigation;
  if (lineage.investigationId !== rootState.artifact.investigation.id || lineage.timelineContractVersion !== 3) throw new Error('request admission root lineage does not match finalized v3 root');
  if (lineage.finalizedArtifactSha256 !== rootHash) throw new Error('root investigation changed after request admission creation');
}

export async function createRequestAdmission({ investigationPath, sourceKind = REQUEST_ADMISSION_SOURCE_CSE_EXACT_URL, exactUrl, sourceProvenance, roleBindings = [], archiveAssertion = null, now = new Date() }) {
  if (sourceKind === REQUEST_ADMISSION_SOURCE_SYSTEM_ARCHIVE) {
    if (archiveAssertion !== null) validateTrustedArchiveAdapterAssertion(archiveAssertion);
    throw new Error('production system_established_archive admission is disabled until a trusted registered adapter and race-safe source assertion claim are implemented');
  }
  if (sourceKind !== REQUEST_ADMISSION_SOURCE_CSE_EXACT_URL) throw new Error('request admission source kind is not supported');
  const prepared = prepareCseExactUrlForAdmission(exactUrl); // transient raw input ends here
  const cse = normalizeCseSourceProvenance(sourceProvenance);
  const roles = normalizeRoleBindings(roleBindings);
  const rootState = await loadFinalizedV3Investigation(investigationPath);
  const rootHash = await assertRootSnapshotCurrent(rootState);
  const id = randomUUID(), timestamp = isoNow(now);
  const context = { sourceKind, representation: prepared.sanitizedRepresentation, credentialSanitization: prepared.credentialSanitization, sourceProvenance: cse, roleBindings: roles };
  const artifact = {
    schemaVersion: REQUEST_ADMISSION_SCHEMA_VERSION, kind: REQUEST_ADMISSION_KIND, requestAdmissionContractVersion: REQUEST_ADMISSION_CONTRACT_VERSION,
    admission: { id, createdAt: timestamp, updatedAt: timestamp, terminalState: null },
    lineage: { rootInvestigation: { investigationId: rootState.artifact.investigation.id, timelineContractVersion: 3, finalizedArtifactSha256: rootHash } },
    context: sanitizeForPersistence(context), timeline: [],
  };
  appendStep(artifact, { id: REQUEST_ADMISSION_INTAKE_STEP_ID, reason: 'A secret-free exact external request representation was explicitly submitted for governed admission', inputs: artifact.context, provenance: { component: 'scripts/request-admission.mjs', secretBoundary: 'pre_persistence_credential_sanitization_v1' }, result: { admissionId: id }, completedAt: timestamp });
  const filePath = requestAdmissionPath(rootState, id);
  await saveRequestAdmission(filePath, artifact, { now });
  return { rootState, artifact, filePath };
}
export function validateImmutableRequestAdmissionIntake(artifact) {
  const phase = assertLegalRequestAdmissionPhase(artifact), intake = artifact.timeline[0];
  if (!isDeepStrictEqual(artifact.context, intake.inputs)) throw new Error('request admission context changed from immutable request_admission_intake');
  return { context: validateContext(artifact.context), phase };
}
export async function resolveRequestAdmission({ investigationPath, admissionPath, now = new Date() }) {
  const rootState = await loadFinalizedV3Investigation(investigationPath);
  const state = await loadRequestAdmission(admissionPath);
  await verifyRoot(rootState, state.artifact);
  const { context, phase } = validateImmutableRequestAdmissionIntake(state.artifact);
  if (phase.phase !== REQUEST_ADMISSION_PHASE_AWAITING_RESOLUTION) throw new Error('request admission is not awaiting resolution');
  const canonical = canonicalizePersistedSanitizedRequest(context.representation);
  assertCredentialAttestation(context.credentialSanitization);
  await acquireResolutionClaim(state, now);
  const completedAt = isoNow(now);
  const result = {
    outcome: REQUEST_ADMISSION_TERMINAL_ADMITTED,
    sourceTrust: REQUEST_ADMISSION_TRUST_CSE_CONFIRMED,
    representation: clone(context.representation), canonicalRequest: canonical.canonicalRequest,
    identityScheme: canonical.identityScheme, canonicalRequestSha256: canonical.canonicalRequestSha256,
    requestSubjectId: canonical.requestSubjectId, credentialSanitization: clone(context.credentialSanitization),
    sourceProvenance: clone(context.sourceProvenance), roleBindings: clone(context.roleBindings),
  };
  appendStep(state.artifact, { id: REQUEST_ADMISSION_RESOLUTION_STEP_ID, reason: 'The exact secret-free representation deterministically established a SupportLoop-owned request identity', inputs: { sourceKind: context.sourceKind, representation: clone(context.representation), roleBindings: clone(context.roleBindings) }, provenance: { component: 'scripts/request-admission.mjs', sourceTrust: REQUEST_ADMISSION_TRUST_CSE_CONFIRMED, identityScheme: SERPAPI_REQUEST_IDENTITY_SCHEME }, result, completedAt });
  state.artifact.admission.terminalState = REQUEST_ADMISSION_TERMINAL_ADMITTED;
  await saveRequestAdmission(state.filePath, state.artifact, { now });
  return loadRequestAdmission(state.filePath);
}
export async function validateFinalizedRequestAdmissionSemantics({ rootState, admissionState }) {
  await verifyRoot(rootState, admissionState.artifact);
  const { context, phase } = validateImmutableRequestAdmissionIntake(admissionState.artifact);
  if (phase.phase !== REQUEST_ADMISSION_PHASE_FINALIZED) throw new Error('request admission semantic validation requires a finalized admitted artifact');
  const step = admissionState.artifact.timeline[1];
  const expectedInputs = { sourceKind: context.sourceKind, representation: clone(context.representation), roleBindings: clone(context.roleBindings) };
  const expectedProvenance = { component: 'scripts/request-admission.mjs', sourceTrust: REQUEST_ADMISSION_TRUST_CSE_CONFIRMED, identityScheme: SERPAPI_REQUEST_IDENTITY_SCHEME };
  if (step.reason !== 'The exact secret-free representation deterministically established a SupportLoop-owned request identity' || !isDeepStrictEqual(step.inputs, expectedInputs) || !isDeepStrictEqual(step.provenance, expectedProvenance)) throw new Error('request admission resolution metadata does not replay');
  const canonical = canonicalizePersistedSanitizedRequest(context.representation);
  assertCredentialAttestation(context.credentialSanitization);
  const expectedResult = { outcome: REQUEST_ADMISSION_TERMINAL_ADMITTED, sourceTrust: REQUEST_ADMISSION_TRUST_CSE_CONFIRMED, representation: clone(context.representation), canonicalRequest: canonical.canonicalRequest, identityScheme: canonical.identityScheme, canonicalRequestSha256: canonical.canonicalRequestSha256, requestSubjectId: canonical.requestSubjectId, credentialSanitization: clone(context.credentialSanitization), sourceProvenance: clone(context.sourceProvenance), roleBindings: clone(context.roleBindings) };
  if (!isDeepStrictEqual(step.result, expectedResult)) throw new Error('request admission resolution does not deterministically replay');
  return { context, resolution: clone(step.result) };
}
export async function replayRequestAdmission({ investigationPath, admissionPath }) {
  const rootState = await loadFinalizedV3Investigation(investigationPath), admissionState = await loadRequestAdmission(admissionPath);
  await validateFinalizedRequestAdmissionSemantics({ rootState, admissionState });
  return admissionState;
}
export async function requestRefForAdmission({ rootState, admissionState }) {
  const validated = await validateFinalizedRequestAdmissionSemantics({ rootState, admissionState });
  return { artifactKind: 'request_admission', artifactId: admissionState.artifact.admission.id, stepId: REQUEST_ADMISSION_RESOLUTION_STEP_ID, requestSubjectId: validated.resolution.requestSubjectId, canonicalRequestSha256: validated.resolution.canonicalRequestSha256, finalizedArtifactSha256: sha256Text(admissionState.raw) };
}
export async function validateRequestAdmissionReference({ rootState, requestRef }) {
  if (!isPlainObject(requestRef)) throw new Error('request admission ref must be an object');
  const expectedKeys = ['artifactId','artifactKind','canonicalRequestSha256','finalizedArtifactSha256','requestSubjectId','stepId'].sort();
  if (!isDeepStrictEqual(Object.keys(requestRef).sort(), expectedKeys) || requestRef.artifactKind !== 'request_admission' || requestRef.stepId !== REQUEST_ADMISSION_RESOLUTION_STEP_ID) throw new Error('request admission ref shape is invalid');
  requireUuid(requestRef.artifactId, 'request admission ref artifactId');
  if (typeof requestRef.requestSubjectId !== 'string' || !/^request_[a-f0-9]{64}$/.test(requestRef.requestSubjectId)) throw new Error('request admission ref requestSubjectId is not canonical');
  requireSha256(requestRef.canonicalRequestSha256, 'request admission ref canonicalRequestSha256');
  requireSha256(requestRef.finalizedArtifactSha256, 'request admission ref finalizedArtifactSha256');
  const state = await loadRequestAdmission(requestAdmissionPath(rootState, requestRef.artifactId));
  const expected = await requestRefForAdmission({ rootState, admissionState: state });
  if (!isDeepStrictEqual(requestRef, expected)) throw new Error('request admission ref does not match the semantically valid finalized admission');
  return { admissionState: state, requestRef: expected, resolution: clone(state.artifact.timeline[1].result) };
}
export async function resolveAdmittedRequestReference({ rootState, requestRef }) {
  const validated = await validateRequestAdmissionReference({ rootState, requestRef });
  return { requestRef: validated.requestRef, canonicalRequest: clone(validated.resolution.canonicalRequest), requestSubjectId: validated.resolution.requestSubjectId, canonicalRequestSha256: validated.resolution.canonicalRequestSha256, body: null, responseEvidence: null, responseIdentity: null, evidenceProvenance: null, roleScopes: validated.resolution.roleBindings.map((b) => b.role), admissionArtifactSha256: validated.requestRef.finalizedArtifactSha256 };
}
