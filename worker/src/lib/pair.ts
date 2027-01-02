export const PAIR_TTL_MS = 2 * 60 * 1000;
export const MAX_LIVE_PAIR_CODES_PER_CLIENT = 10;
export const MAX_LIVE_ANONYMOUS_PAIR_CODES = 500;

/** Short human check code shown on both the waiting device and the approval page. */
export function pairCheck(code: string): string {
  let hash = 2166136261;
  for (let i = 0; i < code.length; i++) {
    hash ^= code.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return String((hash >>> 0) % 1000).padStart(3, "0");
}

function ipv6Groups(input: string): number[] | null {
  const zone = input.indexOf("%");
  let ip = (zone === -1 ? input : input.slice(0, zone)).toLowerCase();
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (v4) {
    const nums = v4.slice(1).map(Number);
    if (nums.some((n) => n > 255)) return null;
    ip = ip.slice(0, v4.index) + ((nums[0] << 8) | nums[1]).toString(16) + ":" + ((nums[2] << 8) | nums[3]).toString(16);
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) =>
    part ? part.split(":").map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN)) : [];
  const left = parse(halves[0]);
  const right = halves.length === 2 ? parse(halves[1]) : [];
  const groups =
    halves.length === 2
      ? [...left, ...new Array(Math.max(0, 8 - left.length - right.length)).fill(0), ...right]
      : left;
  if (groups.length !== 8 || groups.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff)) {
    return null;
  }
  return groups;
}

/** IPv4 is keyed as-is; IPv6 is keyed by its /64 prefix so rotating addresses is not free. */
export function pairClientKey(ip: string): string {
  const value = ip.trim().toLowerCase();
  if (!value.includes(":")) return value;
  const groups = ipv6Groups(value);
  if (!groups) return value;
  return groups
    .slice(0, 4)
    .map((group) => group.toString(16).padStart(4, "0"))
    .join(":") + "::/64";
}
