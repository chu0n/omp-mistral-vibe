import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/register-builtins";
import type { ResolvedApiKey, UsageReport } from "@oh-my-pi/pi-ai";
import { MAX_TOKENS_FLAG, createPlanStream } from "./lib/native.js";
import { usageCredentialKey } from "./lib/usage.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  PLAN_PROVIDER_ID,
  cancelPlanDiscovery,
  createPlanProvider,
  identifyCredential,
  liveModelsEnabled,
  planSessionId,
} from "./lib/provider.js";
import { catalogueStatus, type CatalogueStatus } from "./lib/catalog.js";
import {
  planBaseUrl,
  planHeaders,
  readQuota,
  cachedTenantForAccess,
  profileDir,
  replaceCacheFile,
  type PlanCredentials,
  type PlanQuota,
  type PlanTenant,
} from "./lib/plan.js";
import { privacyMode } from "./lib/request.js";
import { boundedSignal, httpTimeoutMs } from "./lib/http.js";
import { withLogo } from "./lib/branding.js";

interface StatusUi {
  setStatus?: (key: string, text: string | undefined) => void;
  notify?: (message: string, type?: "info" | "warning" | "error") => void;
  theme?: {
    fg?: (color: string, text: string) => string;
    bg?: (color: string, text: string) => string;
  };
}

interface ContextUsageLike {
  tokens: number | null;
  contextWindow: number;
}

interface CommandContext {
  cwd: string;
  hasUI: boolean;
  ui: StatusUi;
  modelRegistry?: {
    authStorage?: {
      usage: { reports: (options: { provider: string }) => Promise<UsageReport[] | null> };
      credentials?: {
        getOAuth?: (provider: string) => unknown;
        list?: (provider: string) => Array<{ id?: number; credential?: { type?: string } }>;
        upsert?: (provider: string, credential: unknown) => Promise<unknown>;
        removeById?: (provider: string, credentialId: number) => Promise<boolean>;
      };
    };
    getApiKeyForProvider?: (provider: string, sessionId?: string, options?: { modelId?: string }) => Promise<string | undefined>;
    getApiKeyWithCredentialForProvider?: (provider: string, sessionId?: string, options?: { modelId?: string }) => Promise<ResolvedApiKey | undefined>;
    refreshRuntimeProviders?: (strategy: "online" | "offline" | "online-if-uncached") => Promise<void>;
    getProviderDiscoveryState?: (provider: string) => { status?: string; stale?: boolean } | undefined;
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

/**
 * One-time, supported-API migration for rows earlier builds wrote. OMP runs
 * `oauth.modifyModels` only for OAuth-shaped rows, and it keys a row by its
 * account id, so an old row either misses the pricing projection or counts as a
 * different account from the same sign-in made now. Each case is rewritten with
 * the store's upsert and then removed by id, because a new identity is a new
 * row. A row that already matches is left alone, so this is a no-op after the
 * first session.
 */
export async function migrateLegacyKey(ctx: CommandContext): Promise<void> {
  try {
    const storage = ctx.modelRegistry?.authStorage?.credentials;
    if (!storage?.list || !storage.upsert || !storage.removeById) return;
    for (const row of storage.list(PLAN_PROVIDER_ID)) {
      const stored = row.credential as Record<string, unknown> | undefined;
      if (!stored || typeof row.id !== "number") continue;
      const migrated = stored.type === "api_key"
        ? await oauthShapedKeyRow(ctx, stored)
        : rekeyedRow(stored);
      if (!migrated) continue;
      // A login or another process may have rewritten this row meanwhile; only
      // the exact row this migration read may be replaced.
      const current = storage.list(PLAN_PROVIDER_ID).find((entry) => entry.id === row.id);
      if (!current || current.credential?.type !== stored.type) continue;
      await storage.upsert(PLAN_PROVIDER_ID, migrated);
      await storage.removeById(PLAN_PROVIDER_ID, row.id);
    }
  } catch {
    // A host without this API keeps the row; login and refresh still work.
  }
}

/** A pre-OAuth key row becomes the OAuth-shaped row the model projection reads. */
async function oauthShapedKeyRow(
  ctx: CommandContext,
  stored: Record<string, unknown>,
): Promise<PlanCredentials | undefined> {
  // An api_key row's `key` may be a reference ("env:VAR", "!command"); the
  // host's own read resolves it, and it is the only reader that should.
  const access = await ctx.modelRegistry?.getApiKeyForProvider?.(PLAN_PROVIDER_ID, sessionOf(ctx));
  if (typeof access !== "string" || access === "") return undefined;
  // Keep source/email and everything else; the old key field must not survive
  // as a second copy of the secret.
  const { key: _key, type: _type, ...identity } = stored;
  return identifyCredential({
    ...identity,
    type: "oauth",
    access,
    refresh: "",
    expires: Number.MAX_SAFE_INTEGER,
    mode: "api_key",
  } as PlanCredentials);
}

/** A stored row whose account id predates the workspace-bearing id. */
function rekeyedRow(stored: Record<string, unknown>): PlanCredentials | undefined {
  const tenant = stored.tenant && typeof stored.tenant === "object"
    ? stored.tenant as PlanTenant
    : typeof stored.orgId === "string" && typeof stored.projectId === "string"
      ? { organizationId: stored.orgId, workspaceId: stored.projectId }
      : undefined;
  const current = { ...stored, ...(tenant ? { tenant } : {}) } as PlanCredentials;
  const next = identifyCredential(current);
  return next.accountId !== undefined && next.accountId !== stored.accountId ? next : undefined;
}

/** One model provider and one login entry, no child process. */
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
  let displayContext: StatusContext | undefined;
  const liveQuota = async (ctx: CommandContext) => {
    const revision = ++displayRevision;
    displayContext = ctx;
    const quota = await nativeQuota(ctx, (id) => {
      if (revision === displayRevision) displayCredentialId = id;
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
  const startSession = async (ctx: { hasUI: boolean }) => {
    const host = ctx as unknown as CommandContext;
    // A switch/shutdown advances this before the lookup can resolve; a stale
    // session must not start a refresh under the replacement epoch.
    const revision = ++sessionRevision;
    await migrateLegacyKey(host);
    if (revision !== sessionRevision) return;
    // The host's discovery cache is keyed by provider only. Fetch online once
    // per session so a different account never inherits the previous roster.
    discoveryRefresh = Promise.resolve()
      .then(() => resolveSelectedKey(host))
      .then((resolved) => {
        if (revision !== sessionRevision) return undefined;
        return resolved?.apiKey ? host.modelRegistry?.refreshRuntimeProviders?.("online") : undefined;
      })
      .catch(() => { });
    if (ctx.hasUI) await paint(host);
  };
  pi.on("session_start", async (_event, ctx) => {
    await startSession(ctx);
  });
  pi.on("session_switch", async (_event, ctx) => {
    cancelPlanDiscovery();
    ++sessionRevision;
    ++displayRevision;
    displayContext = undefined;
    displayCredentialId = undefined;
    await startSession(ctx);
  });
  pi.on("turn_end", async (_event, ctx) => {
    if (ctx.hasUI) await paint(ctx as unknown as CommandContext);
  });
  pi.on("credential_disabled", (event) => {
    if (event.provider === PLAN_PROVIDER_ID && event.credentialId !== undefined && event.credentialId === displayCredentialId) {
      if (displayContext) clearStatus(displayContext);
      ++displayRevision;
      displayCredentialId = undefined;
    }
  });
  pi.on("session_shutdown", () => {
    cancelPlanDiscovery();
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
        await withDeadline(Promise.resolve(discoveryRefresh), 2_000, undefined);
        const quota = await liveQuota(ctx);
        const text = reply(statusText(quota, sessionOf(ctx), ctx));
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
          saveDisplayPrefs({ context: enabled });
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
          saveDisplayPrefs({ mode: action });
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
  selected: (id: number | undefined) => void,
): Promise<PlanQuota | undefined> {
  try {
    // One display budget for the whole read: a fresh 2s per step could keep
    // the status stale for six seconds while the account changed underneath.
    const deadline = Date.now() + 2_000;
    const resolved = await withDeadline(resolveSelectedKey(ctx), Math.max(0, deadline - Date.now()), undefined);
    if (!resolved?.apiKey) { selected(undefined); return undefined; }
    const key = resolved.apiKey;
    const tenant = cachedTenantForAccess(key);
    const usage = ctx.modelRegistry?.authStorage?.usage;
    if (!usage) {
      selected(resolved.credentialId);
      return readQuota(key, tenant);
    }
    const credentialKey = usageCredentialKey(key, tenant);
    const credentialScope = usageCredentialKey("", tenant);
    const reports = await withDeadline(
      usage.reports({ provider: PLAN_PROVIDER_ID }),
      Math.max(0, deadline - Date.now()),
      undefined,
    );
    const report = reports?.find((entry) =>
      reportMatches(entry.metadata, resolved, credentialKey, credentialScope)
    );
    if (!report) { selected(undefined); return undefined; }
    // A credential row can keep its id while moving to another workspace.
    const current = await withDeadline(resolveSelectedKey(ctx), Math.max(0, deadline - Date.now()), undefined);
    if (!current?.apiKey || !sameSelection(resolved, current) ||
      usageCredentialKey("", cachedTenantForAccess(current.apiKey)) !== credentialScope) {
      selected(undefined);
      return undefined;
    }
    const reportId = typeof report.metadata?.credentialId === "number" ? report.metadata.credentialId : undefined;
    selected(resolved.credentialId ?? reportId);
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
  const used = (quota.budget * quota.usedPercent) / 100;
  const format = quotaFormatter(quota);
  const reset = quota.resetAt ? quota.resetAt.slice(0, 10).replaceAll("-", "/") : "unknown";
  const minutes = Math.max(0, Math.round((Date.now() - quota.fetchedAt) / 60_000));
  const plan = planTag(quota);
  const line = `${plan ? `${plan} · ` : ""}${format.format(used)}/${format.format(quota.budget)} (${quota.usedPercent.toFixed(2)}% used) | Resets on ${reset}`;
  const resetAt = Date.parse(quota.resetAt);
  const notes = [
    ...(minutes > 30 ? [`Measured ${minutes} minutes ago; run /mistral-vibe quota to refresh.`] : []),
    // A reading whose reset date is in the past no longer describes this window.
    ...(Number.isFinite(resetAt) && resetAt < Date.now()
      ? ["The stored reading's reset date has passed; refresh when the host's usage policy allows."]
      : []),
  ];
  return notes.length > 0 ? `${line}\n${notes.join(" ")}` : line;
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
    : [displayFile(), join(homedir(), ".omp", "mistral-vibe-ui.json")];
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

function saveDisplayPrefs(patch: Partial<DisplayPrefs>): void {
  replaceCacheFile(displayFile(), `${JSON.stringify({ ...savedDisplay(), ...patch })}\n`);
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
    const used = (quota.budget * quota.usedPercent) / 100;
    const money =
      barStyle() === "mini" ? ` ${compactMoney(quota, used)}/${compactMoney(quota, quota.budget)}` : "";
    return `${head} ${label}${usageBar(quota.usedPercent, ctx, quota.payg)} ${percent}%${money}${suffix}`;
  }
  const format = quotaFormatter(quota);
  const used = (quota.budget * quota.usedPercent) / 100;
  return `${head} ${label}${quota.usedPercent.toFixed(2)}% (${format.format(used)}/${format.format(quota.budget)})${suffix}`;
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

/** Actual active membership and its source; never the enrichment length alone. */
function membershipText(ctx: CommandContext): string {
  const catalogue: CatalogueStatus = catalogueStatus();
  const active = ctx.models?.list?.().filter((model) => model.provider === PLAN_PROVIDER_ID);
  const count = active ? active.length : catalogue.ids.length;
  const hostStatus = ctx.modelRegistry?.getProviderDiscoveryState?.(PLAN_PROVIDER_ID)?.status;
  const source: Record<CatalogueStatus["outcome"], string> = {
    live: "live",
    empty: "live, empty",
    "fallback-live": "cached live roster",
    "fallback-reviewed": "reviewed fallback",
    "auth-rejected": "catalogue auth rejected",
    "missing-credential": "no credential",
    unavailable: "discovery not run",
  };
  let label = source[catalogue.outcome];
  if (catalogue.outcome === "unavailable" && hostStatus === "cached") label = "cached live roster";
  if (catalogue.outcome === "unavailable" && hostStatus === "unavailable") label = "unavailable";
  if (catalogue.outcome === "unavailable" && !liveModelsEnabled()) label = "reviewed default";
  if (catalogue.outcome === "live" && hostStatus === "cached") label = "live, cached";
  const notes = [catalogue.detail ? catalogue.detail : ""].filter(Boolean);
  const suffix = notes.length > 0 ? ` · ${notes.join(" · ")}` : "";
  return `${count} models · ${label}${suffix}`;
}

function statusText(quota: PlanQuota | undefined, session: string, ctx: CommandContext): string {
  const privacy =
    privacyMode() === "strict" ? "strict (no machine fields)" : "CLI parity (os, arch, terminal)";
  const format = quota ? quotaFormatter(quota) : undefined;
  const used = quota ? (quota.budget * quota.usedPercent) / 100 : 0;
  const billing = quota
    ? `Vibe plan · ${quota.usedPercent.toFixed(2)}% used · ${format!.format(used)} / ${format!.format(quota.budget)}`
    : "unknown — run /login";
  const api =
    quota?.apiUsedPercent === undefined
      ? "unknown"
      : `${quota.apiUsedPercent.toFixed(2)}% used${quota.apiBudget ? ` · ${format!.format(quota.apiBudget)} cap` : ""}`;
  const reset = quota?.resetAt ? quota.resetAt.slice(0, 10).replaceAll("-", "/") : "unknown";
  return table([
    ["Provider", `${PLAN_PROVIDER_ID} · ${membershipText(ctx)}`],
    ["Endpoint", planBaseUrl()],
    ["Subscription", planTag(quota) || "unknown"],
    ["Billing", billing],
    ["API budget", api],
    ["Pay-as-you-go", quota?.payg === true ? "on — overflow bills" : quota?.payg === false ? "off" : "unknown"],
    ["Resets", reset],
    ["Session", session.slice(0, 8)],
    ["Metadata", privacy],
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
    let key: string | undefined;
    try {
      // Probe as the session's selected account, not the provider default.
      key = (await withDeadline(resolveSelectedKey(ctx), 2_000, undefined))?.apiKey;
    } catch {
      key = undefined;
    }
    const [billing, models] = await Promise.all([
      withDeadline(probe(`${planBaseUrl()}/billing/budget`, key), httpTimeoutMs() + 1_000, "timeout"),
      withDeadline(probe(`${planBaseUrl()}/models`, key), httpTimeoutMs() + 1_000, "timeout"),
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

async function probe(url: string, key: string | undefined): Promise<string> {
  try {
    const response = await fetch(url, {
      headers: {
        accept: "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...planHeaders(key ? cachedTenantForAccess(key) : undefined),
      },
      signal: boundedSignal(),
    });
    await response.body?.cancel().catch(() => { });
    if (response.status === 520) return "HTTP 520 (Cloudflare outage)";
    return `HTTP ${response.status}`;
  } catch {
    return "unreachable";
  }
}

