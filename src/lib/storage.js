import { extensionApi } from "./constants.js";
import {
  DEFAULT_BASE_URL,
  SETTINGS_KEY,
  STORAGE_KEY,
} from "./constants.js";
import { LEAK_ALLOW_KEY } from "./leak-check.js";
import { JmapError } from "./errors.js";
import { t } from "./i18n.js";
import { getSiteKey, getOriginPattern, normalizeBaseUrl, tryGetServerOrigin } from "./url-utils.js";

const OAUTH_STRING_FIELDS = [
  "clientId",
  "clientKind",
  "loginId",
  "clientOrigin",
  "registeredScope",
  "registrationEndpoint",
  "tokenEndpoint",
  "revocationEndpoint",
  "scope",
  "scopeLevel",
  "refreshToken",
];

function sanitizeOAuth(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const oauth = { signedIn: raw.signedIn === true };
  for (const key of OAUTH_STRING_FIELDS) {
    oauth[key] = typeof raw[key] === "string" ? raw[key] : "";
  }
  if (oauth.clientKind !== "preregistered" && oauth.clientKind !== "dynamic") {
    oauth.clientKind = "";
  }
  return oauth;
}

export function generateProfileId() {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `acc_${globalThis.crypto.randomUUID()}`;
  }
  return `acc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function deriveDefaultLabel(username, existingCount) {
  const clean = String(username ?? "").trim();
  const at = clean.indexOf("@");
  if (at > 0) {
    return clean.slice(0, at);
  }
  return `${t("commonAccount", [], "Konto")} ${existingCount + 1}`;
}

function createEmptyConfig() {
  return {
    activeProfileId: "",
    profileOrder: [],
    profiles: {},
  };
}

function normalizeStoredProfile(profileId, storedProfile) {
  if (!storedProfile || typeof storedProfile !== "object") {
    return null;
  }
  const username =
    typeof storedProfile.username === "string"
      ? storedProfile.username.trim()
      : "";
  const label =
    typeof storedProfile.label === "string" && storedProfile.label.trim()
      ? storedProfile.label.trim()
      : username
        ? deriveDefaultLabel(username, 0)
        : t("commonAccount", [], "Konto");

  return {
    id: profileId,
    label,
    baseUrl:
      typeof storedProfile.baseUrl === "string" && storedProfile.baseUrl.trim()
        ? storedProfile.baseUrl.trim()
        : DEFAULT_BASE_URL,
    username,
    password:
      typeof storedProfile.password === "string" ? storedProfile.password : "",
    authType: storedProfile.authType === "oauth" ? "oauth" : "password",
    oauth: sanitizeOAuth(storedProfile.oauth),
  };
}

/**
 * Loads extension configuration strictly from chrome.storage.local.
 * Supports unlimited accounts and migrates legacy 2-slot configs while
 * keeping configured accounts and signed-out accounts that still have a baseUrl
 * (dropping only completely empty placeholder slots).
 * Credentials are never stored in chrome.storage.sync.
 */
export async function loadConfig() {
  const result = await extensionApi().storage.local.get(STORAGE_KEY);
  const stored = result?.[STORAGE_KEY];

  if (!stored || typeof stored !== "object" || !stored.profiles || typeof stored.profiles !== "object") {
    return createEmptyConfig();
  }

  const profiles = {};
  const profileOrder = [];

  if (Array.isArray(stored.profileOrder)) {
    // Modern unlimited-account format
    const seen = new Set();
    for (const id of stored.profileOrder) {
      if (typeof id !== "string" || !id || seen.has(id)) {
        continue;
      }
      const normalized = normalizeStoredProfile(id, stored.profiles[id]);
      if (normalized) {
        profiles[id] = normalized;
        profileOrder.push(id);
        seen.add(id);
      }
    }
    for (const id of Object.keys(stored.profiles)) {
      if (seen.has(id)) {
        continue;
      }
      const normalized = normalizeStoredProfile(id, stored.profiles[id]);
      if (normalized) {
        profiles[id] = normalized;
        profileOrder.push(id);
      }
    }
  } else {
    // Legacy 2-slot format: keep configured accounts and signed-out accounts
    // that still carry a server URL so their baseUrl is never lost on upgrade.
    for (const id of Object.keys(stored.profiles)) {
      const normalized = normalizeStoredProfile(id, stored.profiles[id]);
      if (normalized && (isProfileConfigured(normalized) || normalized.baseUrl)) {
        profiles[id] = normalized;
        profileOrder.push(id);
      }
    }
  }

  const activeProfileId =
    typeof stored.activeProfileId === "string" && profiles[stored.activeProfileId]
      ? stored.activeProfileId
      : profileOrder.find((id) => isProfileConfigured(profiles[id])) ||
        profileOrder[0] ||
        "";

  return {
    activeProfileId,
    profileOrder,
    profiles,
  };
}

/**
 * Returns all profiles in display order as an array.
 */
export function getProfilesList(config) {
  if (!config || !config.profiles || typeof config.profiles !== "object") {
    return [];
  }
  const order = Array.isArray(config.profileOrder)
    ? config.profileOrder
    : Object.keys(config.profiles);
  return order.map((id) => config.profiles[id]).filter(Boolean);
}

/**
 * Finds an existing profile with the same server origin and username
 * (case-insensitive). Returns the matching profile or null.
 */
export function findDuplicateProfile(config, baseUrl, username, { excludeId = "" } = {}) {
  const origin = tryGetServerOrigin(baseUrl).toLowerCase();
  const user = String(username ?? "").trim().toLowerCase();
  if (!origin || !user) {
    return null;
  }
  return (
    getProfilesList(config).find(
      (profile) =>
        profile.id !== excludeId &&
        tryGetServerOrigin(profile.baseUrl).toLowerCase() === origin &&
        String(profile.username ?? "").trim().toLowerCase() === user
    ) || null
  );
}

/**
 * Adds a new account profile to chrome.storage.local.
 * Accepts an optional pre-generated `id` so OAuth session access tokens stored
 * under that ID align immediately with the persisted profile.
 * Rejects duplicates (same server origin + username) with DUPLICATE_ACCOUNT
 * unless `replaceDuplicate: true` is passed, in which case the existing entry
 * is updated in place.
 */
export function addProfile(...args) {
  return exclusive("tarnpost-storage", () => addProfileUnlocked(...args));
}

async function addProfileUnlocked(
  profileData,
  { makeActive = false, replaceDuplicate = false } = {}
) {
  const config = await loadConfig();
  const baseUrl = normalizeBaseUrl(profileData?.baseUrl);
  const username = String(profileData?.username ?? "").trim();
  const duplicate = findDuplicateProfile(config, baseUrl, username);

  if (duplicate) {
    if (!replaceDuplicate) {
      throw new JmapError(
        t("errDuplicateAccount", [], "Dieses Konto ist bereits eingerichtet."),
        {
          code: "DUPLICATE_ACCOUNT",
          details: duplicate.id,
        }
      );
    }
    const requestedLabel = String(profileData?.label ?? "").trim();
    const updatedProfile = {
      id: duplicate.id,
      label: requestedLabel || duplicate.label || deriveDefaultLabel(username, 0),
      baseUrl,
      username,
      password: String(profileData?.password ?? ""),
      authType: profileData?.authType === "oauth" ? "oauth" : "password",
      oauth: sanitizeOAuth(profileData?.oauth),
    };
    const updatedConfig = {
      ...config,
      activeProfileId: makeActive || (isProfileConfigured(updatedProfile) &&
        !isProfileConfigured(config.profiles[config.activeProfileId])) ? duplicate.id : config.activeProfileId,
      profiles: {
        ...config.profiles,
        [duplicate.id]: updatedProfile,
      },
    };
    await extensionApi().storage.local.set({ [STORAGE_KEY]: updatedConfig });
    return {
      config: updatedConfig,
      profile: updatedProfile,
      replacedExisting: true,
      previousProfile: duplicate,
    };
  }

  const requestedId =
    typeof profileData?.id === "string" && profileData.id.trim()
      ? profileData.id.trim()
      : "";
  const id =
    requestedId && !config.profiles[requestedId]
      ? requestedId
      : generateProfileId();

  const label =
    String(profileData?.label ?? "").trim() ||
    deriveDefaultLabel(username, config.profileOrder.length);

  const profile = {
    id,
    label,
    baseUrl,
    username,
    password: String(profileData?.password ?? ""),
    authType: profileData?.authType === "oauth" ? "oauth" : "password",
    oauth: sanitizeOAuth(profileData?.oauth),
  };

  const profileOrder = [...config.profileOrder, id];
  const profiles = { ...config.profiles, [id]: profile };
  const activeProfileId =
    makeActive || !config.activeProfileId || !config.profiles[config.activeProfileId] ||
    (isProfileConfigured(profile) && !isProfileConfigured(config.profiles[config.activeProfileId]))
      ? id
      : config.activeProfileId;

  const updatedConfig = { activeProfileId, profileOrder, profiles };
  const byProfile = await readLeakApprovals(config);
  await extensionApi().storage.local.set({
    [STORAGE_KEY]: updatedConfig, [LEAK_ALLOW_KEY]: { byProfile },
  });
  return {
    config: updatedConfig,
    profile,
    replacedExisting: false,
    previousProfile: null,
  };
}

/**
 * Persists updates for an existing profile in chrome.storage.local.
 */
export function saveProfile(...args) {
  return exclusive("tarnpost-storage", () => saveProfileUnlocked(...args));
}

// Capture the exact credentials being replaced, including any token rotated
// in another window since this settings card was rendered.
export function replaceProfileLogin(profileId, patch, expected) {
  return exclusive("tarnpost-storage", async () => {
    const previous = await loadConfig();
    if (expected && !sameCredentials(previous.profiles[profileId], expected)) {
      throw new JmapError(t("errLoginChanged", [], "Die Anmeldung hat sich geändert. Bitte neu laden."), { code: "AUTH_ERROR" });
    }
    const config = await saveProfileUnlocked(profileId, patch, previous);
    return { config, previousProfile: previous.profiles[profileId] };
  });
}

async function saveProfileUnlocked(profileId, patch, config) {
  config ??= await loadConfig();
  const current = config.profiles[profileId];
  if (!current) {
    throw new Error(t("errUnknownProfile", [], "Unbekanntes Kontoprofil."));
  }

  const nextBaseUrl =
    patch.baseUrl !== undefined
      ? normalizeBaseUrl(patch.baseUrl)
      : current.baseUrl;

  const nextUsername =
    patch.username !== undefined
      ? String(patch.username).trim()
      : current.username;

  if ((patch.username !== undefined || patch.baseUrl !== undefined) &&
      findDuplicateProfile(config, nextBaseUrl, nextUsername, { excludeId: profileId })) {
    throw new JmapError(t("errDuplicateAccount", [], "Dieses Konto ist bereits eingerichtet."), {
      code: "DUPLICATE_ACCOUNT",
    });
  }

  const nextLabel =
    patch.label !== undefined
      ? String(patch.label).trim() || current.label || deriveDefaultLabel(nextUsername, 0)
      : current.label;

  const nextPassword =
    patch.password !== undefined ? String(patch.password) : current.password;

  const nextAuthType =
    patch.authType !== undefined
      ? patch.authType === "oauth"
        ? "oauth"
        : "password"
      : current.authType;

  const nextOAuth =
    patch.oauth !== undefined ? sanitizeOAuth(patch.oauth) : current.oauth;

  const updatedConfig = {
    ...config,
    profiles: {
      ...config.profiles,
      [profileId]: {
        id: profileId,
        label: nextLabel,
        baseUrl: nextBaseUrl,
        username: nextUsername,
        password: nextPassword,
        authType: nextAuthType,
        oauth: nextOAuth,
      },
    },
  };

  await extensionApi().storage.local.set({ [STORAGE_KEY]: updatedConfig });
  return updatedConfig;
}

/**
 * Updates OAuth fields of one profile (e.g. a rotated refresh token) without
 * touching anything else.
 */
export function updateProfileOAuth(...args) {
  return exclusive("tarnpost-storage", () => updateProfileOAuthUnlocked(...args));
}

async function updateProfileOAuthUnlocked(profileId, oauthPatch, expectedToken) {
  const config = await loadConfig();
  const current = config.profiles[profileId];
  if (expectedToken && current?.oauth?.refreshToken !== expectedToken) {
    throw new JmapError(t("errOAuthSessionExpired", [], "Die Anmeldung ist abgelaufen. Bitte in den Einstellungen neu anmelden."), { code: "AUTH_ERROR" });
  }
  if (!current?.oauth) {
    return config;
  }
  return saveProfileUnlocked(profileId, { oauth: { ...current.oauth, ...oauthPatch } }, config);
}

/**
 * Removes an account profile completely from chrome.storage.local.
 * If it was active, the first remaining account becomes active.
 */
export function removeProfile(...args) {
  return exclusive("tarnpost-storage", () => removeProfileUnlocked(...args));
}

async function removeProfileUnlocked(profileId, { returnRemoved = false } = {}) {
  const config = await loadConfig();
  const removed = config.profiles[profileId];
  if (!removed) {
    return returnRemoved ? { config, removed } : config;
  }

  const profiles = { ...config.profiles };
  delete profiles[profileId];
  const profileOrder = config.profileOrder.filter((id) => id !== profileId);
  const activeProfileId =
    config.activeProfileId === profileId
      ? profileOrder.find((id) => isProfileConfigured(profiles[id])) || profileOrder[0] || ""
      : config.activeProfileId;

  const updatedConfig = { activeProfileId, profileOrder, profiles };
  const approvals = await readLeakApprovals(config);
  delete approvals[profileId];
  await extensionApi().storage.local.set({
    [STORAGE_KEY]: updatedConfig, [LEAK_ALLOW_KEY]: { byProfile: approvals },
  });
  return returnRemoved ? { config: updatedConfig, removed } : updatedConfig;
}

/**
 * Switches the active profile in chrome.storage.local.
 */
export function setActiveProfileId(...args) {
  return exclusive("tarnpost-storage", () => setActiveProfileIdUnlocked(...args));
}

async function setActiveProfileIdUnlocked(profileId) {
  const config = await loadConfig();
  if (!config.profiles[profileId]) {
    throw new Error(t("errUnknownProfile", [], "Unbekanntes Kontoprofil."));
  }
  const updatedConfig = {
    ...config,
    activeProfileId: profileId,
  };
  await extensionApi().storage.local.set({ [STORAGE_KEY]: updatedConfig });
  return updatedConfig;
}

/**
 * Returns both the full configuration and the currently active profile (or null).
 */
export async function getActiveProfile() {
  const config = await loadConfig();
  return {
    config,
    profile: config.profiles[config.activeProfileId] || null,
  };
}

/**
 * Returns true when a profile has a server URL and either an OAuth sign-in or
 * username + password.
 */
export function isProfileConfigured(profile) {
  if (
    !profile ||
    typeof profile.baseUrl !== "string" ||
    !profile.baseUrl.trim() ||
    typeof profile.username !== "string" ||
    !profile.username.trim()
  ) {
    return false;
  }
  if (profile.authType === "oauth") {
    return Boolean(profile.oauth?.signedIn && profile.oauth.clientId);
  }
  return typeof profile.password === "string" && profile.password.length > 0;
}

/**
 * True when the profile is signed in via OAuth.
 */
export function isOAuthProfile(profile) {
  return profile?.authType === "oauth" && Boolean(profile.oauth?.signedIn);
}

/**
 * Returns a human-readable German display name for a profile.
 */
export function getProfileDisplayName(profile) {
  if (!profile) {
    return t("commonAccount", [], "Konto");
  }
  const label = typeof profile.label === "string" ? profile.label.trim() : "";
  const username =
    typeof profile.username === "string" ? profile.username.trim() : "";

  if (label && username && label !== username) {
    return `${label} (${username})`;
  }
  return label || username || t("commonAccount", [], "Konto");
}

function sanitizeOriginList(raw) {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const origin of raw) {
    if (typeof origin !== "string" || !origin || seen.has(origin)) {
      continue;
    }
    seen.add(origin);
    out.push(origin);
  }
  return out;
}

function sanitizeOriginMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const map = {};
  for (const [profileId, list] of Object.entries(raw)) {
    if (!profileId) {
      continue;
    }
    const clean = sanitizeOriginList(list);
    if (clean.length > 0) {
      map[profileId] = clean;
    }
  }
  return map;
}

/**
 * Loads general (non-credential) settings from chrome.storage.local.
 * Pause and per-site lists from the short-lived 2.3.1 line are ignored here;
 * stored values stay untouched in storage but have no effect anymore.
 */
export async function loadSettings() {
  const result = await extensionApi().storage.local.get(SETTINGS_KEY);
  const stored = result?.[SETTINGS_KEY];
  return {
    fieldSuggestions: Boolean(stored && (stored.fieldSuggestions === true || stored.siteCounter === true)),
    // Extra JMAP/OAuth hosts the user approved because a server points its
    // apiUrl or auth endpoints to another host (e.g. a second domain).
    approvedApiOrigins: sanitizeOriginList(stored?.approvedApiOrigins),
    // Per-profile tracking of which account requested each extra origin, so
    // unused approvals and host permissions can be removed when deleting it.
    approvedApiOriginsByProfile: sanitizeOriginMap(stored?.approvedApiOriginsByProfile),
  };
}

/**
 * Saves general settings in chrome.storage.local.
 */
export function saveSettings(...args) {
  return exclusive("tarnpost-storage", () => saveSettingsUnlocked(...args));
}

async function saveSettingsUnlocked(patch) {
  const current = await loadSettings();
  const next = { ...current, ...patch };
  await extensionApi().storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

/**
 * Records that `profileId` approved access to `origin` (deduplicated).
 */
export function recordApiOriginApproval(...args) {
  return exclusive("tarnpost-storage", () => recordApiOriginApprovalUnlocked(...args));
}

async function recordApiOriginApprovalUnlocked(profileId, origin) {
  if (typeof origin !== "string" || !origin) {
    return loadSettings();
  }
  const settings = await loadSettings();
  const approvedApiOrigins = sanitizeOriginList([
    ...settings.approvedApiOrigins,
    origin,
  ]);
  const approvedApiOriginsByProfile = { ...settings.approvedApiOriginsByProfile };
  if (profileId) {
    approvedApiOriginsByProfile[profileId] = sanitizeOriginList([
      ...(approvedApiOriginsByProfile[profileId] || []),
      origin,
    ]);
  }
  return saveSettingsUnlocked({ approvedApiOrigins, approvedApiOriginsByProfile });
}

/**
 * Moves per-profile origin approvals from `fromProfileId` to `toProfileId`
 * (used when adding a duplicate account updates the existing profile).
 */
export function transferApiOriginApprovals(...args) {
  return exclusive("tarnpost-storage", () => transferApiOriginApprovalsUnlocked(...args));
}

async function transferApiOriginApprovalsUnlocked(fromProfileId, toProfileId) {
  if (!fromProfileId || !toProfileId || fromProfileId === toProfileId) {
    return loadSettings();
  }
  const settings = await loadSettings();
  const byProfile = { ...settings.approvedApiOriginsByProfile };
  const fromList = byProfile[fromProfileId];
  if (!fromList || fromList.length === 0) {
    return settings;
  }
  byProfile[toProfileId] = sanitizeOriginList([
    ...(byProfile[toProfileId] || []),
    ...fromList,
  ]);
  delete byProfile[fromProfileId];
  return saveSettingsUnlocked({ approvedApiOriginsByProfile: byProfile });
}

/**
 * Remove only the named owner. Another settings tab may still be adding an
 * account whose ID is not in the persisted profile list yet.
 */
export function cleanupApiOriginApprovalsForProfile(removedProfileId) {
  return exclusive("tarnpost-storage", () => cleanupApiOriginApprovalsForProfileUnlocked(removedProfileId));
}

async function cleanupApiOriginApprovalsForProfileUnlocked(removedProfileId) {
  const settings = await loadSettings();
  const byProfile = { ...settings.approvedApiOriginsByProfile };
  const remainingProfiles = getProfilesList(await loadConfig());
  const removedOrigins = new Set(byProfile[removedProfileId] || []);
  delete byProfile[removedProfileId];
  const stillApproved = new Set(Object.values(byProfile).flat());
  if (!remainingProfiles.length) {
    // Drop unowned legacy grants when the last account is gone.
    for (const origin of settings.approvedApiOrigins) {
      if (!stillApproved.has(origin)) removedOrigins.add(origin);
    }
  }
  const nextApprovedOrigins = settings.approvedApiOrigins.filter(
    (origin) => !removedOrigins.has(origin) || stillApproved.has(origin)
  );
  const nextApprovedSet = new Set(nextApprovedOrigins);
  const remainingBaseOrigins = new Set(
    remainingProfiles.map((p) => tryGetServerOrigin(p.baseUrl)).filter(Boolean)
  );

  const revokableOrigins = [...removedOrigins].filter(
    (origin) => !nextApprovedSet.has(origin) && !remainingBaseOrigins.has(origin)
  );

  const updatedSettings = await saveSettingsUnlocked({
    approvedApiOrigins: nextApprovedOrigins,
    approvedApiOriginsByProfile: byProfile,
  });
  return { settings: updatedSettings, revokableOrigins, remainingBaseOrigins };
}

// Temporary browser permissions are not API approvals. Keep the two separate.
// A Web Lock identifies each live settings form across tabs and worker restarts.
const PENDING_KEY = "tarnpostPendingOrigins";
async function pendingOrigins() {
  return (await extensionApi().storage.local.get(PENDING_KEY))[PENDING_KEY] || {};
}

export function trackPendingOrigins(id, origins) {
  return exclusive("tarnpost-storage", async () => {
    const pending = await pendingOrigins();
    pending[id] = [...new Set([...(pending[id] || []), ...origins])];
    await extensionApi().storage.local.set({ [PENDING_KEY]: pending });
  });
}

async function releaseUnusedUnlocked(candidates, keep = []) {
  const config = await loadConfig();
  const settings = await loadSettings();
  const protectedPatterns = new Set([
    ...keep, ...settings.approvedApiOrigins, ...Object.values(await pendingOrigins()).flat(),
    ...getProfilesList(config).map((p) => tryGetServerOrigin(p.baseUrl)),
  ].filter(Boolean).map(getOriginPattern));
  const origins = [...new Set(candidates.filter(Boolean).map(getOriginPattern))]
    .filter((pattern) => !protectedPatterns.has(pattern));
  if (origins.length) {
    try {
      await extensionApi().permissions.remove({ origins });
    } catch {
      // The browser can refuse to drop an individual host covered by a wildcard.
    }
  }
}

export function releaseUnusedOrigins(candidates) {
  return exclusive("tarnpost-storage", () => releaseUnusedUnlocked(candidates));
}

async function finishPendingUnlocked(id, keep = "") {
  const pending = await pendingOrigins();
  const candidates = pending[id] || [];
  delete pending[id];
  await extensionApi().storage.local.set({ [PENDING_KEY]: pending });
  if (!(await loadConfig()).profiles[id]) {
    const settings = await loadSettings();
    if (settings.approvedApiOriginsByProfile[id]) {
      const result = await cleanupApiOriginApprovalsForProfileUnlocked(id);
      candidates.push(...result.revokableOrigins);
    }
  }
  await releaseUnusedUnlocked(candidates, [keep]);
}

export function finishPendingOrigins(id, keep) {
  return exclusive("tarnpost-storage", () => finishPendingUnlocked(id, keep));
}

export function cleanupClosedForms() {
  return exclusive("tarnpost-storage", async () => {
    if (!globalThis.navigator?.locks?.query) return;
    const pending = await pendingOrigins();
    const settings = await loadSettings();
    const config = await loadConfig();
    const ids = new Set([...Object.keys(pending),
      ...Object.keys(settings.approvedApiOriginsByProfile).filter((id) => !config.profiles[id])]);
    const locks = await navigator.locks.query();
    const live = new Set([...locks.held, ...locks.pending].map((lock) => lock.name));
    for (const id of ids) {
      if (!live.has("tarnpost-form-" + id)) await finishPendingUnlocked(id);
    }
  });
}

export function sameCredentials(current, expected) {
  return Boolean(current && expected && current.id === expected.id &&
    current.authType === expected.authType && current.username === expected.username &&
    current.baseUrl === expected.baseUrl && current.password === expected.password &&
    current.oauth?.loginId === expected.oauth?.loginId &&
    current.oauth?.signedIn === expected.oauth?.signedIn &&
    current.oauth?.scopeLevel === expected.oauth?.scopeLevel);
}

// Refresh-token rotation alone never invalidates open forms.
export function accountsChanged(change) {
  const visible = (config) => JSON.stringify(config, (k, v) => k === "refreshToken" ? undefined : v);
  return change && visible(change.oldValue) !== visible(change.newValue);
}

export function watchAccounts(callback) {
  extensionApi().storage.onChanged.addListener((changes, area) => {
    const change = changes[STORAGE_KEY];
    if (area !== "local" || !change) return;
    if (accountsChanged(change)) callback();
  });
}

async function readLeakApprovals(config) {
  const saved = (await extensionApi().storage.local.get(LEAK_ALLOW_KEY))[LEAK_ALLOW_KEY] || {};
  if (saved.byProfile) return saved.byProfile;
  // Legacy approvals have no owner. Never apply them across accounts.
  return config.profileOrder.length === 1 ? { [config.profileOrder[0]]: saved } : {};
}

export function leakApprovals(profile, change) {
  return exclusive("tarnpost-storage", async () => {
    const config = await loadConfig();
    if (!sameCredentials(config.profiles[profile.id], profile)) {
      throw new JmapError(t("errLoginChanged", [], "Die Anmeldung hat sich geändert. Bitte neu laden."), { code: "AUTH_ERROR" });
    }
    const byProfile = await readLeakApprovals(config);
    const allow = byProfile[profile.id] || {};
    if (change?.address && change.site) {
      const { address, site, approved } = change;
      const sites = new Set(allow[address] || []);
      if (approved) sites.add(site);
      else sites.delete(site);
      if (sites.size) allow[address] = [...sites];
      else delete allow[address];
      byProfile[profile.id] = allow;
      await extensionApi().storage.local.set({ [LEAK_ALLOW_KEY]: { byProfile } });
    }
    return allow;
  });
}

// Web Locks serialize read/modify/write across extension pages and workers.
// Without Web Locks we can still serialize operations in the current context.
const queues = new Map();
export async function exclusive(name, task) {
  if (globalThis.navigator?.locks?.request) {
    return navigator.locks.request(name, task);
  }
  const next = (queues.get(name) || Promise.resolve()).then(task, task);
  queues.set(name, next);
  try {
    return await next;
  } finally {
    if (queues.get(name) === next) queues.delete(name);
  }
}

/* ------------------------------------------------------------------------
 * Logins the mail server rejected (session only). The service worker writes
 * them, the settings page reads them to offer a new sign-in.
 * --------------------------------------------------------------------- */

export const AUTH_BLOCK_KEY = "tarnpostAuthBlocked";

export function getAuthKey(profile) {
  return `${profile?.baseUrl}\0${profile?.username}`;
}

export async function loadAuthBlocks() {
  const stored = await extensionApi().storage.session.get(AUTH_BLOCK_KEY);
  return new Set(stored?.[AUTH_BLOCK_KEY] || []);
}

export async function isAuthBlocked(profile) {
  // If session storage cannot be read, do not attempt an automatic login.
  return (await loadAuthBlocks()).has(getAuthKey(profile));
}
