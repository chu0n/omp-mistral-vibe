/**
 * Shared signed-JWT fake issuer for offline OIDC tests.
 *
 * Every token is signed with a real RSA key; every endpoint is loopback HTTP.
 * Tests supply only the claims/token response they need, not duplicated JWT
 * literals.
 */

import { createSign, generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";

export function createSigner(issuer, clientId = "client-1", kid = "test-key") {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" };
  return {
    issuer,
    clientId,
    kid,
    jwk,
    jwks: { keys: [jwk] },
    sign(claims, header = {}) {
      const head = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid, ...header })).toString("base64url");
      const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
      const signature = createSign("RSA-SHA256").update(`${head}.${body}`).sign(privateKey).toString("base64url");
      return `${head}.${body}.${signature}`;
    },
  };
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * @param {{ clientId?: string, audience?: string, tokenHandler?: (body: URLSearchParams) => unknown }} [options]
 */
export async function startFakeIssuer(options = {}) {
  const clientId = options.clientId ?? "client-1";
  const requests = [];
  let issuer;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const send = (status, body, headers = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(body));
    };
    if (url.pathname === "/.well-known/openid-configuration") {
      send(200, issuer.discovery);
      return;
    }
    if (url.pathname === "/jwks") {
      requests.push({ path: url.pathname });
      send(200, issuer.jwks);
      return;
    }
    if (url.pathname === "/token") {
      const body = new URLSearchParams(await readBody(request));
      requests.push({ path: url.pathname, body, headers: request.headers });
      if (issuer.tokenHandler) {
        const result = await issuer.tokenHandler(body, requests.length);
        send(result.status ?? 200, result.body ?? result);
        return;
      }
      send(400, { error: "invalid_request" });
      return;
    }
    send(404, { error: "not_found" });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const signer = createSigner(origin, clientId);
  issuer = {
    origin,
    clientId,
    requests,
    jwks: signer.jwks,
    discovery: {
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      jwks_uri: `${origin}/jwks`,
      device_authorization_endpoint: `${origin}/device`,
      id_token_signing_alg_values_supported: ["RS256"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    },
    sign: signer.sign,
    /** A fresh key not present in `jwks`, for rogue-signature/rotation tests. */
    rogueSigner: () => createSigner(origin, clientId, "rogue"),
    tokenHandler: options.tokenHandler,
    mint(claims = {}, extra = {}) {
      const now = Math.floor(Date.now() / 1000);
      const idToken = signer.sign({
        iss: origin,
        aud: clientId,
        sub: "subject-1",
        iat: now,
        exp: now + 900,
        ...claims,
      });
      return {
        access_token: extra.accessToken ?? "access-token",
        token_type: extra.tokenType ?? "Bearer",
        expires_in: extra.expiresIn ?? 900,
        id_token: idToken,
        ...(extra.refreshToken === null ? {} : { refresh_token: extra.refreshToken ?? "refresh-1" }),
        ...(extra.scope ? { scope: extra.scope } : {}),
      };
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
  return issuer;
}
