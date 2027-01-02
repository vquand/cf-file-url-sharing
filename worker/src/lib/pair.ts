export const PAIR_TTL_MS = 2 * 60 * 1000;
export const MAX_LIVE_PAIR_CODES_PER_CLIENT = 10;

/** Short human check code shown on both the waiting device and the approval page. */
export function pairCheck(code: string): string {
  let hash = 2166136261;
  for (let i = 0; i < code.length; i++) {
    hash ^= code.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return String((hash >>> 0) % 1000).padStart(3, "0");
}
