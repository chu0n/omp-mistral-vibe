/**
 * Credential and tenant storage.
 *
 * One file per fact, mode 0600, written through a temp file and an atomic
 * rename so a crash cannot leave a half-written credential. A lock file
 * serialises refreshes across processes: the refresh token is single-use, so
 * two proxies refreshing the same chain would invalidate each other.
 */

import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const CREDENTIAL_FILE = 'credentials.json';
export const TENANT_FILE = 'tenant.json';
export const LOCK_FILE = 'credentials.lock';

const DEFAULT_MODE = 0o600;
const RENAME_ATTEMPTS = 3;
const RENAME_PAUSE_MS = 25;

/** A short blocking pause: the write path is synchronous and must stay ordered. */
function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

export class StoreError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StoreError';
  }
}

export function credentialPath(dir) {
  return path.join(dir, CREDENTIAL_FILE);
}

export function tenantPath(dir) {
  return path.join(dir, TENANT_FILE);
}

export function lockPath(dir) {
  return path.join(dir, LOCK_FILE);
}

/** Refuse a data directory inside a git worktree: a token must not be committed. */
export function assertOutsideRepository(dir) {
  let current = path.resolve(dir);
  for (let depth = 0; depth < 64; depth += 1) {
    if (existsSync(path.join(current, '.git'))) {
      throw new StoreError(`Refusing to store credentials inside a git worktree (${current}). Pick another --data-dir.`);
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

export function readJson(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw new StoreError(`Cannot read ${path.basename(file)} (${error?.code ?? 'io error'}).`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new StoreError(`${path.basename(file)} is not valid JSON; remove it and sign in again.`);
  }
}

/** Read a secret from a file without ever including its contents in an error. */
export function readSecretFile(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new StoreError(`Cannot read the API key file (${error?.code ?? 'io error'}).`);
  }
  const value = text.trim();
  if (value === '') throw new StoreError('The API key file is empty.');
  return value;
}

export function writeJsonAtomic(file, value, { mode = DEFAULT_MODE } = {}) {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const text = `${JSON.stringify(value, null, 2)}\n`;

  const fd = openSync(tmp, 'wx', mode);
  try {
    writeFileSync(fd, text, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  // The open mode is masked by umask; force the final mode where it is honoured.
  try {
    chmodSync(tmp, mode);
  } catch {
    // Windows has no POSIX mode; the per-user directory is the real boundary.
  }

  // A Windows sharing violation on the destination must not lose the write: the
  // caller may already have spent a single-use token on the value.
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(tmp, file);
      break;
    } catch (error) {
      const transient = ['EPERM', 'EBUSY', 'EACCES'].includes(error?.code);
      if (!transient || attempt >= RENAME_ATTEMPTS) {
        removeFile(tmp);
        throw error;
      }
      sleepSync(RENAME_PAUSE_MS * attempt);
    }
  }

  try {
    const dirFd = openSync(dir, 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // Directory fsync is best effort and unsupported on Windows.
  }
}

export function removeFile(file) {
  rmSync(file, { force: true });
}

function readLockOwner(file) {
  try {
    const [pid, at, token] = readFileSync(file, 'utf8').trim().split(/\s+/);
    return { pid: Number(pid), at: Number(at), token };
  } catch {
    return undefined;
  }
}

function lockIsFresh(file, owner, staleMs) {
  try {
    const complete = Number.isInteger(owner?.pid) && owner.pid > 0
      && Number.isFinite(owner.at) && owner.at > 0 && Boolean(owner.token);
    // open('wx') creates the file before the owner can write its record.
    const at = complete ? owner.at : statSync(file).mtimeMs;
    return Date.now() - at <= staleMs;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Run `fn` while holding an exclusive lock file. A lock older than `staleMs`
 * is stolen: a crashed process must not block sign-in forever. The owner token
 * prevents a slow holder from deleting a lock another process has taken over.
 */
/** A transient wait; the server answers it as 503 so the client retries. */
function busyLock() {
  const error = new StoreError('Another mistral-vibe-proxy process is refreshing the credential; try again in a moment.');
  error.code = 'busy';
  return error;
}

export async function withLock(file, fn, { timeoutMs = 20_000, staleMs = 120_000, pollMs = 100 } = {}) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  const token = randomBytes(8).toString('hex');

  for (;;) {
    try {
      const fd = openSync(file, 'wx', 0o600);
      try {
        writeFileSync(fd, `${process.pid} ${Date.now()} ${token}`, 'utf8');
      } finally {
        closeSync(fd);
      }
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const owner = readLockOwner(file);
      if (!lockIsFresh(file, owner, staleMs)) {
        // Claim the stale lock by renaming it: only one process can move the
        // file, so two starters cannot both delete and then enter `fn`.
        const stale = `${file}.stale.${token}`;
        let claimed = false;
        try {
          renameSync(file, stale);
          claimed = true;
        } catch {
          // Another process claimed it, or the file is held open: never spin.
        }
        if (claimed) {
          const moved = readLockOwner(stale);
          if (lockIsFresh(stale, moved, staleMs)) {
            // A fresh lock was created between our read and the rename: put it back.
            try {
              renameSync(stale, file);
            } catch {
              // The owner will notice on release; nothing else to repair.
            }
          } else {
            removeFile(stale);
          }
        }
        if (Date.now() > deadline) throw busyLock();
        await delay(pollMs);
        continue;
      }
      if (Date.now() > deadline) throw busyLock();
      await delay(pollMs);
    }
  }

  try {
    return await fn();
  } finally {
    if (readLockOwner(file)?.token === token) removeFile(file);
  }
}
