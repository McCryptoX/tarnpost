import { extensionApi } from "./constants.js";
import { JmapError } from "./errors.js";
import { t } from "./i18n.js";
import { loadSettings } from "./storage.js";
import { getOriginPattern } from "./url-utils.js";

/**
 * True when Chrome has granted Tarnpost access to this origin.
 */
export async function hasHostAccess(origin) {
  try {
    return await extensionApi().permissions.contains({ origins: [getOriginPattern(origin)] });
  } catch {
    return false;
  }
}

export function hostOf(origin) {
  try {
    return new URL(origin).host;
  } catch {
    return String(origin);
  }
}

/**
 * Checks a URL the server handed us (JMAP apiUrl, OAuth endpoints): it must be
 * HTTPS and on the configured server itself, or on a host the user explicitly
 * approved in the settings (and granted in Chrome). Otherwise credentials or
 * tokens would go to a host the user never chose.
 * Returns "ok", "invalid" or the foreign origin that still needs approval.
 */
export async function checkServerUrl(url, baseUrl, profileId = "") {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "invalid";
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hostname.includes("*")) {
    return "invalid";
  }
  if (parsed.origin === baseUrl) {
    return "ok";
  }
  const { approvedApiOrigins, approvedApiOriginsByProfile } = await loadSettings();
  let isApproved = false;
  if (profileId) {
    const profileList = approvedApiOriginsByProfile?.[profileId] || [];
    // A pre-existing global (legacy) approval was confirmed by the user for
    // this host. Honoring it creates no new stored approval; per-profile
    // entries only add precision for cleanup, they do not revoke it.
    isApproved =
      profileList.includes(parsed.origin) || approvedApiOrigins.includes(parsed.origin);
  } else {
    isApproved = approvedApiOrigins.includes(parsed.origin);
  }
  if (isApproved && (await hasHostAccess(parsed.origin))) {
    return "ok";
  }
  return parsed.origin;
}

export function approvalError(baseUrl, foreignOrigin, what = "") {
  const targetWhat = what || t("errApiHostWhatJmap", [], "JMAP-Aufrufe");
  const fromHost = hostOf(baseUrl);
  const toHost = hostOf(foreignOrigin);
  return new JmapError(
    t(
      "errApiHostApproval",
      [fromHost, targetWhat, toHost],
      `Der Server ${fromHost} leitet ${targetWhat} an ${toHost} weiter. Tarnpost spricht diesen Host erst an, wenn du es erlaubst.`
    ),
    { code: "API_HOST_APPROVAL", details: foreignOrigin }
  );
}
