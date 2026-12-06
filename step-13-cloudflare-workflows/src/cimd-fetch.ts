import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * Checks whether a hostname is a private, loopback, link-local, or reserved address
 * (RFC 6890 / SSRF protection) before fetching a Client ID Metadata Document.
 */
function isDisallowedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower === "::1" ||
    lower === "[::1]"
  ) {
    return true;
  }

  // Strip IPv6 brackets if present
  const bare = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;

  // IPv4 private/reserved ranges
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (ipv4Match) {
    const [, a, b] = ipv4Match.map(Number);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) {
      return true;
    }
  }

  // IPv6 unique-local / link-local
  if (bare.startsWith("fc") || bare.startsWith("fd") || bare.startsWith("fe80:")) {
    return true;
  }

  return false;
}

/**
 * Cloudflare Workers-compatible fetch transport for Better Auth's @better-auth/cimd plugin.
 * Enforces HTTPS, rejects private/special-use hosts, and refuses HTTP redirects.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<Response> => {
  const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const parsed = new URL(urlStr);

  if (parsed.protocol !== "https:") {
    throw new Error(`CIMD metadata resource must use HTTPS: ${parsed.href}`);
  }

  if (isDisallowedHost(parsed.hostname)) {
    throw new Error(`CIMD metadata host is not public-routable: ${parsed.hostname}`);
  }

  const headers = new Headers(init?.headers);
  if (!headers.has("User-Agent")) {
    headers.set("User-Agent", "learn-mcp-step-13-cimd/1.0");
  }

  const res = await fetch(parsed.href, {
    ...init,
    headers,
    redirect: init?.redirect ?? "manual",
  });

  if ([301, 302, 303, 307, 308].includes(res.status)) {
    throw new Error(`CIMD metadata fetch refused HTTP redirect (${res.status}): ${parsed.href}`);
  }

  return res;
};


