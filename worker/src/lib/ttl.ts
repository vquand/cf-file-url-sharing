export const ALLOWED_TTL_HOURS = [2, 12, 24, 48] as const;
export type AllowedTtlHours = (typeof ALLOWED_TTL_HOURS)[number];
export const DEFAULT_TTL_HOURS: AllowedTtlHours = 24;

export function parseTtlHours(raw: unknown): AllowedTtlHours | null {
  if (raw === undefined || raw === null) {
    return DEFAULT_TTL_HOURS;
  }
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    return null;
  }
  return (ALLOWED_TTL_HOURS as readonly number[]).includes(raw)
    ? (raw as AllowedTtlHours)
    : null;
}

export function ttlHoursToMs(hours: AllowedTtlHours): number {
  return hours * 3600 * 1000;
}

export function parseHttpUrl(raw: unknown): URL | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (!parsed.hostname) {
    return null;
  }
  return parsed;
}
