/**
 * Lightweight Chrome/Firefox WebExtension i18n helper with German fallback
 * (used when running unit tests outside an extension context).
 */

function substitute(template, subs) {
  return String(template ?? "").replace(/\$([1-9])/g, (match, n) => subs[n - 1] ?? match);
}

/**
 * Returns the localized message for `key`, falling back to `fallback` (or `key`)
 * when `chrome.i18n` is unavailable or does not contain the key.
 */
export function t(key, substitutions = [], fallback = "") {
  const subs = Array.isArray(substitutions)
    ? substitutions.map((s) => String(s ?? ""))
    : substitutions !== undefined && substitutions !== null && substitutions !== ""
      ? [String(substitutions)]
      : [];

  try {
    const getMessage = globalThis.chrome?.i18n?.getMessage;
    if (typeof getMessage === "function") {
      const msg = getMessage(key, subs);
      if (msg) {
        return msg;
      }
    }
  } catch {
    // Fallback below
  }

  return substitute(fallback || key, subs);
}

/**
 * Returns the browser UI locale (defaults to "de").
 */
export function getUiLocale() {
  try {
    const locale = globalThis.chrome?.i18n?.getUILanguage?.();
    if (typeof locale === "string" && locale.trim()) {
      return locale.trim();
    }
  } catch {
    // Fallback below
  }
  return "de";
}

/**
 * True when the active UI locale is English.
 */
export function isEnglishLocale() {
  return getUiLocale().toLowerCase().startsWith("en");
}

/**
 * Translates static HTML elements marked with data-i18n* attributes without innerHTML.
 */
export function applyI18n(root = document) {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = isEnglishLocale() ? "en" : "de";
  }
  if (!root || typeof root.querySelectorAll !== "function") {
    return;
  }

  for (const el of root.querySelectorAll("[data-i18n]")) {
    const key = el.getAttribute("data-i18n");
    if (key) {
      el.textContent = t(key, [], el.textContent);
    }
  }
  for (const el of root.querySelectorAll("[data-i18n-placeholder]")) {
    const key = el.getAttribute("data-i18n-placeholder");
    if (key) {
      el.setAttribute("placeholder", t(key, [], el.getAttribute("placeholder") || ""));
    }
  }
  for (const el of root.querySelectorAll("[data-i18n-title]")) {
    const key = el.getAttribute("data-i18n-title");
    if (key) {
      el.setAttribute("title", t(key, [], el.getAttribute("title") || ""));
    }
  }
  for (const el of root.querySelectorAll("[data-i18n-aria-label]")) {
    const key = el.getAttribute("data-i18n-aria-label");
    if (key) {
      el.setAttribute("aria-label", t(key, [], el.getAttribute("aria-label") || ""));
    }
  }
}
