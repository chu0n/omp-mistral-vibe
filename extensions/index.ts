import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/register-builtins";
import type { ResolvedApiKey, UsageReport } from "@oh-my-pi/pi-ai";
import { MAX_TOKENS_FLAG, createPlanStream } from "./lib/native.js";
import { usageCredentialKey } from "./lib/usage.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PLAN_PROVIDER_ID,
  cancelPlanDiscovery,
  createPlanProvider,
  identifyCredential,
  liveModelsEnabled,
  planPickerNeedsProjection,
  planRosterNeedsRefresh,
  planSessionId,
  refreshPlanRoster,
  warmPlanRosters,
} from "./lib/provider.js";
import { catalogueStatus, rosterPath, type CatalogueStatus } from "./lib/catalog.js";
import {
  type LoginWorkspaceUi,
  assertPlanCredentialDestination,
  cachedTenantForAccess,
  credentialTenant,
  persistPlanAudience,
  planBaseUrl,
  planHeaders,
  configRoot,
  profileDir,
  setLoginWorkspaceUi,
  readQuota,
  rememberPlanCredential,
  replaceCacheFile,
  type PlanCredentials,
  type PlanQuota,
  type PlanTenant,
} from "./lib/plan.js";
import { boundedSignal, httpTimeoutMs } from "./lib/http.js";
import { withLogo } from "./lib/branding.js";

interface StatusUi {
  setStatus?: (key: string, text: string | undefined) => void;
  notify?: (message: string, type?: "info" | "warning" | "error") => void;
  /** Present on a host that can draw the sign-in pickers. */
  searchSelect?: LoginWorkspaceUi["searchSelect"];
  select?: LoginWorkspaceUi["select"];
  theme?: {
    fg?: (color: string, text: string) => string;
    bg?: (color: string, text: string) => string;
  };
}

interface ContextUsageLike {
  tokens: number | null;
  contextWindow: number;
}

interface CredentialStore {
  getOAuth?: (provider: string) => PlanCredentials | undefined;
  list?: (provider: string) => Array<{ id?: number; credential?: Record<string, unknown> & { type?: string } }>;
  upsert?: (provider: string, credential: unknown) => Promise<unknown>;
  removeById?: (provider: string, credentialId: number) => Promise<boolean>;
  /** OMP 19.8.14: fires after any stored credential snapshot changes, including logout. */
  onGeneration?: (listener: (generation: number) => void) => () => void;
}

interface CommandContext {
  cwd: string;
  hasUI: boolean;
  ui: StatusUi;
  modelRegistry?: {
    authStorage?: {
      usage: { reports: (options: { provider: string }) => Promise<UsageReport[] | null> };
      credentials?: CredentialStore;
    };
    getApiKeyForProvider?: (provider: string, sessionId?: string, options?: { modelId?: string }) => Promise<string | undefined>;
    getApiKeyWithCredentialForProvider?: (provider: string, sessionId?: string, options?: { modelId?: string }) => Promise<ResolvedApiKey | undefined>;
    refreshDiscoverableProviders?: (providers: string[], strategy: "online" | "offline" | "online-if-uncached") => Promise<void>;
    reapplyModelPolicies?: () => Promise<void>;
  };
  models?: { list?: () => Array<{ provider?: string; id?: string }> };
  sessionManager?: { getSessionId?: () => string };
  getContextUsage?: () => ContextUsageLike | undefined;
  model?: { id?: string; provider?: string; contextWindow?: number };
}


interface StatusContext {
  ui?: StatusUi;
  getContextUsage?: () => ContextUsageLike | undefined;
  model?: { contextWindow?: number };
}

export async function migrateLegacyKey(ctx: CommandContext): Promise<void> {
  try {
    const storage = ctx.modelRegistry?.authStorage?.credentials;
    if (!storage?.list || !storage.upsert || !storage.removeById) return;
    const rows = storage.list(PLAN_PROVIDER_ID);
    if (rows.length !== 1) return;
    const [{ id, credential }] = rows;
    // CredentialsApi has no atomic row update; never copy a rotating grant across rows.
    if (typeof id !== "number" || credential?.type !== "api_key") return;
    // Resolved keys may come from overrides or other rows, not the stored slot.
    const selected = await resolveSelectedKey(ctx);
    if (!selected?.apiKey || selected.credentialId !== id) return;
    const [current] = storage.list(PLAN_PROVIDER_ID);
    if (current?.id !== id || current.credential?.type !== "api_key" || current.credential.key !== credential.key) return;
    const { key: _key, ...identity } = current.credential;
    await storage.upsert(PLAN_PROVIDER_ID, identifyCredential({
      ...identity,
      type: "oauth",
      access: selected.apiKey,
      refresh: "",
      expires: Number.MAX_SAFE_INTEGER,
      mode: "api_key",
    } as PlanCredentials));
    await storage.removeById(PLAN_PROVIDER_ID, id);
  } catch {
    // An unsuccessful migration must not prevent the legacy credential serving.
  }
}

/**
 * A row written before the workspace joined the row identity keeps the old
 * `subject` id. OMP keys a row by `accountId` and replaces on an exact match, so
 * that row and the one a later sign-in wrote both represent one seat. Only the
 * duplicate is dropped, and only when the qualified row already exists: copying
 * a rotating grant into a new row would let two rows exchange the same grant,
 * and removing one row needs no upsert at all.
 */
export async function reconcileRowIdentities(ctx: CommandContext): Promise<void> {
  try {
    const storage = ctx.modelRegistry?.authStorage?.credentials;
    if (!storage?.list || !storage.removeById) return;
    const rows = storage.list(PLAN_PROVIDER_ID);
    if (rows.length < 2) return;
    const present = new Set<string>();
    for (const row of rows) {
      const account = (row.credential as { accountId?: unknown } | undefined)?.accountId;
      if (typeof account === "string") present.add(account);
    }
    for (const row of rows) {
      const stored = row.credential as PlanCredentials | undefined;
      if (stored?.type !== "oauth" || typeof row.id !== "number") continue;
      if (typeof stored.subject !== "string" || stored.subject === "") continue;
      if (stored.accountId !== stored.subject) continue;
      const tenant = credentialTenant(stored);
      if (!tenant || !present.has(`${stored.subject}:${tenant.workspaceId}`)) continue;
      await storage.removeById(PLAN_PROVIDER_ID, row.id);
    }
  } catch {
    // A host without this API keeps the extra row; its own refresh rekeys it.
  }
}

/**
 * One model provider and one login entry, no child process.
 */
export default function(pi: ExtensionAPI): void {
  pi.registerFlag(MAX_TOKENS_FLAG, {
    description: "Explicit output token cap for Mistral Vibe requests",
    type: "string",
  });
  pi.registerProvider(
    PLAN_PROVIDER_ID,
    createPlanProvider(
      createPlanStream(
        streamOpenAICompletions,
        createAssistantMessageEventStream,
        () => pi.getFlag(MAX_TOKENS_FLAG),
      ),
    ),
  );

  let displayCredentialId: number | undefined;
  let displayRevision = 0;
  let sessionRevision = 0;
  let discoveryRefresh: Promise<void> | undefined;
  let forceDiscovery = false;
  let displayContext: StatusContext | undefined;
  let credentialWatch: { store: CredentialStore; dispose: () => void } | undefined;
  const watchCredentials = (host: CommandContext) => {
    const store = host.modelRegistry?.authStorage?.credentials;
    if (!store?.onGeneration || credentialWatch?.store === store) return;
    credentialWatch?.dispose();
    const dispose = store.onGeneration(() => {
      if (credentialWatch?.store !== store || displayCredentialId === undefined) return;
      try {
        const rows = store.list?.(PLAN_PROVIDER_ID);
        if (!rows || rows.some((row) => row.id === displayCredentialId)) return;
      } catch {
        return;
      }
      // Logout does not emit credential_disabled; a removed row must not keep
      // the previous account's meter or block a later repaint with it.
      if (displayContext) clearStatus(displayContext);
      ++displayRevision;
      displayCredentialId = undefined;
    });
    credentialWatch = { store, dispose };
  };
  const liveQuota = async (ctx: CommandContext, selected?: (credential: ResolvedApiKey | undefined) => void) => {
    const revision = ++displayRevision;
    displayContext = ctx;
    const quota = await nativeQuota(ctx, (credential) => {
      if (revision !== displayRevision) return;
      displayCredentialId = credential?.credentialId;
      selected?.(credential);
    });
    if (revision !== displayRevision) return undefined;
    if (!quota) clearStatus(ctx);
    return quota;
  };
  const paint = async (ctx: CommandContext) => {
    const pending = liveQuota(ctx);
    const revision = displayRevision;
    const quota = await pending;
    if (revision !== displayRevision) return;
    if (quota) paintStatus(ctx, quota);
  };
  const refreshCatalogue = (ctx: CommandContext, force = false, siblings: readonly PlanCredentials[] = []): Promise<void> => {
    const registry = ctx.modelRegistry;
    if (!liveModelsEnabled() || !registry?.refreshDiscoverableProviders) return Promise.resolve();
    forceDiscovery ||= force;
    if (discoveryRefresh) return discoveryRefresh;
    const revision = sessionRevision;
    let ranOnline = false;
    const run = Promise.resolve().then(async () => {
      if (revision !== sessionRevision) return;
      const selected = await resolveSelectedKey(ctx);
      if (revision !== sessionRevision) return;
      const picker = registry.authStorage?.credentials?.getOAuth?.(PLAN_PROVIDER_ID);
      const access = picker?.access || selected?.apiKey;
      if (!access) return;
      if (picker) assertPlanCredentialDestination(picker);
      const selectedTenant = selected?.apiKey
        ? cachedTenantForAccess(selected.apiKey, selected.oauthIdentity)
        : undefined;
      const tenant = picker ? credentialTenant(picker) : selectedTenant;
      const pickerPath = rosterPath(access, tenant);
      const pickerEligible = !picker || (picker.expires > Date.now() && (picker.mode === "api_key" || tenant));
      if (pickerEligible && (forceDiscovery || planRosterNeedsRefresh(access, tenant))) {
        ranOnline = true;
        await registry.refreshDiscoverableProviders!([PLAN_PROVIDER_ID], "online").catch(() => { });
        if (revision !== sessionRevision) return;
      }
      const pickerWarm = pickerEligible ? refreshPlanRoster(access, tenant) : undefined;
      const selectedPath = selected?.apiKey ? rosterPath(selected.apiKey, selectedTenant) : undefined;
      const selectedWarm = selected?.apiKey && selectedPath !== pickerPath
        ? refreshPlanRoster(selected.apiKey, selectedTenant).catch(() => false) : undefined;
      if (siblings.length) {
        // Session-only sibling work must not hold up picker refresh or later activity.
        void warmPlanRosters(siblings.filter((row) => {
          const path = rosterPath(row.access, credentialTenant(row));
          return path !== pickerPath && path !== selectedPath;
        })).catch(() => { });
      }
      await pickerWarm;
      if (revision !== sessionRevision) return;
      if (planPickerNeedsProjection(access, tenant)) await registry.reapplyModelPolicies?.();
      if (revision !== sessionRevision) return;
      await selectedWarm;
    }).catch(() => { }).finally(() => {
      if (discoveryRefresh !== run) return;
      discoveryRefresh = undefined;
      const retryForced = forceDiscovery && !ranOnline;
      forceDiscovery = false;
      if (retryForced && revision === sessionRevision && !force) void refreshCatalogue(ctx, true);
    });
    discoveryRefresh = run;
    return run;
  };
  const startSession = async (ctx: { hasUI: boolean }) => {
    const host = ctx as unknown as CommandContext;
    // A switch/shutdown advances this before the lookup can resolve; a stale
    // session must not start a refresh under the replacement epoch.
    const revision = ++sessionRevision;
    await migrateLegacyKey(host);
    if (revision !== sessionRevision) return;
    await reconcileRowIdentities(host);
    if (revision !== sessionRevision) return;
    watchCredentials(host);
    const rows: PlanCredentials[] = [];
    for (const row of host.modelRegistry?.authStorage?.credentials?.list?.(PLAN_PROVIDER_ID) ?? []) {
      const credential = row.credential as PlanCredentials | undefined;
      if (credential?.type === "oauth" && typeof credential.access === "string") {
        rememberPlanCredential(credential);
        rows.push(credential);
      }
    }
    if (rows.length) {
      const bindingSignal = AbortSignal.timeout(200);
      void (async () => {
        for (const row of rows) {
          if (revision !== sessionRevision || bindingSignal.aborted) break;
          await persistPlanAudience(row, bindingSignal);
        }
      })().catch(() => { });
    }
    void refreshCatalogue(host, false, rows);
    if (ctx.hasUI) await paint(host);
  };
  pi.on("session_start", async (_event, ctx) => {
    setLoginWorkspaceUi(ctx.hasUI ? ctx.ui : undefined);
    await startSession(ctx);
  });
  pi.on("session_switch", async (_event, ctx) => {
    setLoginWorkspaceUi(ctx.hasUI ? ctx.ui : undefined);
    cancelPlanDiscovery();
    discoveryRefresh = undefined;
    forceDiscovery = false;
    ++sessionRevision;
    ++displayRevision;
    displayContext = undefined;
    displayCredentialId = undefined;
    await startSession(ctx);
  });
  pi.on("turn_end", async (_event, ctx) => {
    const host = ctx as unknown as CommandContext;
    void refreshCatalogue(host);
    if (ctx.hasUI) await paint(host);
  });
  pi.on("resources_discover", (event, ctx) => {
    if (event.reason === "reload") void refreshCatalogue(ctx as unknown as CommandContext, true);
  });
  pi.on("credential_disabled", (event) => {
    if (event.provider === PLAN_PROVIDER_ID && event.credentialId !== undefined && event.credentialId === displayCredentialId) {
      if (displayContext) clearStatus(displayContext);
      ++displayRevision;
      displayCredentialId = undefined;
    }
  });
  pi.on("session_shutdown", () => {
    setLoginWorkspaceUi(undefined);
    credentialWatch?.dispose();
    credentialWatch = undefined;
    cancelPlanDiscovery();
    discoveryRefresh = undefined;
    forceDiscovery = false;
    ++sessionRevision;
    ++displayRevision;
    displayContext = undefined;
    displayCredentialId = undefined;
  });
  pi.registerCommand("mistral-vibe", {
    description: "Vibe status: status | quota | display [text|bar|off|ctx] | doctor",
    getArgumentCompletions: (prefix) => {
      const raw = prefix.trimStart();
      const verbs = [
        { value: "status", label: "status", description: "Provider, billing and session" },
        { value: "quota", label: "quota", description: "Seat meter, live read" },
        { value: "display", label: "display", description: "Status bar: text | bar | off | ctx" },
        { value: "doctor", label: "doctor", description: "Credential and endpoint probes" },
      ];
      const display = [
        { value: "display text", label: "text", description: "Percent and money" },
        { value: "display bar", label: "bar", description: "Progress bar, battery cell when narrow" },
        { value: "display off", label: "off", description: "Hide the status row" },
        { value: "display ctx", label: "ctx", description: "Context fraction: on | off" },
      ];
      const context = [
        { value: "display ctx on", label: "on", description: "Append ctx tokens/window" },
        { value: "display ctx off", label: "off", description: "Drop the ctx fraction" },
      ];
      const match = (items: typeof verbs, text: string) =>
        items.filter((item) => item.value.startsWith(text) || item.label.startsWith(text));
      if (raw === "") return verbs;
      if (!raw.startsWith("display")) return match(verbs, raw);
      const rest = raw.slice("display".length).replace(/^\s+/, "");
      if (rest === "") return display;
      if (rest.startsWith("ctx")) {
        const tail = rest.slice(3).trimStart();
        return tail === "" ? context : match(context, raw);
      }
      if (rest.includes(" ")) return null;
      return match(display, raw);
    },
    handler: async (args: string, ctx: CommandContext) => {
      const verb = args.trim();
      const reply = (text: string) => withLogo(text);
      if (verb === "" || verb === "status") {
        await withDeadline(refreshCatalogue(ctx), 2_000, undefined);
        let credential: ResolvedApiKey | undefined;
        const quota = await liveQuota(ctx, (selected) => { credential = selected; });
        const text = reply(statusText(quota, sessionOf(ctx), ctx, credential));
        if (ctx.hasUI) {
          ctx.ui.notify?.(text);
          if (quota) paintStatus(ctx, quota);
        }
        return text;
      }
      if (verb === "quota") {
        const quota = await liveQuota(ctx);
        if (ctx.hasUI) {
          const text = reply(quotaLine(quota));
          ctx.ui.notify?.(text);
          if (quota) paintStatus(ctx, quota);
          return text;
        }
        return reply(quotaLine(quota));
      }
      if (verb === "doctor") {
        const text = reply(await doctorText(ctx));
        if (ctx.hasUI) ctx.ui.notify?.(text);
        return text;
      }
      if (verb === "display" || verb.startsWith("display ")) {
        const rest = verb.slice("display".length).trim();
        const prefs = displayPrefs();
        if (!rest) {
          const quota = await liveQuota(ctx);
          const preview =
            prefs.mode === "off"
              ? "(hidden)"
              : quota
                ? quotaStatus(quota, ctx)
                : "no seat meters cached; run /login";
          const pins = [
            process.env[DISPLAY_ENV] ? DISPLAY_ENV : "",
            process.env[CONTEXT_ENV] ? CONTEXT_ENV : "",
            process.env[BAR_ENV] ? BAR_ENV : "",
            process.env[ICON_ENV] ? ICON_ENV : "",
          ].filter(Boolean);
          const pinned = pins.length > 0 ? ` (pinned by ${pins.join(", ")})` : "";
          const bar = `${barStyle()}${process.env[BAR_ENV] ? "" : " (by width)"}`;
          const hidden = prefs.mode === "off" ? " — hidden while display is off" : "";
          const text = `Status display: ${prefs.mode}${pinned}; context ${prefs.context ? "on" : "off"}${hidden}; bar ${bar}; icon ${statusIcon() ? "on" : "off"}\n${preview}`;
          if (ctx.hasUI) ctx.ui.notify?.(text);
          return text;
        }
        const [action, value] = rest.split(/\s+/);
        if (action === "ctx") {
          const enabled = parseToggle(value);
          if (enabled === undefined) {
            const text = `Context line is ${prefs.context ? "on" : "off"}. Use \`display ctx on\` or \`display ctx off\`.`;
            if (ctx.hasUI) ctx.ui.notify?.(text);
            return text;
          }
          await saveDisplayPrefs({ context: enabled });
          const cached = await liveQuota(ctx);
          if (cached) paintStatus(ctx, cached);
          const notes = [
            process.env[CONTEXT_ENV] ? `${CONTEXT_ENV} pins the effective value` : "",
            enabled && prefs.mode === "off"
              ? "The row is off; `display text` or `display bar` shows it"
              : "",
          ].filter(Boolean);
          const text = `Context line ${enabled ? "on" : "off"}.${notes.length > 0 ? ` ${notes.join(". ")}.` : ""}`;
          if (ctx.hasUI) ctx.ui.notify?.(text);
          return text;
        }
        if (action === "text" || action === "bar" || action === "off") {
          await saveDisplayPrefs({ mode: action });
          if (action === "off" && !process.env[DISPLAY_ENV]) {
            clearStatus(ctx);
          } else {
            const quota = await liveQuota(ctx);
            if (quota) paintStatus(ctx, quota);
          }
          const notes = [
            process.env[DISPLAY_ENV] ? `${DISPLAY_ENV} pins ${displayPrefs().mode}` : "",
            action === "bar" && process.env[BAR_ENV] ? `${BAR_ENV} pins the ${barStyle()} bar` : "",
            action !== "off" && prefs.context ? "Context line stays on" : "",
          ].filter(Boolean);
          const text = `Status display set to ${action}.${notes.length > 0 ? ` ${notes.join(". ")}.` : ""}`;
          if (ctx.hasUI) ctx.ui.notify?.(text);
          return text;
        }
        return `Unknown display argument: ${rest}. Try \`display text\`, \`display bar\`, \`display off\` or \`display ctx on|off\`.`;
      }
      return `Unknown mistral-vibe argument: ${verb}. Try \`quota\`, \`status\`, \`display\` or \`doctor\`.`;
    },
  });
}

/**
 * Resolve the bearer the session's selected model would send. A provider
 * default can be a different account than a session-pinned pool row.
 */
function resolveSelectedKey(ctx: CommandContext): Promise<ResolvedApiKey | undefined> {
  const registry = ctx.modelRegistry;
  const sessionId = ctx.sessionManager?.getSessionId?.();
  const options = ctx.model?.provider === PLAN_PROVIDER_ID && ctx.model.id
    ? { modelId: ctx.model.id }
    : undefined;
  if (registry?.getApiKeyWithCredentialForProvider) {
    return registry.getApiKeyWithCredentialForProvider(PLAN_PROVIDER_ID, sessionId, options);
  }
  return Promise.resolve(registry?.getApiKeyForProvider?.(PLAN_PROVIDER_ID, sessionId, options))
    .then((apiKey) => (apiKey ? { apiKey } : undefined));
}

/** Same account selection: a rotated access token keeps its durable row id. */
function sameSelection(a: ResolvedApiKey | undefined, b: ResolvedApiKey | undefined): boolean {
  if (!a?.apiKey || !b?.apiKey) return false;
  return a.credentialId !== undefined && b.credentialId !== undefined
    ? a.credentialId === b.credentialId
    : a.apiKey === b.apiKey;
}

/**
 * A report belongs to the selected row by its durable id(s), else by the exact
 * bearer. The host merges two stored rows for one account into one report and
 * keeps every contributing row id in `credentialIds`.
 */
function reportMatches(
  metadata: Record<string, unknown> | undefined,
  resolved: ResolvedApiKey,
  credentialKey: string,
  credentialScope: string,
): boolean {
  const ids = new Set<number>();
  if (typeof metadata?.credentialId === "number") ids.add(metadata.credentialId);
  if (Array.isArray(metadata?.credentialIds)) {
    for (const id of metadata.credentialIds) if (typeof id === "number") ids.add(id);
  }
  if (
    resolved.credentialId !== undefined &&
    ids.has(resolved.credentialId) &&
    metadata?.credentialScope === credentialScope
  ) return true;
  // The exact bearer fallback still covers an untagged report; a different
  // token is never accepted, so another account cannot match.
  return metadata?.credentialKey === credentialKey;
}

/** Read the host's credential-scoped usage cache; never start a second meter poller. */
async function nativeQuota(
  ctx: CommandContext,
  selected: (credential: ResolvedApiKey | undefined) => void,
): Promise<PlanQuota | undefined> {
  try {
    // One display budget for the whole read: a fresh 2s per step could keep
    // the status stale for six seconds while the account changed underneath.
    const deadline = Date.now() + 2_000;
    const resolved = await withDeadline(resolveSelectedKey(ctx), Math.max(0, deadline - Date.now()), undefined);
    if (!resolved?.apiKey) { selected(undefined); return undefined; }
    const key = resolved.apiKey;
    const tenant = cachedTenantForAccess(key, resolved.oauthIdentity);
    const usage = ctx.modelRegistry?.authStorage?.usage;
    if (!usage) {
      selected(resolved);
      return readQuota(key, tenant);
    }
    const credentialKey = usageCredentialKey(key, tenant);
    const credentialScope = usageCredentialKey("", tenant);
    const reports = await withDeadline(
      usage.reports({ provider: PLAN_PROVIDER_ID }),
      Math.max(0, deadline - Date.now()),
      undefined,
    );
    if (!reports) {
      selected(resolved);
      return undefined;
    }
    const current = await withDeadline(resolveSelectedKey(ctx), Math.max(0, deadline - Date.now()), undefined);
    const report = current?.apiKey && sameSelection(resolved, current) &&
      usageCredentialKey("", cachedTenantForAccess(current.apiKey, current.oauthIdentity)) === credentialScope
      ? reports?.find((entry) => reportMatches(entry.metadata, resolved, credentialKey, credentialScope))
      : undefined;
    if (!report || !current) {
      selected(current);
      return undefined;
    }
    const reportId = typeof report.metadata?.credentialId === "number" ? report.metadata.credentialId : undefined;
    selected(current.credentialId === undefined && reportId !== undefined
      ? { ...current, credentialId: reportId }
      : current);
    return report.metadata?.vibeQuota as PlanQuota | undefined;
  } catch {
    selected(undefined);
    return undefined;
  }
}

/** Vibe's own labels for the billing plan codes; an unmapped code stays unnamed. */
const PLAN_TITLES: Record<string, string> = {
  FREE: "Free",
  INDIVIDUAL: "Pro",
  EDU: "Student",
  TEAM: "Team",
};

/** `Student` beside the meters; empty until the subscription read succeeds. */
function planTag(quota: PlanQuota | undefined): string {
  const code = quota?.planName?.trim().toUpperCase();
  return code ? (PLAN_TITLES[code] ?? "") : "";
}

/** `Student · $22.28/$150.00 (14.86% used) | Resets on 2027/01/01` */
function quotaLine(quota: PlanQuota | undefined): string {
  if (!quota) {
    return "Vibe seat meters unknown: check /login (Mistral Vibe) and OMP's usage refresh policy.";
  }
  const money = quotaAmount(quota, "/");
  const percent = `${quota.usedPercent.toFixed(2)}% used`;
  const reset = quota.resetAt ? quota.resetAt.slice(0, 10).replaceAll("-", "/") : "unknown";
  const minutes = Math.max(0, Math.round((Date.now() - quota.fetchedAt) / 60_000));
  const plan = planTag(quota);
  const line = `${plan ? `${plan} · ` : ""}${money ? `${money} (${percent})` : percent} | Resets on ${reset}`;
  const resetAt = Date.parse(quota.resetAt);
  const weekly = weeklyQuotaText(quota.weekly);
  const notes = [
    ...(weekly ? [`Weekly: ${weekly}.`] : []),
    ...(minutes > 30 ? [`Measured ${minutes} minutes ago; run /mistral-vibe quota to refresh.`] : []),
    // A reading whose reset date is in the past no longer describes this window.
    ...(Number.isFinite(resetAt) && resetAt < Date.now()
      ? ["The stored reading's reset date has passed; refresh when the host's usage policy allows."]
      : []),
  ];
  return notes.length > 0 ? `${line}\n${notes.join(" ")}` : line;
}

function weeklyQuotaText(weekly: PlanQuota["weekly"]): string | undefined {
  if (!weekly || !Number.isFinite(weekly.usedPercent)) return undefined;
  const reset = new Date(typeof weekly.resetsAt === "number" ? weekly.resetsAt : NaN);
  const suffix = !Number.isFinite(reset.getTime()) ? ""
    : reset.getTime() <= Date.now() ? " · reset date has passed" : ` · resets ${reset.toISOString()}`;
  return `${weekly.usedPercent.toFixed(2)}% used${suffix}`;
}

function quotaAmount(quota: PlanQuota, separator: string): string {
  if (quota.budget === undefined) return "";
  const format = quotaFormatter(quota);
  return `${format.format(quota.budget * quota.usedPercent / 100)}${separator}${format.format(quota.budget)}`;
}

function quotaFormatter(quota: PlanQuota): Intl.NumberFormat {
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: quota.currency,
      currencyDisplay: "narrowSymbol",
    });
  } catch {
    return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
  }
}

type DisplayMode = "text" | "bar" | "off";
const DISPLAY_ENV = "MISTRAL_VIBE_STATUS";
const ICON_ENV = "MISTRAL_VIBE_ICON";
const CONTEXT_ENV = "MISTRAL_VIBE_CONTEXT";
const BAR_ENV = "MISTRAL_VIBE_BAR";
/** The fox is Mistral's mark; override with any glyph for a monochrome setup. */
const DEFAULT_ICON = "🦊";
const SUB_BLOCKS = " ▏▎▍▌▋▊▉█";
/** Vibe's compact gauge: one cell filled from the bottom, empty only at 0%. */
const BATTERY_LEVELS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const BAR_CELLS = 10;

interface DisplayPrefs {
  mode: DisplayMode;
  context: boolean;
}

function displayFile(): string {
  return process.env.MISTRAL_VIBE_UI ?? join(profileDir(), "mistral-vibe-ui.json");
}

function parseToggle(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const text = value.trim().toLowerCase();
  if (["1", "on", "true", "yes"].includes(text)) return true;
  if (["0", "off", "false", "no"].includes(text)) return false;
  return undefined;
}

function savedDisplay(): DisplayPrefs {
  // Earlier builds shared ~/.omp/mistral-vibe-ui.json across profiles; it seeds a profile until that profile saves its own.
  const files = process.env.MISTRAL_VIBE_UI
    ? [displayFile()]
    : [displayFile(), join(configRoot(), "mistral-vibe-ui.json")];
  for (const file of files) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as {
        mode?: unknown;
        context?: unknown;
      };
      return {
        mode: saved.mode === "bar" || saved.mode === "off" ? saved.mode : "text",
        context: saved.context === true,
      };
    } catch {
      // Missing or unreadable: try the next location, then the defaults.
    }
  }
  return { mode: "text", context: false };
}

function displayPrefs(): DisplayPrefs {
  const saved = savedDisplay();
  const pinned = process.env[DISPLAY_ENV];
  const mode =
    pinned === "bar" || pinned === "text" || pinned === "off" ? pinned : saved.mode;
  const context = parseToggle(process.env[CONTEXT_ENV]) ?? saved.context;
  return { mode, context };
}

function saveDisplayPrefs(patch: Partial<DisplayPrefs>): Promise<void> {
  return replaceCacheFile(displayFile(), `${JSON.stringify({ ...savedDisplay(), ...patch })}\n`);
}

/** Full bar below this width; Vibe collapses to one battery cell on narrow terminals. */
function barStyle(): "full" | "mini" {
  const pinned = process.env[BAR_ENV];
  if (pinned === "full" || pinned === "mini") return pinned;
  const columns = process.stdout.columns ?? 80;
  return columns >= 80 ? "full" : "mini";
}

function statusIcon(): string {
  const icon = process.env[ICON_ENV]?.trim();
  if (icon === "-") return "";
  return icon || DEFAULT_ICON;
}

/** Theme colors are optional: RPC and print modes have no theme. */
function fg(ctx: StatusContext, color: string, text: string): string {
  try {
    return ctx.ui?.theme?.fg?.(color, text) ?? text;
  } catch {
    return text;
  }
}

/** Paints the battery's unfilled top as a track distinct from the status row. */
function bg(ctx: StatusContext, color: string, text: string): string {
  try {
    return ctx.ui?.theme?.bg?.(color, text) ?? text;
  } catch {
    return text;
  }
}

/**
 * One cell that fills from the bottom, Vibe's compact form. The upper part uses
 * the muted border color as a track: `selectedBg` is nearly white on the light
 * theme, and `statusLineBg` vanishes into the row it is drawn on.
 */
function battery(percent: number, ctx: StatusContext, payg: boolean | undefined): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const rounded = Math.round((clamped / 100) * BATTERY_LEVELS.length);
  const step =
    clamped >= 100 ? BATTERY_LEVELS.length : clamped > 0 ? Math.min(7, Math.max(1, rounded)) : 0;
  const glyph = step === 0 ? " " : BATTERY_LEVELS[step - 1];
  const color = payg === undefined ? "muted" : payg || clamped < 75 ? "accent" : clamped < 90 ? "warning" : "error";
  return bg(ctx, "borderMuted", fg(ctx, color, glyph));
}

/** Ten accent blocks over muted unused cells; one battery cell when narrow. */
function usageBar(percent: number, ctx: StatusContext, payg: boolean | undefined): string {
  if (barStyle() === "mini") {
    return battery(percent, ctx, payg);
  }
  const clamped = Math.max(0, Math.min(100, percent));
  const eighths = Math.round((clamped / 100) * BAR_CELLS * 8);
  const full = Math.min(BAR_CELLS, Math.floor(eighths / 8));
  const rest = eighths % 8;
  const partial = full < BAR_CELLS && rest > 0 ? SUB_BLOCKS[rest] : "";
  const used = "█".repeat(full) + partial;
  const unused = "░".repeat(BAR_CELLS - full - (partial ? 1 : 0));
  return fg(ctx, payg === undefined ? "muted" : "accent", used) + fg(ctx, "muted", unused);
}

function compactMoney(quota: PlanQuota, value: number): string {
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: quota.currency,
      currencyDisplay: "narrowSymbol",
      maximumFractionDigits: 0,
    }).format(value);
  } catch {
    return String(Math.round(value));
  }
}

function compactTokens(value: number): string {
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${millions.toFixed(Number.isInteger(millions) ? 0 : 1)}M`;
  }
  if (value >= 1_000) {
    const thousands = value / 1_000;
    return `${thousands.toFixed(Number.isInteger(thousands) ? 0 : 1)}k`;
  }
  return String(value);
}

function contextSuffix(ctx: StatusContext): string {
  try {
    const usage = ctx.getContextUsage?.();
    const window = usage?.contextWindow ?? ctx.model?.contextWindow;
    if (!window) return "";
    const tokens = usage?.tokens == null ? "?" : compactTokens(usage.tokens);
    return ` · ctx ${tokens}/${compactTokens(window)}`;
  } catch {
    return "";
  }
}

/** `● 🦊 Mistral Vibe (Student): 9.05% ($13.58/$150.00)` or the bar form. */
function quotaStatus(quota: PlanQuota, ctx: StatusContext): string {
  const prefs = displayPrefs();
  if (prefs.mode === "off") return "";
  const fresh = Date.now() - quota.fetchedAt < 30 * 60_000;
  const dot = fg(ctx, fresh ? "accent" : "dim", fresh ? "●" : "○");
  const icon = fg(ctx, "text", statusIcon());
  const head = icon ? `${dot} ${icon}` : dot;
  const plan = planTag(quota);
  const label = fg(ctx, "muted", `Mistral Vibe${plan ? ` (${plan})` : ""}: `);
  const suffix = (quota.payg === undefined ? " · PAYG ?" : "") + (prefs.context ? contextSuffix(ctx) : "");
  if (prefs.mode === "bar") {
    const percent = Math.floor(quota.usedPercent);
    const money = barStyle() === "mini" && quota.budget !== undefined
      ? ` ${compactMoney(quota, quota.budget * quota.usedPercent / 100)}/${compactMoney(quota, quota.budget)}` : "";
    return `${head} ${label}${usageBar(quota.usedPercent, ctx, quota.payg)} ${percent}%${money}${suffix}`;
  }
  const money = quotaAmount(quota, "/");
  return `${head} ${label}${quota.usedPercent.toFixed(2)}%${money ? ` (${money})` : ""}${suffix}`;
}

function paintStatus(ctx: StatusContext, quota: PlanQuota): void {
  try {
    if (displayPrefs().mode === "off") {
      ctx.ui?.setStatus?.("mistral-vibe", undefined);
      return;
    }
    ctx.ui?.setStatus?.("mistral-vibe", quotaStatus(quota, ctx));
  } catch {
    // A host without a footer must not fail the command.
  }
}

function clearStatus(ctx: StatusContext): void {
  try {
    ctx.ui?.setStatus?.("mistral-vibe", undefined);
  } catch {
    // Nothing to clear in a host without a footer.
  }
}

function sessionOf(ctx: CommandContext): string {
  try {
    return ctx.sessionManager?.getSessionId?.() ?? planSessionId();
  } catch {
    return planSessionId();
  }
}

function membershipText(credential: ResolvedApiKey | undefined): string {
  if (!liveModelsEnabled()) return "reviewed default";
  const access = credential?.apiKey;
  const tenant = access ? cachedTenantForAccess(access, credential?.oauthIdentity) : undefined;
  const catalogue = catalogueStatus(access, tenant);
  const source: Record<CatalogueStatus["outcome"], string> = {
    live: "live",
    empty: "live, empty",
    "fallback-live": "cached live roster",
    "fallback-reviewed": "reviewed fallback",
    "auth-rejected": "catalogue auth rejected",
    "missing-credential": "no credential",
    unavailable: "discovery not run",
  };
  const label = source[catalogue.outcome];
  const detail = catalogue.detail ? ` · ${catalogue.detail}` : "";
  return catalogue.outcome === "unavailable" || catalogue.outcome === "missing-credential"
    ? label
    : `${catalogue.ids.length} models · ${label}${detail}`;
}

function statusText(quota: PlanQuota | undefined, session: string, ctx: CommandContext, credential: ResolvedApiKey | undefined): string {
  const money = quota ? quotaAmount(quota, " / ") : "";
  const weekly = weeklyQuotaText(quota?.weekly);
  const billing = quota
    ? `Vibe plan · ${quota.usedPercent.toFixed(2)}% used${money ? ` · ${money}` : ""}`
    : "unknown — run /login";
  const api =
    quota?.apiUsedPercent === undefined
      ? "unknown"
      : `${quota.apiUsedPercent.toFixed(2)}% used${quota.apiBudget ? ` · ${quotaFormatter(quota).format(quota.apiBudget)} cap` : ""}`;
  const reset = quota?.resetAt ? quota.resetAt.slice(0, 10).replaceAll("-", "/") : "unknown";
  const picker = ctx.models?.list?.().filter((model) => model.provider === PLAN_PROVIDER_ID).length;
  return table([
    ["Provider", PLAN_PROVIDER_ID],
    ["Selected catalogue", membershipText(credential)],
    ...(picker === undefined ? [] : [["Global picker", `${picker} models`] as [string, string]]),
    ["Endpoint", planBaseUrl()],
    ["Subscription", planTag(quota) || "unknown"],
    ["Billing", billing],
    ...(weekly ? [["Weekly Vibe", weekly] as [string, string]] : []),
    ["API budget", api],
    ["Pay-as-you-go", quota?.payg === true ? "on — overflow bills" : quota?.payg === false ? "off" : "unknown"],
    ["Resets", reset],
    ["Session", session.slice(0, 8)],
    ["Thinking", "per-model ladder"],
  ]);
}

/** Two aligned columns; a new status field is one tuple, nothing else. */
function table(rows: Array<[string, string]>): string {
  const labelWidth = Math.max(...rows.map(([label]) => label.length));
  const valueWidth = Math.max(...rows.map(([, value]) => value.length));
  const rule = (left: string, middle: string, right: string) =>
    `${left}${"─".repeat(labelWidth + 2)}${middle}${"─".repeat(valueWidth + 2)}${right}`;
  return [
    "Mistral Vibe · status",
    rule("┌", "┬", "┐"),
    ...rows.map(([label, value]) => `│ ${label.padEnd(labelWidth)} │ ${value.padEnd(valueWidth)} │`),
    rule("└", "┴", "┘"),
  ].join("\n");
}

/** A host fetch that ignores its abort signal still cannot hang the command. */
function withDeadline<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** A one-shot connectivity check that never prints the credential itself. */
async function doctorText(ctx: CommandContext): Promise<string> {
  try {
    const credential = await withDeadline(resolveSelectedKey(ctx).catch(() => undefined), 2_000, undefined);
    const key = credential?.apiKey;
    const tenant = key ? cachedTenantForAccess(key, credential?.oauthIdentity) : undefined;
    const [billing, models] = await Promise.all([
      withDeadline(probe(`${planBaseUrl()}/billing/budget`, key, tenant), httpTimeoutMs() + 1_000, "timeout"),
      withDeadline(probe(`${planBaseUrl()}/models`, key, tenant), httpTimeoutMs() + 1_000, "timeout"),
    ]);
    return [
      `Endpoint ${planBaseUrl()}`,
      `Credential ${key ? "present" : "missing — run /login"}`,
      `Billing ${billing} | Models ${models}`,
      `Session ${sessionOf(ctx).slice(0, 8)}`,
    ].join("\n");
  } catch (error) {
    return `Doctor failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function probe(url: string, key: string | undefined, tenant: PlanTenant | undefined): Promise<string> {
  try {
    const response = await fetch(url, {
      headers: {
        accept: "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...planHeaders(tenant),
      },
      redirect: "error",
      signal: boundedSignal(),
    });
    await response.body?.cancel().catch(() => { });
    if (response.status === 520) return "HTTP 520 (Cloudflare outage)";
    return `HTTP ${response.status}`;
  } catch {
    return "unreachable";
  }
}

