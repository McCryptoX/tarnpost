import { t } from "./i18n.js";

/**
 * Error type shared by the JMAP and OAuth modules. `code` drives the UI:
 * AUTH_ERROR, CONFIG_ERROR, HOST_PERMISSION_ERROR, API_HOST_APPROVAL,
 * DUPLICATE_ACCOUNT, NETWORK_ERROR, HTTP_ERROR, INVALID_RESPONSE, CAPABILITY_MISSING,
 * JMAP_METHOD_ERROR, MASKED_EMAIL_FORBIDDEN, OAUTH_UNSUPPORTED, OAUTH_CANCELLED.
 */
export class JmapError extends Error {
  constructor(
    message,
    { code, status = null, jmapType = null, details = null, properties = null } = {}
  ) {
    super(message);
    this.name = "JmapError";
    this.code = code || "JMAP_ERROR";
    this.status = status;
    this.jmapType = jmapType;
    this.details = details;
    this.properties = Array.isArray(properties) ? properties : null;
  }
}

export const REQUEST_TIMEOUT_MS = 15 * 1000;

/**
 * fetch() with a hard timeout, so a hanging server never blocks the UI forever.
 * Network failures and timeouts both become a German NETWORK_ERROR.
 */
export async function fetchWithTimeout(url, options, networkMessage) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      throw new TypeError();
    }
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let signal = timeout;
    if (options.signal) {
      if (options.signal.aborted) throw new Error();
      const controller = new AbortController();
      const abort = () => controller.abort();
      timeout.addEventListener("abort", abort, { once: true });
      options.signal.addEventListener("abort", abort, { once: true });
      signal = controller.signal;
    }
    const init = {
      ...options, credentials: "omit", cache: "no-store", redirect: "error",
      signal,
    };
    if (options.method === "GET" && parsed.pathname === "/.well-known/jmap") {
      return await fetchJmapSession(parsed.origin, init);
    }
    if (options.method === "GET" && parsed.pathname === "/.well-known/oauth-authorization-server") {
      return await fetchOAuthMetadata(parsed.origin, init);
    }
    return await fetch(url, init);
  } catch (err) {
    if (err instanceof JmapError) {
      throw err;
    }
    if (options.signal?.aborted) {
      throw new JmapError(t("errOAuthCancelled", [], "Anmeldung abgebrochen."), { code: "OAUTH_CANCELLED" });
    }
    const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
    const seconds = REQUEST_TIMEOUT_MS / 1000;
    throw new JmapError(
      timedOut
        ? t(
            "errTimeout",
            [seconds],
            `Der Mailserver antwortet nicht (Zeitüberschreitung nach ${seconds} Sekunden). Bitte später erneut versuchen.`
          )
        : networkMessage,
      { code: "NETWORK_ERROR", details: err?.message || null }
    );
  }
}

// Manual redirects are opaque in browsers. Never follow a server-supplied
// Location with credentials. Probe only Stalwart's known same-origin path.
export async function fetchJmapSession(origin, init) {
  const response = await fetch(`${origin}/.well-known/jmap`, { ...init, redirect: "manual" });
  if (response.type === "opaqueredirect" || [301, 302, 303, 307, 308].includes(response.status)) {
    return fetch(`${origin}/jmap/session`, { ...init, redirect: "error" });
  }
  return response;
}

// OAuth metadata carries no credentials. Follow at most one redirect and
// only to the same HTTPS origin; a foreign Location is never contacted.
export async function fetchOAuthMetadata(origin, init) {
  const url = `${origin}/.well-known/oauth-authorization-server`;
  const response = await fetch(url, { ...init, redirect: "manual" });
  if (![301, 302, 303, 307, 308].includes(response.status)) {
    return response;
  }
  const location = response.headers?.get?.("location") || "";
  let target;
  try {
    target = new URL(location, url);
  } catch {
    target = null;
  }
  if (!target || target.protocol !== "https:" || target.origin !== origin || target.username || target.password) {
    throw new JmapError(
      t("errOAuthMetadataRedirect", [], "Der Server leitet die Anmelde-Informationen an eine unerwartete Adresse weiter. Tarnpost folgt dieser Weiterleitung aus Sicherheitsgründen nicht."),
      { code: "INVALID_RESPONSE", status: response.status }
    );
  }
  return fetch(target.href, { ...init, redirect: "error" });
}
