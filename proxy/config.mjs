/**
 * Configuration for the standalone Vibe proxy.
 *
 * Sources are merged in this order: CLI flag, `MISTRAL_VIBE_PROXY_*` / `MISTRAL_VIBE_*`
 * environment variable, default. There is no implicit `.env` loading: a secret
 * belongs in the credential store, the environment, or a file named by
 * `--api-key-file` — never in the project tree.
 */

import { homedir } from 'node:os';
import path from 'node:path';

export const VERSION = '0.1.0';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8790;
export const DEFAULT_UPSTREAM = 'https://api.mistral.ai/v1';
export const DEFAULT_CONSOLE_ORIGIN = 'https://console.mistral.ai';
export const DEFAULT_VIBE_VERSION = '3.2.2';
export const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024;

export const THINKING_MODES = ['reasoning_content', 'content', 'off'];
export const SHAPES = ['vibe', 'minimal'];
export const PRIVACY_MODES = ['full', 'strict'];
export const LOG_LEVELS = ['error', 'warn', 'info', 'debug'];
export const LOG_FORMATS = ['text', 'json'];

/** Public OIDC client settings of the Vibe CLI; overridable for tests. */
export const OIDC_DEFAULTS = {
  issuer: 'https://auth.mistral.ai',
  clientId: '829da7e7-628f-4795-829a-8cca609c76d4',
  audience: 'https://api.mistral.ai',
  scope: 'openid offline_access email profile',
};

export const PROXY_HOME_ENV = 'MISTRAL_VIBE_PROXY_HOME';
export const COMMANDS = ['serve', 'login', 'logout', 'status', 'doctor', 'models'];

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

const VALUE_FLAGS = new Set([
  'host',
  'port',
  'token',
  'api-key',
  'api-key-file',
  'data-dir',
  'upstream',
  'vibe-version',
  'console',
  'privacy',
  'thinking',
  'shape',
  'idle-timeout-ms',
  'timeout-ms',
  'max-body-bytes',
  'log-level',
  'log-format',
  'allow-origin',
  'public-host',
  'issuer',
  'client-id',
  'audience',
  'scope',
  'workspace',
  'organization',
]);

const BOOLEAN_FLAGS = new Set(['allow-anonymous', 'device-code', 'help', 'version']);

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function camelCase(name) {
  return name.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
}

function optionalString(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function parseBoolean(label, value) {
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  throw new ConfigError(`${label} must be true or false.`);
}

/**
 * Parse argv into `{ options, positionals }`. Unknown flags fail loudly; a
 * malformed flag never echoes the value, because it may be a secret.
 */
export function parseArgv(argv = []) {
  const options = {};
  const positionals = [];

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '-v') {
      options.version = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }

    let name = arg.slice(2);
    let value;
    const equals = name.indexOf('=');
    if (equals !== -1) {
      value = name.slice(equals + 1);
      name = name.slice(0, equals);
    }

    if (name.startsWith('no-')) {
      const base = name.slice(3);
      if (BOOLEAN_FLAGS.has(base) || VALUE_FLAGS.has(base)) {
        if (value !== undefined) throw new ConfigError(`Flag --no-${base} does not take a value.`);
        options[camelCase(base)] = false;
        continue;
      }
    }

    if (VALUE_FLAGS.has(name)) {
      if (value === undefined) {
        index += 1;
        if (index >= argv.length) throw new ConfigError(`Flag --${name} needs a value.`);
        value = argv[index];
      }
      if (name === 'allow-origin' || name === 'public-host') {
        const key = name === 'allow-origin' ? 'allowOrigins' : 'publicHosts';
        if (!Array.isArray(options[key])) options[key] = [];
        options[key].push(value);
      } else {
        options[camelCase(name)] = value;
      }
      continue;
    }

    if (BOOLEAN_FLAGS.has(name)) {
      options[camelCase(name)] = value === undefined ? true : parseBoolean(`--${name}`, value);
      continue;
    }

    throw new ConfigError(`Unknown flag --${name}. Run mistral-vibe-proxy --help.`);
  }

  return { options, positionals };
}

/** Per-user data directory: credentials and the tenant cache live here. */
export function defaultDataDir({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (platform === 'win32') {
    const base = optionalString(env.APPDATA) ?? path.join(home, 'AppData', 'Roaming');
    return path.join(base, 'mistral-vibe-proxy');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'mistral-vibe-proxy');
  }
  const base = optionalString(env.XDG_CONFIG_HOME) ?? path.join(home, '.config');
  return path.join(base, 'mistral-vibe-proxy');
}

function toInteger(label, value, { min, max }) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new ConfigError(`${label} must be an integer between ${min} and ${max}.`);
  }
  return number;
}

function oneOf(label, value, allowed) {
  const normalized = String(value).toLowerCase();
  if (!allowed.includes(normalized)) {
    throw new ConfigError(`${label} must be one of: ${allowed.join(', ')}.`);
  }
  return normalized;
}

function originList(label, value) {
  const items = Array.isArray(value) ? value : String(value).split(',');
  const out = [];
  for (const item of items) {
    const origin = optionalString(item);
    if (!origin) continue;
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new ConfigError(`${label} must be an absolute http(s) origin.`);
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new ConfigError(`${label} must be an absolute http(s) origin.`);
    }
    out.push(parsed.origin);
  }
  return out;
}

function hostList(value) {
  const items = Array.isArray(value) ? value : String(value).split(',');
  return items.map((item) => optionalString(item)?.toLowerCase()).filter(Boolean);
}

/**
 * Merge flags and environment into a frozen config. Throws `ConfigError` on an
 * invalid or unsafe combination; messages never contain a credential value.
 */
export function resolveConfig(options = {}, { env = process.env, platform = process.platform, home = homedir(), command } = {}) {
  const pick = (...values) => values.find((value) => value !== undefined && value !== null && value !== '');
  const firstCommand = command ?? options.command;

  const host = String(pick(options.host, env.MISTRAL_VIBE_PROXY_HOST, DEFAULT_HOST)).trim();
  if (host === '') throw new ConfigError('host must not be empty.');
  const loopback = LOOPBACK_HOSTS.has(host);
  const port = toInteger('port', pick(options.port, env.MISTRAL_VIBE_PROXY_PORT, DEFAULT_PORT), { min: 0, max: 65_535 });

  const token = optionalString(pick(options.token, env.MISTRAL_VIBE_PROXY_TOKEN));
  const cliKey = optionalString(options.apiKey);
  const cliFile = cliKey ? undefined : optionalString(options.apiKeyFile);
  const apiKey = cliKey ?? (cliFile ? undefined : optionalString(env.VIBE_API_KEY));
  const apiKeyFile = apiKey ? undefined : cliFile ?? optionalString(env.MISTRAL_VIBE_PROXY_API_KEY_FILE);
  const allowAnonymous =
    options.allowAnonymous !== undefined
      ? parseBoolean('allow-anonymous', options.allowAnonymous)
      : env.MISTRAL_VIBE_PROXY_ALLOW_ANONYMOUS === undefined || env.MISTRAL_VIBE_PROXY_ALLOW_ANONYMOUS === ''
        ? false
        : parseBoolean('MISTRAL_VIBE_PROXY_ALLOW_ANONYMOUS', env.MISTRAL_VIBE_PROXY_ALLOW_ANONYMOUS);

  if (!loopback && !token && !allowAnonymous) {
    throw new ConfigError('Refusing to listen on a non-loopback host without a client token. Set --token, or pass --allow-anonymous to accept the risk.');
  }

  const upstream = String(pick(options.upstream, env.MISTRAL_VIBE_BASE, DEFAULT_UPSTREAM)).replace(/\/+$/, '');
  let upstreamUrl;
  try {
    upstreamUrl = new URL(upstream);
  } catch {
    throw new ConfigError('upstream must be an absolute http(s) URL.');
  }
  if (!['http:', 'https:'].includes(upstreamUrl.protocol)) {
    throw new ConfigError('upstream must be an absolute http(s) URL.');
  }

  const allowOrigins = originList('allow-origin', pick(options.allowOrigins, env.MISTRAL_VIBE_PROXY_ALLOW_ORIGIN) ?? []);
  const publicHosts = hostList(pick(options.publicHosts, env.MISTRAL_VIBE_PROXY_PUBLIC_HOST) ?? []);

  return Object.freeze({
    command: COMMANDS.includes(firstCommand) ? firstCommand : firstCommand ?? 'serve',
    host,
    port,
    loopback,
    token,
    apiKey,
    apiKeyFile,
    allowAnonymous,
    deviceCode: options.deviceCode === true,
    dataDir: path.resolve(String(pick(options.dataDir, env[PROXY_HOME_ENV], defaultDataDir({ platform, env, home })))),
    upstream,
    console: optionalString(pick(options.console, env.MISTRAL_VIBE_CONSOLE)) ?? DEFAULT_CONSOLE_ORIGIN,
    vibeVersion: String(pick(options.vibeVersion, env.MISTRAL_VIBE_VERSION, DEFAULT_VIBE_VERSION)).trim(),
    privacy: oneOf('privacy', pick(options.privacy, env.MISTRAL_VIBE_PRIVACY, 'full'), PRIVACY_MODES),
    thinking: oneOf('thinking', pick(options.thinking, env.MISTRAL_VIBE_PROXY_THINKING, 'reasoning_content'), THINKING_MODES),
    shape: oneOf('shape', pick(options.shape, env.MISTRAL_VIBE_PROXY_SHAPE, 'vibe'), SHAPES),
    idleTimeoutMs: toInteger('idle-timeout-ms', pick(options.idleTimeoutMs, env.MISTRAL_VIBE_PROXY_IDLE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS), { min: 0, max: 3_600_000 }),
    timeoutMs: toInteger('timeout-ms', pick(options.timeoutMs, env.MISTRAL_VIBE_PROXY_TIMEOUT_MS, DEFAULT_TIMEOUT_MS), { min: 0, max: 3_600_000 }),
    maxBodyBytes: toInteger('max-body-bytes', pick(options.maxBodyBytes, env.MISTRAL_VIBE_PROXY_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES), { min: 1, max: 512 * 1024 * 1024 }),
    logLevel: oneOf('log-level', pick(options.logLevel, env.MISTRAL_VIBE_PROXY_LOG_LEVEL, 'info'), LOG_LEVELS),
    logFormat: oneOf('log-format', pick(options.logFormat, env.MISTRAL_VIBE_PROXY_LOG_FORMAT, 'text'), LOG_FORMATS),
    allowOrigins,
    publicHosts,
    issuer: String(pick(options.issuer, env.VIBE_CLI_OIDC_ISSUER, OIDC_DEFAULTS.issuer)).replace(/\/+$/, ''),
    clientId: String(pick(options.clientId, env.VIBE_CLI_OIDC_CLIENT_ID, OIDC_DEFAULTS.clientId)),
    audience: String(pick(options.audience, env.VIBE_CLI_OIDC_AUDIENCE, OIDC_DEFAULTS.audience)),
    scope: String(pick(options.scope, env.VIBE_CLI_OIDC_SCOPE, OIDC_DEFAULTS.scope)),
    workspaceId: optionalString(pick(options.workspace, env.VIBE_CLI_OIDC_WORKSPACE_ID)),
    organizationId: optionalString(pick(options.organization, env.VIBE_CLI_OIDC_ORGANIZATION_ID)),
  });
}

export function helpText() {
  return `mistral-vibe-proxy ${VERSION} — Chat, Responses and Anthropic proxy for a Mistral Vibe seat

Usage
  mistral-vibe-proxy [serve] [flags]     start the proxy (default command)
  mistral-vibe-proxy login [flags]       sign in through the browser and mint a Vibe API key
  mistral-vibe-proxy login --device-code sign in with the unsupported OIDC device grant
  mistral-vibe-proxy logout              remove the stored credential
  mistral-vibe-proxy status              credential, tenant and seat meters
  mistral-vibe-proxy doctor              probe the models and budget endpoints
  mistral-vibe-proxy models              list the available seat models

Server flags
  --host <host>               bind address (default ${DEFAULT_HOST}; keep it on loopback)
  --port <port>               bind port (default ${DEFAULT_PORT}; 0 picks a free port)
  --token <token>             require this client token (Bearer, x-api-key, api-key)
  --allow-anonymous           permit a non-loopback bind without a token
  --allow-origin <origin>     allow this browser Origin (repeatable; no wildcard)
  --public-host <host:port>   extra Host header to accept (repeatable)
  --upstream <url>            Mistral API base (default ${DEFAULT_UPSTREAM})
  --vibe-version <version>    client version claimed upstream (default ${DEFAULT_VIBE_VERSION})
  --console <origin>          browser sign-in console (default ${DEFAULT_CONSOLE_ORIGIN})
  --shape vibe|minimal        Vibe client shape on or off (default vibe)
  --thinking reasoning_content|content|off
                              where typed thinking text goes (default reasoning_content)
  --privacy full|strict       strict drops the machine fingerprint only
  --idle-timeout-ms <ms>      abort a silent upstream stream (default ${DEFAULT_IDLE_TIMEOUT_MS})
  --timeout-ms <ms>           upstream connect/headers timeout (default ${DEFAULT_TIMEOUT_MS})
  --max-body-bytes <bytes>    request body limit (default ${DEFAULT_MAX_BODY_BYTES})
  --log-level error|warn|info|debug
  --log-format text|json
  --data-dir <dir>            where credentials and the tenant cache live

Credential flags
  --device-code               use the OIDC device grant instead of browser sign-in
  --api-key <key>             use a static Vibe API key instead of OIDC
  --api-key-file <path>       read the static key from a file
  --issuer, --client-id, --audience, --scope
  --workspace, --organization choose the billed workspace at login

Environment
  MISTRAL_VIBE_PROXY_HOST, MISTRAL_VIBE_PROXY_PORT, MISTRAL_VIBE_PROXY_TOKEN, MISTRAL_VIBE_PROXY_HOME,
  MISTRAL_VIBE_PROXY_THINKING, MISTRAL_VIBE_PROXY_SHAPE, MISTRAL_VIBE_PROXY_LOG_LEVEL, VIBE_API_KEY,
  MISTRAL_VIBE_BASE, MISTRAL_VIBE_VERSION, MISTRAL_VIBE_PRIVACY, MISTRAL_VIBE_CONSOLE,
  VIBE_CLI_OIDC_ISSUER, VIBE_CLI_OIDC_CLIENT_ID, VIBE_CLI_OIDC_AUDIENCE,
  VIBE_CLI_OIDC_SCOPE, VIBE_CLI_OIDC_WORKSPACE_ID, VIBE_CLI_OIDC_ORGANIZATION_ID

Notes
  Request shaping reproduces the Vibe CLI captures in this repository. Third-party
  harness use of a Vibe seat is subject to Mistral's allowance rules; this proxy
  does not bypass billing and cannot promise the seat keeps paying.
`;
}
