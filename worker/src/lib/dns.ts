import { logError } from "./headers";

interface DohResponse {
  Status?: number;
  Answer?: Array<{ data?: string }>;
}

function isIpLiteral(host: string): boolean {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
  if (host.includes(":")) return true;
  return false;
}

export async function checkSecurityDns(hostname: string): Promise<{ blocked: boolean }> {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host || isIpLiteral(host)) {
    return { blocked: false };
  }

  const cache = caches.default;
  const cacheKey = new Request(`https://doh-cache.internal/v1/${encodeURIComponent(host)}`);

  try {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const data = (await cached.json()) as { blocked: boolean };
      return data;
    }
  } catch {
    // ignore cache errors
  }

  try {
    const res = await fetch(
      `https://security.cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=A`,
      { headers: { Accept: "application/dns-json" } },
    );
    if (!res.ok) {
      logError("doh_http_error", `HTTP ${res.status}`, { host });
      return { blocked: false };
    }
    const json = (await res.json()) as DohResponse;
    const blocked = Array.isArray(json.Answer) && json.Answer.some((a) => a.data === "0.0.0.0");
    const result = { blocked };

    try {
      await cache.put(
        cacheKey,
        new Response(JSON.stringify(result), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "public, max-age=3600",
          },
        }),
      );
    } catch {
      // ignore cache write failure
    }

    return result;
  } catch (err) {
    logError("doh_fetch_failed", err, { host });
    return { blocked: false };
  }
}
