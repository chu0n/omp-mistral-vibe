/**
 * The live Vibe model roster for the standalone proxy.
 *
 * Membership comes from `/model-catalog?surface=vibe-code`, fetched with the
 * proxy's own credential. The reviewed table in `catalog.mjs` supplies prices
 * and output policy. A live id with no reviewed price is still served, marked
 * `pricing_status: "unknown"` with no numeric rates; it is never made free.
 *
 * The cache file is scoped by upstream, credential, and tenant, so one login
 * never inherits another account's roster. Nothing but model facts is stored.
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CATALOG } from './catalog.mjs';
import { writeJsonAtomic } from './store.mjs';

const MAX_RESPONSE_BYTES = 2_000_000;
const MAX_ID_LENGTH = 128;
const MAX_LABEL_LENGTH = 200;
const MAX_CONTEXT = 100_000_000;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@+-]*$/;
const MAX_CACHE_FILES = 32;
const DEFAULT_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_IDENTITY_STATES = 8;

const REVIEWED = new Map(CATALOG.map((model) => [model.id, model]));

function reviewedModel(model) {
  const rates = model.pricing ?? { input: 0, output: 0, cache_read: 0, cache_write: 0 };
  const free = rates.input === 0 && rates.output === 0 && rates.cache_read === 0 && rates.cache_write === 0;
  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    vision: model.vision,
    maxOutput: model.maxOutput,
    reasoning: [...model.reasoning],
    pricing: { ...rates },
    pricingStatus: free ? 'free' : 'fixed',
  };
}

/** A live id with no reviewed price: vendor facts only, no numeric rate card. */
function unpricedModel(entry) {
  return {
    id: entry.id,
    name: entry.name,
    contextWindow: entry.contextWindow ?? null,
    vision: entry.vision,
    maxOutput: undefined,
    reasoning: entry.reasoning ?? [],
    pricing: null,
    pricingStatus: 'unknown',
  };
}

function contextWindowOf(value) {
  return Number.isInteger(value) && value > 0 && value <= MAX_CONTEXT ? value : undefined;
}

function reasoningOf(value) {
  if (!Array.isArray(value)) return undefined;
  const levels = [];
  for (const raw of value.slice(0, 32)) {
    if (typeof raw !== 'string') continue;
    const level = raw.trim().toLowerCase();
    if (level === '' || level.length > 32 || levels.includes(level)) continue;
    if (!/^[a-z][a-z0-9_-]*$/.test(level)) continue;
    levels.push(level);
  }
  return levels.length > 0 ? levels : undefined;
}

/** Validate one normalized stored row; any failure corrupts the snapshot. */
function storedEntryOf(raw) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  if (typeof raw.id !== 'string' || typeof raw.name !== 'string') return undefined;
  if (raw.id === '' || raw.id.length > MAX_ID_LENGTH || !ID_PATTERN.test(raw.id)) return undefined;
  if (raw.name === '' || raw.name.length > MAX_LABEL_LENGTH) return undefined;
  const contextWindow =
    raw.contextWindow === undefined || raw.contextWindow === null
      ? undefined
      : contextWindowOf(raw.contextWindow);
  if (raw.contextWindow !== undefined && raw.contextWindow !== null && contextWindow === undefined) {
    return undefined;
  }
  return {
    id: raw.id,
    name: raw.name,
    contextWindow,
    vision: raw.vision === true,
    reasoning: reasoningOf(raw.reasoning),
  };
}

/** Classify one vendor row: a valid entry, a valid-but-unrunnable one, or malformed. */
function classifyVendorEntry(raw) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { kind: 'malformed' };
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const label = typeof raw.label === 'string' ? raw.label.trim() : '';
  if (id === '' || id.length > MAX_ID_LENGTH || !ID_PATTERN.test(id)) return { kind: 'malformed' };
  if (label === '' || label.length > MAX_LABEL_LENGTH) return { kind: 'malformed' };
  if (raw.capabilities !== undefined && raw.capabilities !== null) {
    if (typeof raw.capabilities !== 'object' || Array.isArray(raw.capabilities)) return { kind: 'malformed' };
  }
  const contextWindow =
    raw.max_context_length === undefined || raw.max_context_length === null
      ? undefined
      : contextWindowOf(raw.max_context_length);
  if (raw.max_context_length !== undefined && raw.max_context_length !== null && contextWindow === undefined) {
    return { kind: 'malformed' };
  }

  const capabilities = typeof raw.capabilities === 'object' && raw.capabilities !== null ? raw.capabilities : {};
  if (capabilities.function_calling !== true) return { kind: 'ineligible' };
  if (raw.provider !== undefined && raw.provider !== null && raw.provider !== 'mistral') return { kind: 'ineligible' };
  if (raw.requires !== undefined && raw.requires !== null) return { kind: 'ineligible' };
  const parameters = typeof raw.parameters === 'object' && raw.parameters !== null ? raw.parameters : {};
  return {
    kind: 'entry',
    entry: {
      id,
      name: label,
      contextWindow,
      vision: capabilities.vision === true,
      reasoning: reasoningOf(parameters.reasoning),
    },
  };
}

/** `null` means the payload is not a trustworthy catalogue; `[]` is a valid roster. */
export function parseCatalogue(payload) {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  if (!Array.isArray(payload.models)) return null;
  const entries = [];
  let malformed = 0;
  for (const raw of payload.models) {
    const result = classifyVendorEntry(raw);
    // Vibe's schema skips one bad entry; a valid but unrunnable row is merely
    // ineligible and still a real answer.
    if (result.kind === 'entry') entries.push(result.entry);
    else if (result.kind === 'malformed') malformed += 1;
  }
  // Every row unreadable is schema drift, not "no models": fail the fetch so
  // the cached or reviewed roster stands in instead of caching an empty one.
  if (payload.models.length > 0 && entries.length === 0 && malformed === payload.models.length) return null;
  return entries;
}

/** Live entries to proxy models; a reviewed id keeps reviewed policy. */
export function modelsFromCatalogue(entries) {
  const models = [];
  for (const entry of entries) {
    const reviewed = REVIEWED.get(entry.id);
    if (reviewed) {
      models.push({
        ...reviewedModel(reviewed),
        contextWindow: entry.contextWindow ?? reviewed.contextWindow,
        vision: entry.vision,
        reasoning: entry.reasoning ?? [...reviewed.reasoning],
      });
      continue;
    }
    models.push(unpricedModel(entry));
  }
  return models;
}

export function reviewedModels() {
  return CATALOG.map(reviewedModel);
}

function identityOf(upstream, credential) {
  return createHash('sha256')
    .update(JSON.stringify([
      upstream,
      credential?.bearer,
      credential?.tenant?.organizationId,
      credential?.tenant?.workspaceId,
    ]))
    .digest('hex');
}

/**
 * A roster over one proxy's identity. `loadCredential` is the same async
 * getter the request path uses; the bearer is hashed for the file name and
 * never stored.
 */
export function createRoster({ upstream, dataDir, logger, loadCredential, fetchImpl = fetch, ttlMs = DEFAULT_TTL_MS }) {
  // One state per credential identity. An overlapping request reads the roster
  // its own credential produced, never whichever identity installed last.
  const states = new Map();
  let activeIdentity;
  const inflight = new Map();
  // A retirement survives a failed unlink, so a stale file cannot resurrect a
  // revoked roster later in this process.
  const retired = new Set();
  // When every retirement slot names a stale file that could not be rewritten,
  // stop trusting cached rosters at all rather than forget one of them.
  let cacheUntrusted = false;

  function cachePath(credential) {
    return dataDir ? join(dataDir, `model-catalog.${identityOf(upstream, credential)}.json`) : undefined;
  }

  function readCache(credential) {
    const path = cachePath(credential);
    if (!path || cacheUntrusted || retired.has(path)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed.rejected === true) return undefined;
      if (!Number.isFinite(parsed.at) || !Array.isArray(parsed.entries)) return undefined;
      // A future stamp would otherwise never age out after a clock rollback.
      if (parsed.at > Date.now() || Date.now() - parsed.at > MAX_CACHE_AGE_MS) return undefined;
      const entries = [];
      for (const raw of parsed.entries) {
        // Stored rows are normalized; one invalid row is dropped, as Vibe's
        // own cache parser does, rather than discarding the whole roster.
        const entry = storedEntryOf(raw);
        if (entry) entries.push(entry);
      }
      return {
        at: parsed.at,
        models: modelsFromCatalogue(entries),
        unpriced: Array.isArray(parsed.unpriced) ? parsed.unpriced : [],
      };
    } catch {
      return undefined;
    }
  }

  /** A rejected credential must not keep serving models on a later failure. */
  function retireCache(credential) {
    const path = cachePath(credential);
    if (!path) return;
    // Persist a tombstone so a restart also refuses this roster. If the file
    // cannot be rewritten, an unlink is the remaining file-level guard.
    let persisted = false;
    try {
      writeJsonAtomic(path, { rejected: true, at: Date.now(), entries: [], unpriced: [] });
      persisted = true;
    } catch {
      // Fall through to the unlink; the in-memory retirement still applies.
    }
    if (!persisted) {
      try {
        rmSync(path, { force: true });
      } catch {
        // Keep the in-memory retirement: a failed unlink cannot resurrect the roster.
      }
    }
    retired.add(path);
    evictRetired();
  }

  /** A cache file is safe to forget only when disk no longer names a live roster. */
  function retainsStaleRoster(path) {
    try {
      return JSON.parse(readFileSync(path, 'utf8')).rejected !== true;
    } catch (error) {
      // Only an absent file proves the revoked roster is gone. A permission,
      // sharing, or transient I/O failure, or a temporarily malformed file, is
      // not proof: keep distrusting it.
      return error?.code !== 'ENOENT';
    }
  }

  function evictRetired() {
    while (retired.size > MAX_CACHE_FILES) {
      let victim;
      for (const path of retired) {
        if (!retainsStaleRoster(path)) {
          victim = path;
          break;
        }
      }
      if (victim === undefined) {
        // Every slot still names a stale file that storage refuses to rewrite or
        // remove. Memory is bounded; cached rosters are not trusted again in this
        // process, so no forgotten retirement can serve a revoked list.
        cacheUntrusted = true;
        retired.clear();
        break;
      }
      retired.delete(victim);
    }
  }

  /** A refresh rotation mints a new bearer and a new file; keep the newest few. */
  function pruneCacheSiblings(path) {
    try {
      const dir = dirname(path);
      const current = path.split(/[\\/]/).at(-1);
      const files = readdirSync(dir)
        .filter((name) => name !== current && name.startsWith('model-catalog.') && name.endsWith('.json'))
        .map((name) => ({ name, at: statSync(join(dir, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at);
      for (const stale of files.slice(MAX_CACHE_FILES - 1)) rmSync(join(dir, stale.name), { force: true });
    } catch {
      // Housekeeping only; a read-only cache directory is fine.
    }
  }

  function writeCache(credential, entries, rows) {
    const path = cachePath(credential);
    if (!path) return;
    try {
      writeJsonAtomic(path, { at: Date.now(), entries, unpriced: rows });
      retired.delete(path);
      pruneCacheSiblings(path);
    } catch {
      // A live roster is valid even when the convenience cache is unwritable.
    }
  }

  /** Seed an unseen identity from its own cache, or from the reviewed table. */
  function stateFor(identity, credential) {
    let state = states.get(identity);
    if (state) return state;
    const cached = readCache(credential);
    state = cached
      ? {
          models: cached.models,
          unpriced: cached.unpriced,
          outcome: 'fallback-live',
          fetchedAt: cached.at,
          attemptAt: 0,
          detail: 'credential switched',
        }
      : { models: reviewedModels(), unpriced: [], outcome: 'reviewed', fetchedAt: 0, attemptAt: 0, detail: undefined };
    states.set(identity, state);
    return state;
  }

  function install(identity, next, nextOutcome, at, extra = {}) {
    const state = states.get(identity);
    state.models = next.models;
    state.unpriced = next.unpriced ?? [];
    state.outcome = nextOutcome;
    state.fetchedAt = at;
    state.detail = extra.detail;
  }

  function adopt(credential) {
    const identity = identityOf(upstream, credential);
    stateFor(identity, credential);
    activeIdentity = identity;
    // Rotating tokens mint a new identity per refresh; keep the map bounded
    // without dropping a state whose fetch is still in flight.
    for (const key of states.keys()) {
      if (states.size <= MAX_IDENTITY_STATES) break;
      if (key !== activeIdentity && !inflight.has(key)) states.delete(key);
    }
    return identity;
  }

  function snapshot(identity = activeIdentity) {
    const state = identity === undefined ? undefined : states.get(identity);
    if (!state) return { models: reviewedModels(), unpriced: [], outcome: 'reviewed', fetchedAt: 0, detail: undefined };
    return {
      models: state.models,
      unpriced: state.unpriced,
      outcome: state.outcome,
      fetchedAt: state.fetchedAt,
      detail: state.detail,
    };
  }

  function singleflight(identity, task) {
    const existing = inflight.get(identity);
    if (existing) return existing;
    const pending = task().finally(() => {
      if (inflight.get(identity) === pending) inflight.delete(identity);
    });
    inflight.set(identity, pending);
    return pending;
  }

  async function readBoundedText(response) {
    const body = response.body;
    if (!body) return '';
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error('oversized');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async function refreshFor(credential, identity) {
    const state = states.get(identity);
    if (!credential?.bearer) {
      install(identity, { models: reviewedModels() }, 'reviewed', Date.now(), { detail: 'no credential' });
      return;
    }
    state.attemptAt = Date.now();
    let response;
    try {
      response = await fetchImpl(`${upstream}/model-catalog?surface=vibe-code`, {
        headers: {
          authorization: `Bearer ${credential.bearer}`,
          accept: 'application/json',
          ...(credential.tenant
            ? {
                'x-external-organization-id': credential.tenant.organizationId,
                'x-external-workspace-id': credential.tenant.workspaceId,
              }
            : {}),
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      fallback(credential, identity, 'unreachable');
      return;
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      retireCache(credential);
      install(identity, { models: [] }, 'auth-rejected', Date.now(), { detail: `HTTP ${response.status}` });
      return;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      fallback(credential, identity, `HTTP ${response.status}`);
      return;
    }
    let payload;
    try {
      payload = JSON.parse(await readBoundedText(response));
    } catch (error) {
      fallback(credential, identity, error instanceof Error && error.message === 'oversized' ? 'oversized response' : 'invalid body');
      return;
    }
    const entries = parseCatalogue(payload);
    if (entries === null) {
      fallback(credential, identity, 'not a catalogue');
      return;
    }

    const rows = modelsFromCatalogue(entries);
    install(identity, {
      models: rows,
      unpriced: rows.filter((model) => model.pricingStatus === 'unknown').map((model) => model.id),
    }, rows.length > 0 ? 'live' : 'empty', Date.now());
    writeCache(credential, entries, state.unpriced);
    logger?.info?.('catalog.refreshed', { outcome: state.outcome, models: state.models.length, unpriced: state.unpriced.length });
  }

  function fallback(credential, identity, reason) {
    const cached = readCache(credential);
    // An empty cached roster carries no membership; the reviewed floor answers
    // a later failure, as the extension's failure path does.
    if (cached && cached.models.length > 0) {
      install(identity, { models: cached.models, unpriced: cached.unpriced }, 'fallback-live', cached.at, { detail: reason });
      return;
    }
    install(identity, { models: reviewedModels() }, 'reviewed', Date.now(), { detail: reason });
  }

  async function resolveCredential(explicitCredential) {
    if (explicitCredential !== undefined) return explicitCredential;
    try {
      return await loadCredential();
    } catch {
      return undefined;
    }
  }

  async function ensureFresh(explicitCredential) {
    const credential = await resolveCredential(explicitCredential);
    // Identity is resolved on every call, before the TTL check: a warm roster
    // for A must never satisfy a request from B.
    const identity = adopt(credential);
    const state = states.get(identity);
    // A failed attempt is cached for the TTL too: retrying every request while
    // the catalogue endpoint is down stalls each turn without new information.
    if (Date.now() - Math.max(state.fetchedAt, state.attemptAt) < ttlMs) {
      return snapshot(identity);
    }
    // Snapshot inside the single-flight so a later prune cannot swap it out.
    return singleflight(identity, async () => {
      await refreshFor(credential, identity);
      return snapshot(identity);
    });
  }

  async function refresh(explicitCredential) {
    const credential = await resolveCredential(explicitCredential);
    const identity = adopt(credential);
    // Snapshot inside the single-flight so a later prune cannot swap it out.
    return singleflight(identity, async () => {
      await refreshFor(credential, identity);
      return snapshot(identity);
    });
  }

  return {
    async prime() {
      await ensureFresh();
    },
    ensureFresh,
    refresh,
    /** `snapshot` is the roster `ensureFresh` returned for this request. */
    findModel(id, snapshotArg) {
      if (typeof id !== 'string') return undefined;
      let needle = id.trim().toLowerCase();
      if (needle === '') return undefined;
      const slash = needle.lastIndexOf('/');
      if (slash > 0 && slash < needle.length - 1) needle = needle.slice(slash + 1);
      // An alias resolves only while its reviewed target is live.
      const target = MODULE_ALIASES.get(needle) ?? needle;
      return (snapshotArg ?? snapshot()).models.find((model) => model.id.toLowerCase() === target);
    },
    list(snapshotArg) {
      return (snapshotArg ?? snapshot()).models;
    },
    status() {
      const current = snapshot();
      return {
        outcome: current.outcome,
        fetchedAt: current.fetchedAt,
        models: current.models.length,
        unpriced: [...current.unpriced],
        detail: current.detail,
      };
    },
  };
}

/** Public names from Mistral's catalogue and provider selectors. */
const MODULE_ALIASES = new Map([
  ['mistral-large', 'mistral-large-4-0'],
  ['mistral-large-4', 'mistral-large-4-0'],
  ['mistral-large-latest', 'mistral-large-4-0'],
  ['mistral-medium', 'mistral-medium-latest'],
  ['mistral-medium-3-5', 'mistral-medium-latest'],
  ['mistral-medium-3.5', 'mistral-medium-latest'],
  ['glm-5-3', 'zai-glm-5-3'],
  ['glm-5.3', 'zai-glm-5-3'],
  ['glm-5-3-flash', 'zai-glm-5-3-flash'],
  ['glm-5.3-flash', 'zai-glm-5-3-flash'],
  ['deepseek-v4-1-flash', 'deepseek-v4-1-flash-1017'],
  ['deepseek-v4.1-flash', 'deepseek-v4-1-flash-1017'],
]);

/** A server constructed without a live roster serves the reviewed policy only. */
export function createReviewedRoster() {
  let models = reviewedModels();
  return {
    findModel(id) {
      if (typeof id !== 'string') return undefined;
      let needle = id.trim().toLowerCase();
      if (needle === '') return undefined;
      const slash = needle.lastIndexOf('/');
      if (slash > 0 && slash < needle.length - 1) needle = needle.slice(slash + 1);
      const target = MODULE_ALIASES.get(needle) ?? needle;
      return models.find((model) => model.id.toLowerCase() === target);
    },
    list() {
      return models;
    },
    status() {
      return { outcome: 'reviewed', fetchedAt: 0, models: models.length, unpriced: [], detail: undefined };
    },
    async ensureFresh() {},
  };
}

