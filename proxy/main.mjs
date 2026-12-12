#!/usr/bin/env node
/**
 * mistral-vibe-proxy — a Chat, Responses and Anthropic proxy for a Mistral Vibe
 * seat.
 *
 * `serve` is the default command. `login` runs the console browser sign-in and
 * stores the minted Vibe API key in the per-user data directory; the hidden
 * `--device-code` uses an independent OIDC device grant. No secret is ever
 * printed.
 */

import process from 'node:process';
import { createInterface } from 'node:readline/promises';
import { CATALOG, MODEL_IDS } from './catalog.mjs';
import { AuthError, CredentialManager } from './auth.mjs';
import { createRoster } from './roster.mjs';
import { ConfigError, VERSION, helpText, parseArgv, resolveConfig } from './config.mjs';
import { createLogger } from './log.mjs';
import { createProxyServer } from './server.mjs';
import { StoreError, assertOutsideRepository, readSecretFile } from './store.mjs';

const MIN_NODE = [20, 10];

function assertNodeVersion() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1])) {
    console.error(`mistral-vibe-proxy needs Node >= ${MIN_NODE.join('.')} (found ${process.versions.node}).`);
    process.exit(1);
  }
}

function makeLogger(config) {
  const logger = createLogger({ level: config.logLevel, format: config.logFormat });
  logger.addSecret(config.token);
  logger.addSecret(config.apiKey);
  return logger;
}

/** Load `--api-key-file` into an effective config; the value stays in memory. */
function withSecretFile(config) {
  if (!config.apiKeyFile || config.apiKey) return config;
  const apiKey = readSecretFile(config.apiKeyFile);
  return Object.freeze({ ...config, apiKey });
}

function displayHost(host) {
  return host === '::1' ? '[::1]' : host;
}

function formatQuota(quota) {
  const seat = quota?.vibe_budget ?? {};
  if (typeof seat.usage_percentage !== 'number') return undefined;
  const currency = typeof seat.currency === 'string' ? seat.currency : 'USD';
  const format = (value) => {
    try {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(value);
    } catch {
      return Number(value).toFixed(2);
    }
  };
  const line =
    typeof seat.initial_budget === 'number'
      ? `${format((seat.initial_budget * seat.usage_percentage) / 100)}/${format(seat.initial_budget)} (${seat.usage_percentage.toFixed(2)}% used)`
      : `${seat.usage_percentage.toFixed(2)}% used`;
  const api = quota?.api_budget?.usage_percentage;
  const apiLine = typeof api === 'number' ? ` | API credit ${api.toFixed(2)}%` : '';
  const reset = typeof seat.reset_at === 'string' ? ` | resets ${seat.reset_at.slice(0, 10)}` : '';
  const payg = seat.payg_enabled === true ? ' | PAYG on — overflow bills' : '';
  return `${line}${apiLine}${reset}${payg}`;
}

/**
 * A startup budget failure is not always a bad key. Say which one happened so
 * a Cloudflare 5xx is not presented as a rejected credential.
 */
function staticKeyRefusal(error) {
  const code = error instanceof AuthError ? error.code : 'error';
  const detail = error instanceof Error && error.message ? error.message : 'budget check failed';
  if (code === 'quota_rejected' || code === 'credential_expired' || code === 'credential_missing') {
    return {
      headline: `static key rejected: ${detail}`,
      advice: 'Use a Vibe API key (one with vibe_budget), or run `login` for browser sign-in.',
    };
  }
  if (code === 'seat_missing') {
    return {
      headline: `static key has no Vibe seat: ${detail}`,
      advice: 'A normal Studio key bills API credits. Use a Vibe key, or run `login` for browser sign-in.',
    };
  }
  return {
    headline: `could not verify the Vibe seat: ${detail}`,
    advice: 'The upstream may be unavailable. Retry, or run `login` for browser sign-in.',
  };
}

function registerShutdown(server) {
  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    console.log(`${signal} received, shutting down.`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    try {
      process.on(signal, () => shutdown(signal));
    } catch {
      // Not every signal is available on every platform.
    }
  }
}

async function runServe(config) {
  const effective = withSecretFile(config);
  assertOutsideRepository(effective.dataDir);
  const logger = makeLogger(effective);
  const credentials = new CredentialManager({ config: effective, logger });

  // A normal Studio key authenticates, but it has no Vibe budget and would
  // bill API credits. Refuse before opening the port.
  if (effective.apiKey) {
    try {
      const quota = await credentials.quota();
      console.log(`seat ${formatQuota(quota)}`);
      if (quota.vibe_budget.payg_enabled === true) {
        console.warn(PAYG_BILLING_NOTE);
      }
    } catch (error) {
      const refusal = staticKeyRefusal(error);
      console.error(refusal.headline);
      console.error(refusal.advice);
      process.exit(1);
    }
  }

  const roster = createRoster({
    upstream: effective.upstream,
    dataDir: effective.dataDir,
    logger,
    loadCredential: () => credentials.ensure(),
  });
  await roster.prime();
  const catalog = roster.status();
  console.log(`catalog ${catalog.outcome} | ${catalog.models} models${catalog.unpriced.length > 0 ? ` | ${catalog.unpriced.length} unpriced` : ''}`);

  const server = createProxyServer({ config: effective, logger, credentials, roster });

  server.on('error', (error) => {
    if (error?.code === 'EADDRINUSE') {
      console.error(`Port ${effective.port} is already in use; pick another with --port.`);
    } else {
      console.error(`Server error: ${error?.code ?? error?.message ?? 'unknown'}.`);
    }
    process.exit(1);
  });

  await new Promise((resolve) => {
    server.listen(effective.port, effective.host, resolve);
  });

  const address = server.address();
  const port = address && typeof address === 'object' ? address.port : effective.port;
  console.log(`mistral-vibe-proxy ${VERSION} listening on http://${displayHost(effective.host)}:${port}`);
  console.log(`upstream ${effective.upstream} | shape ${effective.shape} | thinking ${effective.thinking} | privacy ${effective.privacy}`);
  console.log(effective.apiKey ? 'auth static Vibe API key' : `auth stored credential | data ${effective.dataDir}`);

  if (effective.shape === 'vibe') {
    console.log("note: the request shape is reproduced from the Vibe CLI captures in this repository. Third-party harness use of a Vibe seat is subject to Mistral's allowance rules; this proxy does not bypass billing and cannot promise the seat keeps paying.");
  } else {
    console.log('warning: shape=minimal sends no Vibe client shape, so turns may bill the API allowance instead of the Vibe seat.');
  }
  if (!effective.token) {
    console.log('warning: no client token is set; any local process that can reach this port can use the credential. Set --token to require one.');
  }

  registerShutdown(server);
}

const LOGIN_RISK_WARNING = [
  'warning: signing in to Mistral Vibe can bill this account and put it at risk.',
  'Turns may bill the API allowance or PAYG (pay-as-you-go) credits on whichever allowance Mistral bills; this login does not guarantee a Vibe seat or free usage.',
  'Mistral may limit, lock, suspend, or ban the account, which stops this login and the proxy.',
  'Continue only if you accept API/PAYG billing and account lock/ban risk.',
].join(' ');

const PAYG_BILLING_NOTE =
  'warning: pay-as-you-go is enabled; turns may bill API/PAYG credits on whichever allowance Mistral bills. This login does not guarantee continued Vibe-seat billing.';

/** A typed yes on the CLI; EOF, blank input, and SIGINT all decline. */
function confirmLoginRisk() {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY === true });
    let settled = false;
    const finish = (accepted) => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(accepted);
    };
    rl.on('SIGINT', () => finish(false));
    rl.on('close', () => finish(false));
    rl.question('Type "yes" to continue: ')
      .then((answer) => finish(answer.trim().toLowerCase() === 'yes'))
      .catch(() => finish(false));
  });
}

async function runLogin(config) {
  assertOutsideRepository(config.dataDir);
  console.warn(LOGIN_RISK_WARNING);
  if (!(await confirmLoginRisk())) {
    console.error('login cancelled: no billing and account-risk consent; nothing was changed.');
    process.exitCode = 1;
    return;
  }
  const logger = makeLogger(config);
  if (config.apiKey) {
    console.log('note: a static API key is configured and takes precedence; the stored login below is kept for later use.');
  }
  const credentials = new CredentialManager({
    config,
    logger,
    onAuth: ({ url, instructions }) => {
      if (instructions) console.log(instructions);
      console.log(`Open ${url}`);
    },
    onDeviceCode: (prompt) => {
      const minutes = Math.max(1, Math.ceil(prompt.expiresInSeconds / 60));
      console.log(`Approve code ${prompt.userCode} at ${prompt.completeUri || prompt.verificationUri}`);
      console.log(`The code expires in ${minutes} minute${minutes === 1 ? '' : 's'}.`);
    },
  });

  if (config.deviceCode) {
    console.log('note: device sign-in stores an independent OIDC grant; its ID token is scoped to the selected organization and workspace.');
    const result = await credentials.loginDeviceCode();
    const minutes = Math.max(0, Math.round((result.expiresAt - Date.now()) / 60_000));
    console.log(`Signed in (account ${result.subjectPrefix}…); the id token expires in about ${minutes} minutes.`);
    console.log(`Tenant ${result.tenantPrefix ?? 'unknown'} | data ${config.dataDir}`);
    const line = formatQuota(result.quota);
    if (line) console.log(`Seat ${line}`);
    else console.warn('warning: budget meter unavailable; authenticated sign-in does not confirm a Vibe seat or billing allowance.');
    if (result.quota.vibe_budget.payg_enabled === true) {
      console.warn(PAYG_BILLING_NOTE);
    }
    return;
  }

  const result = await credentials.loginBrowser();
  console.log(`Signed in; the Vibe API key does not expire. | data ${config.dataDir}`);
  const line = formatQuota(result.quota);
  if (line) console.log(`Seat ${line}`);
  else console.warn('warning: budget meter unavailable; authenticated sign-in does not confirm a Vibe seat or billing allowance.');
  if (result.quota.vibe_budget.payg_enabled === true) {
    console.warn(PAYG_BILLING_NOTE);
  }
}

async function runLogout(config) {
  assertOutsideRepository(config.dataDir);
  const credentials = new CredentialManager({ config });
  await credentials.clear();
  if (config.apiKey || config.apiKeyFile) {
    console.log(`Stored credential removed from ${config.dataDir}; the configured static API key remains active.`);
    return;
  }
  console.log(`Stored credential removed from ${config.dataDir}.`);
}

async function runStatus(config) {
  const credentials = new CredentialManager({ config });
  const status = await credentials.status();
  console.log(`data ${config.dataDir}`);
  console.log(`upstream ${config.upstream} | shape ${config.shape} | thinking ${config.thinking}`);
  console.log(`auth ${status.kind}${status.needsLogin ? ' (needs login)' : ''}`);
  if (status.kind === 'oidc') {
    console.log(`account ${status.subject ?? 'unknown'} | expires in ${status.expiresInSeconds}s | tenant ${status.tenantPrefix ?? 'unknown'}`);
  }
  if (status.kind === 'none') {
    console.log('run `mistral-vibe-proxy login`, or set --api-key / VIBE_API_KEY.');
    return;
  }
  if (status.kind === 'unreadable') {
    console.log(`the credential file is unreadable (${status.detail ?? 'store_error'}); remove ${config.dataDir} and sign in again.`);
    return;
  }
  const quota = await credentials.quota().catch((error) => {
    console.log(`quota unavailable (${error instanceof AuthError ? error.code : 'error'})`);
    return undefined;
  });
  const line = quota ? formatQuota(quota) : undefined;
  if (line) console.log(`seat ${line}`);
}

async function runDoctor(config) {
  const credentials = new CredentialManager({ config });
  const credential = await credentials.ensure();
  const headers = { accept: 'application/json', authorization: `Bearer ${credential.bearer}` };
  if (credential.tenant) {
    headers['x-external-organization-id'] = credential.tenant.organizationId;
    headers['x-external-workspace-id'] = credential.tenant.workspaceId;
  }
  console.log(`upstream ${config.upstream}`);
  console.log(`auth ${credential.kind}`);
  for (const path of ['/models', '/billing/budget']) {
    try {
      const response = await fetch(`${config.upstream}${path}`, { headers, signal: AbortSignal.timeout(15_000) });
      const note = response.status === 520 ? ' (Cloudflare outage)' : '';
      console.log(`${path} HTTP ${response.status}${note}`);
    } catch {
      console.log(`${path} unreachable`);
    }
  }
}

async function runModels(config) {
  const rows = CATALOG.map((model) => ({
    id: model.id,
    context: model.contextWindow,
    vision: model.vision ? 'yes' : 'no',
    reasoning: model.reasoning.join(', '),
  }));
  const width = Math.max(...rows.map((row) => row.id.length), 5);
  for (const row of rows) {
    console.log(`${row.id.padEnd(width)}  ${String(row.context).padStart(8)}  vision=${row.vision}  reasoning=${row.reasoning}`);
  }
  console.log(`\n${MODEL_IDS.length} reviewed models (offline policy data, not live membership).`);
  console.log(`The running proxy lists the live catalogue. Point a client at http://127.0.0.1:${config.port}/v1`);
}

async function main() {
  assertNodeVersion();

  let parsed;
  try {
    parsed = parseArgv(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }

  const { options, positionals } = parsed;
  if (options.help) {
    console.log(helpText());
    return;
  }
  if (options.version) {
    console.log(`mistral-vibe-proxy ${VERSION}`);
    return;
  }

  const command = positionals[0] ?? 'serve';
  if (!['serve', 'login', 'logout', 'status', 'doctor', 'models'].includes(command)) {
    console.error(`Unknown command ${command}. Run mistral-vibe-proxy --help.`);
    process.exit(2);
  }

  let config;
  try {
    config = resolveConfig(options, { command });
  } catch (error) {
    console.error(error instanceof ConfigError ? error.message : 'Invalid configuration.');
    process.exit(2);
  }

  try {
    switch (command) {
      case 'login':
        await runLogin(withSecretFile(config));
        break;
      case 'logout':
        await runLogout(config);
        break;
      case 'status':
        await runStatus(withSecretFile(config));
        break;
      case 'doctor':
        await runDoctor(withSecretFile(config));
        break;
      case 'models':
        await runModels(config);
        break;
      default:
        await runServe(config);
        break;
    }
  } catch (error) {
    if (error instanceof AuthError) {
      console.error(error.message);
    } else if (error instanceof ConfigError || error instanceof StoreError) {
      console.error(error.message);
    } else {
      console.error(`mistral-vibe-proxy failed (${error instanceof Error ? error.code ?? error.name : 'error'}).`);
    }
    process.exit(1);
  }
}

await main();
