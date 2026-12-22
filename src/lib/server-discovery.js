/**
 * Best-effort Stalwart/JMAP server discovery from an email address.
 *
 * Strictly adheres to extension rules: no external DNS/DoH service, no backend,
 * HTTPS only, `credentials: "omit"`. Callers must request temporary host
 * permissions for `buildCandidateOrigins(domain)` as the first await of a click
 * handler and revoke unused candidate permissions immediately afterward.
 */

import { JMAP_CORE_CAPABILITY } from "./constants.js";
import { SCOPE_SETTINGS } from "./oauth.js";
import { fetchJmapSession } from "./errors.js";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isJmapSession(data) {
  // Stalwart can return an empty accounts object before authentication.
  return isObject(data) &&
    isHttpsEndpoint(data.apiUrl) &&
    isObject(data.accounts) &&
    isObject(data.capabilities) &&
    isObject(data.capabilities[JMAP_CORE_CAPABILITY]);
}

function isHttpsEndpoint(value) {
  try {
    if (typeof value !== "string") return false;
    const parsed = new URL(value);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export const DISCOVERY_TIMEOUT_MS = 5000;

/**
 * Extracts a lower-case domain from an email address, or returns null when invalid.
 */
export function extractEmailDomain(rawInput) {
  const value = String(rawInput ?? "").trim();
  const at = value.indexOf("@");
  if (at <= 0 || at !== value.lastIndexOf("@")) {
    return null;
  }
  const local = value.slice(0, at).trim();
  let domain = value.slice(at + 1).trim().toLowerCase().replace(/\.$/, "");
  if (!local || !domain || /\s/.test(value)) {
    return null;
  }
  if (/[^\x00-\x7f]/.test(domain)) {
    if (!/^[\p{L}\p{M}\p{N}.-]+$/u.test(domain)) return null;
    try {
      domain = new URL("https://" + domain).hostname;
    } catch {
      return null;
    }
  }
  if (domain.length > 248 || !domain.includes(".") || domain.startsWith(".") || /[^a-z0-9.-]/.test(domain)) {
    return null;
  }
  const labels = domain.split(".");
  if (labels.some((label) => label.length > 63 || !label || label.startsWith("-") || label.endsWith("-"))) {
    return null;
  }
  return domain;
}

/**
 * Returns ordered HTTPS candidate origins to probe for a given domain.
 */
export function buildCandidateOrigins(domain) {
  const clean = String(domain ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!clean) {
    return [];
  }
  if (clean.startsWith("mail.") || clean.startsWith("jmap.")) {
    const apex = clean.replace(/^(mail|jmap)\./, "");
    return apex.includes(".") ? [`https://${clean}`, `https://${apex}`] : [`https://${clean}`];
  }
  return [
    `https://mail.${clean}`,
    `https://${clean}`,
    `https://jmap.${clean}`,
  ];
}

/**
 * Probes one HTTPS origin for `/.well-known/jmap` and (if found) checks
 * `/.well-known/oauth-authorization-server` for device-flow support.
 */
export async function probeServerOrigin(origin, { timeoutMs = DISCOVERY_TIMEOUT_MS, signal } = {}) {
  try {
    if (!isHttpsEndpoint(origin) || new URL(origin).origin !== origin) {
      return { found: false, origin };
    }
    const timeout = () => {
      if (!signal) return AbortSignal.timeout(timeoutMs);
      const controller = new AbortController();
      const abort = () => controller.abort();
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      AbortSignal.timeout(timeoutMs).addEventListener("abort", abort, { once: true });
      return controller.signal;
    };
    const response = await fetchJmapSession(origin, {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
      signal: timeout(),
    });

    if (!response.ok || !isJmapSession(await response.json())) {
      return { found: false, origin };
    }

    let hasOAuth = false;
    try {
      const oauthResp = await fetch(`${origin}/.well-known/oauth-authorization-server`, {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: timeout(),
      });
      if (oauthResp.ok) {
        const meta = await oauthResp.json();
        hasOAuth = Boolean(
          meta &&
            (!Array.isArray(meta.scopes_supported) || meta.scopes_supported.includes(SCOPE_SETTINGS)) &&
            isHttpsEndpoint(meta.device_authorization_endpoint) &&
            isHttpsEndpoint(meta.token_endpoint)
        );
      }
    } catch {
      hasOAuth = false;
    }

    return { found: true, origin, hasOAuth };
  } catch {
    return { found: false, origin };
  }
}

/**
 * Sequentially probes candidate origins derived from `email` and returns the
 * first matching JMAP server (or `match: null`).
 */
export async function discoverServerForEmail(email, { probeFn = probeServerOrigin, signal } = {}) {
  const domain = extractEmailDomain(email);
  if (!domain) {
    return { domain: null, candidates: [], match: null };
  }
  const candidates = buildCandidateOrigins(domain);
  for (const origin of candidates) {
    if (signal?.aborted) break;
    const result = await probeFn(origin, { signal });
    if (result?.found) {
      return {
        domain,
        candidates,
        match: { origin: result.origin || origin, hasOAuth: Boolean(result.hasOAuth) },
      };
    }
  }
  return { domain, candidates, match: null };
}
