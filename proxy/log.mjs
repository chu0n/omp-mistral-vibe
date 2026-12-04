/**
 * Structured logging with a last-gate redaction pass.
 *
 * Two rules hold everywhere: a credential value never reaches a log line, and
 * a header value is never logged (only a fingerprint and its length). The
 * redactor runs over the fully formatted line, so a secret that slipped into a
 * field name or an error message is still caught.
 */

import { createHash } from 'node:crypto';

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };

const PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
];

const REPLACEMENT = '<redacted>';

export function fingerprint(value) {
  if (typeof value !== 'string' || value.length === 0) return 'empty';
  return `${createHash('sha256').update(value).digest('hex').slice(0, 8)}:len=${value.length}`;
}

function formatValue(value) {
  if (typeof value === 'string') return /\s/.test(value) ? JSON.stringify(value) : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return '"<unserializable>"';
  }
}

export function createLogger({ level = 'info', format = 'text', stream = process.stderr, now = () => new Date() } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const secrets = new Set();

  const redact = (input) => {
    if (typeof input !== 'string' || input === '') return input;
    let text = input;
    for (const secret of secrets) {
      if (secret.length >= 8) text = text.split(secret).join(REPLACEMENT);
    }
    for (const pattern of PATTERNS) text = text.replace(pattern, REPLACEMENT);
    return text;
  };

  const emit = (levelName, event, fields = {}) => {
    if ((LEVELS[levelName] ?? LEVELS.info) > threshold) return;
    const timestamp = now().toISOString();
    if (format === 'json') {
      const record = { ts: timestamp, level: levelName, event };
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined || value === null) continue;
        record[key] = typeof value === 'string' ? value : value;
      }
      stream.write(`${redact(JSON.stringify(record))}\n`);
      return;
    }
    const parts = [timestamp, levelName.toUpperCase(), event];
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined || value === null) continue;
      parts.push(`${key}=${formatValue(value)}`);
    }
    stream.write(`${redact(parts.join(' '))}\n`);
  };

  return {
    level,
    format,
    addSecret(value) {
      if (typeof value === 'string' && value.length >= 8) secrets.add(value);
    },
    redact,
    fingerprint,
    error: (event, fields) => emit('error', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    info: (event, fields) => emit('info', event, fields),
    debug: (event, fields) => emit('debug', event, fields),
  };
}

/** A logger that writes nowhere; tests use it to keep output clean. */
export function nullLogger() {
  const noop = () => {};
  return { level: 'error', format: 'text', addSecret: noop, redact: (v) => v, fingerprint, error: noop, warn: noop, info: noop, debug: noop };
}
