/**
 * Browser OIDC authorization-code + PKCE login on an owned loopback listener.
 *
 * The vendor registers exactly `http://127.0.0.1:8766/callback`, so the
 * listener binds that port only (no random fallback), accepts one strict GET
 * callback, and closes in `finally`. The page is generic and never claims the
 * host saved anything; persistence happens after this returns.
 */

import {
  OidcError,
  buildAuthorizationUrl,
  createPkce,
  discover,
  exchangeAuthorizationCode,
  randomToken,
  startLoopback,
  validateIdToken,
} from "./oidc.mjs";
import type { PlanCredentials, PlanLoginCallbacks } from "./plan.js";

export interface BrowserOidcSettings {
  issuer: string;
  clientId: string;
  audience: string;
  scope: string;
}

export interface BrowserOidcOptions {
  /** Test seam: a registered loopback redirect other than the Vibe one. */
  redirectUri?: string;
  timeoutMs?: number;
}

/**
 * Run one browser OIDC login. Discovery happens before the listener binds, so
 * an unreachable issuer is a pre-browser error.
 */
export async function startBrowserOidcLogin(
  callbacks: PlanLoginCallbacks,
  settings: BrowserOidcSettings,
  doFetch: typeof fetch,
  options: BrowserOidcOptions = {},
): Promise<PlanCredentials> {
  if (typeof callbacks.onAuth !== "function") {
    throw new OidcError("NO_BROWSER", "listen");
  }
  const meta = await discover(settings.issuer, { fetch: doFetch, signal: callbacks.signal });
  const pkce = createPkce();
  const state = randomToken(32);
  const nonce = randomToken(32);
  const listener = await startLoopback({ redirectUri: options.redirectUri });
  try {
    const url = buildAuthorizationUrl({
      authorizationEndpoint: meta.authorizationEndpoint,
      clientId: settings.clientId,
      redirectUri: listener.redirectUri,
      scope: settings.scope,
      audience: settings.audience,
      state,
      nonce,
      challenge: pkce.challenge,
    });
    // Register the callback state before opening the browser: a very fast
    // loopback callback must not arrive before waitForCode arms the attempt.
    const codePromise = listener.waitForCode({
      state,
      timeoutMs: options.timeoutMs,
      signal: callbacks.signal,
    });
    // Both promises need a rejection handler from creation: a denial, abort or
    // timeout can arrive while an async onAuth is still pending.
    const authPromise = Promise.resolve()
      .then(() => callbacks.onAuth({ url }))
      .catch(() => {
        throw new OidcError("BROWSER_FAILED", "listen");
      });
    const [{ code }] = await Promise.all([codePromise, authPromise]);
    const tokens = await exchangeAuthorizationCode({
      tokenEndpoint: meta.tokenEndpoint,
      clientId: settings.clientId,
      code,
      redirectUri: listener.redirectUri,
      codeVerifier: pkce.verifier,
      fetch: doFetch,
      signal: callbacks.signal,
    });
    const { claims } = await validateIdToken({
      idToken: tokens.idToken,
      issuer: meta.issuer,
      clientId: settings.clientId,
      nonce,
      nonceRequired: true,
      accessToken: tokens.accessToken,
      jwksUri: meta.jwksUri,
      fetch: doFetch,
      signal: callbacks.signal,
    });
    if (!tokens.refreshToken) throw new OidcError("TOKEN_SCHEMA", "exchange");
    return {
      access: tokens.idToken,
      refresh: tokens.refreshToken,
      expires: claims.exp * 1_000,
      subject: claims.sub,
      ...(typeof claims.email === "string" && claims.email !== "" ? { email: claims.email } : {}),
      issuer: meta.issuer,
      clientId: settings.clientId,
      audience: settings.audience,
      nonce,
    };
  } catch (error) {
    if (error instanceof OidcError) throw error;
    throw new OidcError("UNEXPECTED", "callback");
  } finally {
    listener.close();
  }
}
