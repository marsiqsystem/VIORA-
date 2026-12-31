// fetchWithTimeout — a drop-in `fetch` that aborts after a deadline.
//
// Why: several server routes call third-party APIs (DTDC / Velocity / Delhivery
// tracking, Wix, Razorpay). Node's fetch has NO default timeout, so if a courier
// API hangs, the awaiting request (e.g. a tracking page, or worse, checkout) can
// hang until the platform's hard function limit — tying up the lambda and making
// the whole flow feel frozen. A per-call deadline turns "hangs forever" into a
// fast, catchable error the caller can fall back on.
//
// Usage:
//   const res = await fetchWithTimeout(url, { ...init, timeoutMs: 8000 });
// On timeout it throws a DOMException named "TimeoutError" (from AbortSignal),
// so callers that already try/catch around fetch get a clean failure instead of
// a stuck promise.

export type FetchTimeoutInit = RequestInit & { timeoutMs?: number };

/** Default deadline for a single outbound call. Generous enough for slow
 *  courier APIs, short enough that a hung call never freezes the request. */
export const DEFAULT_TIMEOUT_MS = 8000;

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: FetchTimeoutInit = {}
): Promise<Response> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, signal, ...rest } = init;

  // Compose any caller-supplied signal with our timeout so BOTH can abort.
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const composedSignal =
    signal && "any" in AbortSignal
      ? // @ts-ignore - AbortSignal.any exists on Node 20+/modern runtimes
        AbortSignal.any([signal, timeoutSignal])
      : signal || timeoutSignal;

  return fetch(input, { ...rest, signal: composedSignal });
}
