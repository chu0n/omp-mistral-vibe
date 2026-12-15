import type { UsageProvider, UsageReport } from "@oh-my-pi/pi-ai";
import { createHash } from "node:crypto";
import {
  cachedTenantForAccess,
  PLAN_PROVIDER_ID,
  planBaseUrl,
  profileDir,
  refreshQuota,
  tenantForAccess,
  type PlanTenant,
} from "./plan.js";

/** Match a native cached report to the selected bearer without exposing the bearer. */
export function usageCredentialKey(access: string, tenant: PlanTenant | undefined = tenantForAccess(access)): string {
  return createHash("sha256").update(JSON.stringify([
    profileDir(), planBaseUrl(), access, tenant?.organizationId, tenant?.workspaceId,
  ])).digest("hex");
}

/**
 * One report per stored row, never only the key inference would send: OMP
 * routes between rows, and each seat's meter is that row's own evidence.
 * PAYG and the API guard are information, never credential-exhaustion signals.
 */
export const planUsageProvider: UsageProvider = {
  id: PLAN_PROVIDER_ID,
  // The report shape gained the workspace-bearing account id.
  cacheVersion: 3,
  retainLastGoodOnFailure: true,
  supports: ({ provider, credential }) => provider === PLAN_PROVIDER_ID && Boolean(credential.type === "oauth" ? credential.accessToken : credential.apiKey),
  async fetchUsage({ provider, credential, baseUrl, signal }, ctx) {
    const access = credential.type === "oauth" ? credential.accessToken : credential.apiKey;
    if (provider !== PLAN_PROVIDER_ID || !access || (baseUrl && baseUrl !== planBaseUrl())) return null;
    // Standard host ids win; a legacy row falls back to its own credential-bound
    // tenant cache, never to another account's or an ambient one.
    const tenant = credential.type === "oauth" && credential.orgId && credential.projectId
      ? { organizationId: credential.orgId, workspaceId: credential.projectId }
      : cachedTenantForAccess(access);
    // An OAuth token without its selected workspace cannot safely read a seat meter.
    if (credential.type === "oauth" && !tenant) return null;
    const quota = await refreshQuota(access, tenant, ctx.fetch as typeof fetch, signal);
    if (!quota) return null;
    // The plan name is a secondary read; keep the one this credential already had.
    if (quota.planName === undefined) {
      const previous = ctx.previousReport?.metadata?.subscriptionPlan;
      if (typeof previous === "string" && previous.trim() !== "") quota.planName = previous.trim();
    }
    const scope = {
      provider: PLAN_PROVIDER_ID,
      ...(credential.type === "oauth" ? { accountId: credential.accountId } : {}),
      ...(tenant ? { orgId: tenant.organizationId, projectId: tenant.workspaceId } : {}),
    };
    const reset = Date.parse(quota.resetAt);
    const report: UsageReport = {
      provider: PLAN_PROVIDER_ID,
      fetchedAt: quota.fetchedAt,
      limits: quota.payg === false ? [{
        id: "vibe-seat",
        label: "Vibe seat",
        scope: { ...scope, windowId: "monthly" },
        window: { id: "monthly", label: "Monthly", ...(Number.isFinite(reset) ? { resetsAt: reset } : {}) },
        amount: { unit: "percent", used: quota.usedPercent, limit: 100, usedFraction: quota.usedPercent / 100 },
        status: quota.usedPercent >= 100 ? "exhausted" : "ok",
      }] : [],
      notes: [
        ...(quota.payg !== false ? [quota.payg ? "PAYG enabled: seat allowance is not an enforced spending cap." : "PAYG status unknown: seat allowance is informational."] : []),
        "API guard is informational; it does not gate Vibe seat requests.",
      ],
      metadata: {
        ...scope,
        credentialKey: usageCredentialKey(access, tenant),
        credentialScope: usageCredentialKey("", tenant),
        subscriptionPlan: quota.planName,
        vibeQuota: quota,
        apiUsedPercent: quota.apiUsedPercent,
        apiBudget: quota.apiBudget,
        payg: quota.payg,
      },
    };
    return report;
  },
};
