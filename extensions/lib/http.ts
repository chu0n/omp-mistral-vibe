/**
 * One bound for every outbound request.
 *
 * A login, a refresh, or a doctor probe must fail on its own deadline instead
 * of waiting on a dead socket. OMP can abort a refresh through its own signal;
 * combining the two keeps that path intact.
 */

const DEFAULT_TIMEOUT_MS = 15_000;

export function httpTimeoutMs(): number {
  const configured = Number(process.env.MISTRAL_VIBE_HTTP_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_TIMEOUT_MS;
}

/** The caller's signal plus this process's request deadline, whichever fires first. */
export function boundedSignal(signal?: AbortSignal): AbortSignal {
  const deadline = AbortSignal.timeout(httpTimeoutMs());
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}
