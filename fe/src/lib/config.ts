const PRODUCTION_API_URL = "https://quill-c05l.onrender.com";
const LOCAL_API_URL = "http://localhost:3001";
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isLocalBrowserHost(): boolean {
  const hostname = typeof window === "undefined" ? "" : window.location.hostname;
  return LOCAL_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost");
}

function resolveApiBaseUrl(): string {
  // Localhost always targets the local API, even when a production URL is
  // present in the developer's environment. Deployed builds may override the
  // production default for preview/staging deployments.
  if (isLocalBrowserHost()) return LOCAL_API_URL;

  const configuredUrl =
    typeof process !== "undefined"
      ? process.env.BUN_PUBLIC_API_URL?.trim()
      : undefined;
  if (!configuredUrl) return PRODUCTION_API_URL;

  // A stale Vercel/Bun build variable must never make a public deployment
  // send users to their own machine. Keep localhost API URLs local-only.
  try {
    const configured = new URL(configuredUrl);
    const pointsToLocalhost =
      LOCAL_HOSTNAMES.has(configured.hostname) ||
      configured.hostname.endsWith(".localhost");
    return (pointsToLocalhost ? PRODUCTION_API_URL : configured.origin).replace(/\/+$/, "");
  } catch {
    return PRODUCTION_API_URL;
  }
}

export const IS_LOCAL_HOST = isLocalBrowserHost();
export const API_BASE_URL = resolveApiBaseUrl();
export const HEALTH_CHECK_URL =
  !IS_LOCAL_HOST && API_BASE_URL === PRODUCTION_API_URL
    ? "/api/status"
    : `${API_BASE_URL}/health`;
export const DIRECT_HEALTH_CHECK_URL = `${API_BASE_URL}/health`;
