import { getUiLocale, t } from "./i18n.js";

/**
 * Validates and normalizes a Stalwart server base URL to its HTTPS origin.
 * Throws a localized Error when the URL is missing, invalid, or not HTTPS.
 */
export function normalizeBaseUrl(rawUrl) {
  const value = String(rawUrl ?? "").trim();
  if (!value) {
    throw new Error(t("errEmptyBaseUrl", [], "Bitte eine Server-Basis-URL angeben."));
  }

  // "mail.example.com" without a scheme means https.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`;

  let parsed;
  try {
    parsed = new URL(withScheme);
    if (parsed.username || parsed.password || parsed.hostname.includes("*") || /^\.+$/.test(parsed.hostname) ||
        (!parsed.hostname.includes(".") && parsed.hostname !== "localhost")) {
      throw new Error("no dot");
    }
  } catch {
    throw new Error(
      t("errInvalidBaseUrl", [], "Ungültige Server-URL. Beispiel: https://mail.example.com")
    );
  }

  if (parsed.protocol !== "https:") {
    throw new Error(
      t("errHttpsRequired", [], "Die Server-URL muss mit https:// beginnen.")
    );
  }

  return parsed.origin;
}

/**
 * Chrome permission pattern for one server origin, e.g. "https://mail.example.com/*".
 */
export function getOriginPattern(origin) {
  return `https://${new URL(origin).hostname}/*`;
}

/**
 * Returns the HTTPS origin of a server URL, or "" if it is missing or invalid.
 */
export function tryGetServerOrigin(rawUrl) {
  try {
    return normalizeBaseUrl(rawUrl);
  } catch {
    return "";
  }
}

/**
 * Extracts sanitized website metadata from an active tab or frame URL.
 * Query strings and hashes are stripped so sensitive tokens are never sent to the mail server.
 */
export function extractSiteMetadata(tabUrl) {
  const empty = {
    hostname: "",
    displayHost: "",
    origin: "",
    url: "",
    description: "",
  };

  if (!tabUrl || typeof tabUrl !== "string") {
    return empty;
  }

  let parsed;
  try {
    parsed = new URL(tabUrl);
  } catch {
    return empty;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return empty;
  }

  const hostname = parsed.hostname.toLowerCase();
  const displayHost = hostname.replace(/^www\./i, "");
  const pathname = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";

  return {
    hostname,
    displayHost,
    origin: parsed.origin,
    url: `${parsed.origin}${pathname}`,
    description: displayHost,
  };
}

/**
 * Normalizes what the user typed into the popup's "Website" field.
 * Accepts "example.com", "www.example.com/pfad" or full URLs; a missing scheme becomes https://.
 * Returns { origin, hostname } (both empty for empty input) or throws a German Error.
 */
export function normalizeSiteInput(rawValue) {
  const value = String(rawValue ?? "").trim();
  if (!value) {
    return { origin: "", hostname: "" };
  }

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
    ? value
    : `https://${value}`;

  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(
      t(
        "errInvalidSite",
        [],
        "Ungültige Website. Beispiel: example.com oder https://example.com"
      )
    );
  }

  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.hostname || /^\.+$/.test(parsed.hostname) || parsed.username || parsed.password ||
    (!parsed.hostname.includes(".") && parsed.hostname !== "localhost")
  ) {
    throw new Error(
      t(
        "errInvalidSite",
        [],
        "Ungültige Website. Beispiel: example.com oder https://example.com"
      )
    );
  }

  return { origin: parsed.origin, hostname: parsed.hostname.toLowerCase() };
}

const PREFIX_MAX_LENGTH = 64;
const AUTO_PREFIX_MAX_LENGTH = 20;
const SECOND_LEVEL_LABELS = new Set([
  "co", "com", "org", "net", "gov", "edu", "ac", "ltd", "plc", "or", "ne", "gv",
]);

/**
 * Turns arbitrary text into a valid Stalwart emailPrefix:
 * only a–z, 0–9 and "_", no leading "_", at most `maxLength` characters.
 * Returns "" when nothing usable is left.
 */
export function sanitizePrefix(rawValue, maxLength = PREFIX_MAX_LENGTH) {
  const cleaned = String(rawValue ?? "")
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+/, "");

  return cleaned.slice(0, maxLength).replace(/_+$/, "");
}

/*
 * Shared-hosting domains where every subdomain belongs to a different owner
 * (subset of the "private" part of the Public Suffix List). There, the site is
 * the full subdomain: alice.github.io and bob.github.io are NOT the same website,
 * so they never see each other's masked addresses.
 */
const SHARED_HOSTING_SUFFIXES = new Set([
  "eu.org", "run.app", "a.run.app", "amplifyapp.com", "r2.dev", "ondigitalocean.app",
  "ts.net", "supabase.co", "ind.br", "nom.es", "gob.mx", "priv.at", "on.ca", "tokyo.jp",
  "up.railway.app", "me.uk", "nhs.uk", "mod.uk", "gouv.fr", "asso.fr", "gob.es", "id.au", "asn.au",
  "go.jp", "ed.jp", "lg.jp", "atlassian.net", "zendesk.com", "freshdesk.com",
  "myworkdayjobs.com", "personio.de", "railway.app", "deno.dev", "trycloudflare.com",
  "myfritz.net", "synology.me", "uber.space",
  "github.io", "gitlab.io", "pages.dev", "workers.dev", "netlify.app",
  "vercel.app", "web.app", "firebaseapp.com", "herokuapp.com", "onrender.com",
  "fly.dev", "glitch.me", "replit.app", "azurewebsites.net", "cloudfront.net",
  "appspot.com", "blogspot.com", "wordpress.com", "wixsite.com", "squarespace.com",
  "myshopify.com", "webflow.io", "notion.site", "carrd.co", "framer.app",
  "jimdosite.com", "ddns.net", "duckdns.org", "ngrok.io", "ngrok-free.app",
  "s3.amazonaws.com", "translate.goog", "readthedocs.io", "substack.com",
  "tumblr.com", "neocities.org", "surge.sh", "codeberg.page", "sourceforge.io",
]);

/**
 * Reduces a hostname to the website it belongs to, so subdomains count as one site:
 * "accounts.google.com" → "google.com", "shop.example.co.uk" → "example.co.uk",
 * but "alice.github.io" stays "alice.github.io" (shared hosting).
 * IP addresses are returned unchanged; "" for empty input.
 */
export function getSiteKey(hostname) {
  const host = String(hostname ?? "")
    .toLowerCase()
    .replace(/\.$/, "");
  if (!host || /^[\d.]+$/.test(host) || host.includes(":")) {
    return host;
  }

  const labels = host.split(".").filter(Boolean);
  if (host.endsWith(".sch.uk")) return labels.slice(-4).join(".");
  for (let i = 1; i < labels.length; i += 1) {
    const suffix = labels.slice(i).join(".");
    if (SHARED_HOSTING_SUFFIXES.has(suffix) || /^wd\d+\.myworkdayjobs\.com$/.test(suffix) || /^s3[.-][\w-]+\.amazonaws\.com$/.test(suffix)) {
      // One label in front of the shared suffix is the owner's site.
      return labels.slice(i - 1).join(".");
    }
  }

  const keep =
    labels.length >= 3 &&
    labels[labels.length - 1].length === 2 &&
    SECOND_LEVEL_LABELS.has(labels[labels.length - 2])
      ? 3
      : 2;
  return labels.slice(-keep).join(".");
}

/**
 * Returns the hostname stored in a masked email's forDomain (or url), or "".
 * Accepts both full origins ("https://example.com") and bare names ("example.com").
 */
export function getItemHostname(item) {
  for (const value of [item?.forDomain, item?.url]) {
    try {
      const { hostname } = normalizeSiteInput(value);
      if (hostname) {
        return hostname;
      }
    } catch {
      // try the next field
    }
  }
  return "";
}

/**
 * Derives a short, readable prefix from a website hostname,
 * e.g. "www.amazon.de" → "amazon", "accounts.google.com" → "google",
 * "shop.example.co.uk" → "example". Returns "" for IP addresses and IDN (punycode) names,
 * so the server falls back to its own random prefix.
 */
export function derivePrefixFromHostname(hostname) {
  const siteKey = getSiteKey(hostname);
  if (!siteKey || /^[\d.]+$/.test(siteKey) || siteKey.includes(":")) {
    return "";
  }
  const label = siteKey.split(".")[0];
  if (!label || label.startsWith("xn--")) {
    return "";
  }
  return sanitizePrefix(label, AUTO_PREFIX_MAX_LENGTH);
}

/**
 * Formats an ISO UTC timestamp into a German short date (e.g. 19.12.2026).
 */
export function formatDateDe(isoString) {
  if (!isoString || typeof isoString !== "string") {
    return "";
  }
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const uiLocale = getUiLocale();
  const locale = uiLocale.toLowerCase().startsWith("en") ? uiLocale : "de-DE";
  try {
    return new Intl.DateTimeFormat(locale, {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    }).format(date);
  } catch {
    const day = String(date.getUTCDate()).padStart(2, "0");
    const month = String(date.getUTCMonth() + 1).padStart(2, "0");
    const year = date.getUTCFullYear();
    return /^en(-US)?$/i.test(locale) ? `${month}/${day}/${year}` : `${day}.${month}.${year}`;
  }
}

const EXPIRY_DURATION_MS = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "90d": 90 * 24 * 60 * 60 * 1000,
};

/**
 * Computes an RFC 3339 UTC timestamp (without milliseconds) for an expiry preset.
 * Returns "" when no expiry should be set.
 */
export function computeExpiresAt(preset, nowMs = Date.now()) {
  const duration = EXPIRY_DURATION_MS[String(preset ?? "")];
  if (!duration) {
    return "";
  }
  return new Date(nowMs + duration).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Compares two hostnames by their site key (e.g. accounts.google.com and www.google.com match).
 */
export function isSameSite(hostA, hostB) {
  const keyA = getSiteKey(hostA);
  const keyB = getSiteKey(hostB);
  return Boolean(keyA && keyB && keyA === keyB);
}

/**
 * Returns a short display label for a profile (for context menu & field panel badge).
 */
export function getShortProfileName(profile) {
  const defaultLabel = t("commonAccount", [], "Konto");
  if (!profile) {
    return defaultLabel;
  }
  const label = typeof profile.label === "string" ? profile.label.trim() : "";
  if (label && !/^(Konto|Account)( \d+)?$/.test(label)) {
    return label;
  }
  const username =
    typeof profile.username === "string" ? profile.username.trim() : "";
  const at = username.indexOf("@");
  if (at > 0) {
    return username.slice(0, at);
  }
  return label || defaultLabel;
}
