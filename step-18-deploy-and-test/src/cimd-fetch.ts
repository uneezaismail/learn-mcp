import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * Checks whether a hostname is a private, loopback, link-local, or reserved address
 * (RFC 6890 / SSRF protection) before fetching external client metadata or webhook URLs.
 */
export function isDisallowedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower === "::" ||
    lower === "[::]" ||
    lower === "::1" ||
    lower === "[::1]"
  ) {
    return true;
  }

  // Strip IPv6 brackets if present
  const bare = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  const v4Target = bare.startsWith("::ffff:") ? bare.slice("::ffff:".length) : bare;

  // IPv4 private/reserved ranges
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4Target);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map(Number);
    if (octets.some((o) => o < 0 || o > 255)) {
      return true;
    }
    const [a, b] = octets;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // RFC 6598 CGNAT
      (a === 169 && b === 254) || // Link-local & cloud metadata (169.254.169.254)
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) {
      return true;
    }
  }

  // IPv6 unique-local / link-local
  if (bare.startsWith("fc") || bare.startsWith("fd") || bare.startsWith("fe80:") || bare.startsWith("::ffff:")) {
    return true;
  }

  return false;
}

/**
 * Validates that a URL is strict HTTPS, contains no embedded credentials,
 * and targets a public-routable hostname (not localhost or private/reserved IP ranges).
 */
export function assertPublicHttpsUrl(rawUrl: string, label = "URL"): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${label} is not a valid URL.`);
  }

  if (parsed.protocol !== "https:") {
    throw new Error(`${label} must use HTTPS: ${parsed.href}`);
  }

  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials.`);
  }

  if (!parsed.hostname || isDisallowedHost(parsed.hostname)) {
    throw new Error(`${label} host is not public-routable: ${parsed.hostname || "(empty)"}`);
  }

  return parsed;
}

/**
 * Executes an outbound HTTPS request enforcing SSRF protections and refusing HTTP redirects.
 */
export async function safePublicHttpsFetch(
  rawUrl: string,
  label: string,
  init?: RequestInit
): Promise<Response> {
  const parsed = assertPublicHttpsUrl(rawUrl, label);
  const res = await fetch(parsed.href, {
    ...init,
    redirect: "manual",
  });

  if ([301, 302, 303, 307, 308].includes(res.status)) {
    throw new Error(`${label} refused HTTP redirect (${res.status}): ${parsed.href}`);
  }

  return res;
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
  const headers = new Headers(init?.headers);
  if (!headers.has("User-Agent")) {
    headers.set("User-Agent", "learn-mcp-step-18-cimd/1.0");
  }

  return safePublicHttpsFetch(urlStr, "CIMD metadata resource", {
    ...init,
    headers,
  });
};
