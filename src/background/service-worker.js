import { dropChangedAccounts, readList } from "../lib/address-cache.js";
import { extensionApi } from "../lib/constants.js";
import {
  CONTEXT_MENU_ID,
  FIELD_SUGGEST_ERROR_KEY,
  FIELD_SUGGEST_ORIGINS,
  FIELD_SUGGEST_SCRIPT_ID,
  SETTINGS_KEY,
  STORAGE_KEY,
} from "../lib/constants.js";
import { t } from "../lib/i18n.js";
import {
  createMaskedEmailWithPrefixFallback,
  hasHostAccess,
  JmapError,
  listMaskedEmails,
} from "../lib/jmap.js";
import {
  AUTH_BLOCK_KEY,
  accountsChanged,
  getAuthKey,
  isAuthBlocked,
  loadAuthBlocks,
  sameCredentials,
  cleanupClosedForms,
  exclusive,
  getActiveProfile,
  getProfilesList,
  isProfileConfigured,
  loadConfig,
  loadSettings,
  setActiveProfileId,
} from "../lib/storage.js";
import {
  derivePrefixFromHostname,
  extractSiteMetadata,
  getItemHostname,
  getShortProfileName,
  getSiteKey,
  isSameSite,
  tryGetServerOrigin,
} from "../lib/url-utils.js";

/* ------------------------------------------------------------------------
 * Defense in depth: content scripts (which run inside web pages when the
 * suggestion feature is on) never need chrome.storage. Restrict local storage
 * – and with it the stored credentials – to extension pages and this worker.
 * --------------------------------------------------------------------- */
try {
  const restricted = chrome.storage.local.setAccessLevel?.({
    accessLevel: "TRUSTED_CONTEXTS",
  });
  restricted?.catch?.(() => {});
} catch {
  // Older Chrome versions: keep the default access level.
}

/* ------------------------------------------------------------------------
 * Context menu (shows the active account name when configured)
 * --------------------------------------------------------------------- */

async function getContextMenuTitle() {
  try {
    const { config, profile } = await getActiveProfile();
    const configuredCount = getProfilesList(config).filter(isProfileConfigured).length;
    if (configuredCount > 1 && isProfileConfigured(profile)) {
      const name = getShortProfileName(profile);
      return t("swContextMenuProfile", [name], `Tarnadresse einfügen (${name})`);
    }
  } catch {
    // Fall back to neutral label
  }
  return t("swContextMenuDefault", [], "Tarnadresse hier einfügen");
}

let menuQueue = Promise.resolve();
function setupContextMenu() {
  menuQueue = menuQueue.then(async () => {
    const title = await getContextMenuTitle();
    await new Promise((resolve) => chrome.contextMenus.removeAll(resolve));
    await new Promise((resolve) => chrome.contextMenus.create(
      { id: CONTEXT_MENU_ID, title, contexts: ["editable"] },
      () => { void chrome.runtime.lastError; resolve(); }
    ));
  }).catch(() => {});
}

function syncContextMenuTitle() {
  menuQueue = menuQueue.then(async () => {
    const title = await getContextMenuTitle();
    await new Promise((resolve) => chrome.contextMenus.update(CONTEXT_MENU_ID, { title }, () => {
      if (chrome.runtime.lastError) setupContextMenu();
      resolve();
    }));
  }).catch(() => {});
}

chrome.runtime.onInstalled.addListener((details) => {
  setupContextMenu();
  void syncFieldSuggestScript();
  void openOptionsIfSetupNeeded(details?.reason);
  void refreshActiveTabBadge();
});

/**
 * First install: open the settings so the user can enter their server.
 * Update: if Chrome no longer grants access to a configured server (e.g. after
 * the switch from fixed hosts to user-approved hosts), open the settings, where
 * one click on "Zugriff erlauben" fixes it.
 */
async function openOptionsIfSetupNeeded(reason) {
  if (reason !== "install" && reason !== "update") {
    return;
  }
  try {
    const config = await loadConfig();
    const configured = getProfilesList(config).filter(isProfileConfigured);
    if (configured.length === 0) {
      if (reason === "install") {
        chrome.runtime.openOptionsPage();
      }
      return;
    }
    for (const profile of configured) {
      const origin = tryGetServerOrigin(profile.baseUrl);
      if (origin && !(await hasHostAccess(origin))) {
        chrome.runtime.openOptionsPage();
        return;
      }
    }
  } catch {
    // never block startup
  }
}

chrome.runtime.onConnect?.addListener((port) => {
  if (port.name !== "tarnpost-settings" ||
      !port.sender?.url?.startsWith(chrome.runtime.getURL("src/options/options.html"))) return;
  port.onDisconnect.addListener(() => {
    // Let the browser release the document's Web Locks on unload.
    setTimeout(() => void cleanupClosedForms(), 250);
  });
});

chrome.runtime.onStartup.addListener(() => {
  void cleanupClosedForms();
  setupContextMenu();
  void syncFieldSuggestScript();
  void refreshActiveTabBadge();
});

/* ------------------------------------------------------------------------
 * Optional feature: suggestions in empty e-mail fields.
 * The content script is only registered while the setting is on AND the user
 * has granted the optional "all websites" permission.
 * --------------------------------------------------------------------- */

let syncChain = Promise.resolve();

function syncFieldSuggestScript() {
  syncChain = syncChain.then(doSyncFieldSuggestScript, doSyncFieldSuggestScript);
  return syncChain;
}

async function doSyncFieldSuggestScript() {
  try {
    const settings = await loadSettings();
    const hasPermission = await extensionApi().permissions.contains({
      origins: FIELD_SUGGEST_ORIGINS,
    });
    const shouldRun = settings.fieldSuggestions && hasPermission;

    const registered = await extensionApi().scripting.getRegisteredContentScripts({
      ids: [FIELD_SUGGEST_SCRIPT_ID],
    });
    const isRegistered = registered.length > 0;

    if (shouldRun && !isRegistered) {
      await extensionApi().scripting.registerContentScripts([
        {
          id: FIELD_SUGGEST_SCRIPT_ID,
          matches: FIELD_SUGGEST_ORIGINS,
          js: ["src/content/field-suggest.js"],
          allFrames: true,
          runAt: "document_idle",
          persistAcrossSessions: true,
        },
      ]);
    } else if (!shouldRun && isRegistered) {
      await extensionApi().scripting.unregisterContentScripts({
        ids: [FIELD_SUGGEST_SCRIPT_ID],
      });
    }
    await extensionApi().storage.local.set({ [FIELD_SUGGEST_ERROR_KEY]: "" });
  } catch (err) {
    await extensionApi().storage.local
      .set({ [FIELD_SUGGEST_ERROR_KEY]: String(err?.message || err) })
      .catch(() => {});
  }
}

chrome.permissions.onAdded?.addListener(() => {
  void syncFieldSuggestScript();
  void refreshActiveTabBadge();
});

chrome.permissions.onRemoved.addListener(() => {
  void syncFieldSuggestScript();
  void refreshActiveTabBadge();
});

// Settings/config snapshots for the very frequent field-suggestion messages.
// Invalidated by the storage.onChanged listener below, so account or setting
// changes in any context are picked up before the next message is handled.
// The generation counter keeps a load that started before an invalidation
// from refilling the cache with its outdated result afterwards.
let swSettingsCache = null;
let swConfigCache = null;
let swStateGeneration = 0;

function invalidateSwStateCaches() {
  swStateGeneration += 1;
  swSettingsCache = null;
  swConfigCache = null;
}

async function getCachedSettings() {
  while (!swSettingsCache) {
    const generation = swStateGeneration;
    const loaded = await loadSettings();
    if (generation !== swStateGeneration) continue;
    // A change can land between the load and the onChanged delivery in this
    // context; a cheap second read proves the snapshot is still current.
    const verify = await loadSettings();
    if (generation === swStateGeneration &&
        JSON.stringify(verify) === JSON.stringify(loaded)) {
      swSettingsCache = verify;
    }
    // Invalidated or changed while loading: discard and reload.
  }
  return swSettingsCache;
}

async function getCachedConfig() {
  while (!swConfigCache) {
    const generation = swStateGeneration;
    const loaded = await loadConfig();
    if (generation !== swStateGeneration) continue;
    // Same guard as for the settings: never cache a snapshot that a write
    // already replaced while it was being read.
    const verify = await loadConfig();
    if (generation === swStateGeneration &&
        !accountsChanged({ oldValue: loaded, newValue: verify })) {
      swConfigCache = verify;
    }
  }
  return swConfigCache;
}

/* ------------------------------------------------------------------------
 * Stop automatic server requests after a failed login.
 * Without this, every click into an e-mail field would trigger another failed
 * login, and Stalwart may then block the whole IP address. Explicit user
 * actions (create, context menu, shortcut, popup) still try once. The block
 * ends when the credentials are saved again, a later login succeeds, or the
 * browser restarts (chrome.storage.session, never synced or written to disk).
 * --------------------------------------------------------------------- */

async function setAuthBlocked(profile, blocked) {
  try {
    await exclusive("tarnpost-auth-blocks", async () => {
      if (blocked && !sameCredentials((await loadConfig()).profiles[profile.id], profile)) return;
      const keys = await loadAuthBlocks();
      const key = getAuthKey(profile);
      if (keys.has(key) === blocked) return;
      if (blocked) keys.add(key);
      else keys.delete(key);
      await extensionApi().storage.session.set({ [AUTH_BLOCK_KEY]: [...keys] });
    });
  } catch {
    // A storage error must not turn a completed server action into a retry.
  }
}

async function clearChangedAuthBlocks({ oldValue, newValue }) {
  // Renaming or switching accounts must not lift a different login's block.
  for (const [id, before] of Object.entries(oldValue?.profiles || {})) {
    const after = newValue?.profiles?.[id];
    if (!after || getAuthKey(before) !== getAuthKey(after) ||
        before.authType !== after.authType || before.password !== after.password ||
        before.oauth?.loginId !== after.oauth?.loginId) {
      await setAuthBlocked(before, false);
    }
  }
}

/**
 * Runs a server call for a profile and keeps the login block up to date.
 */
async function withAuthTracking(profile, call) {
  try {
    const result = await call();
    await setAuthBlocked(profile, false);
    return result;
  } catch (err) {
    if (err instanceof JmapError && err.code === "AUTH_ERROR") {
      await setAuthBlocked(profile, true);
    }
    throw err;
  }
}

function authBlockedError() {
  return new JmapError(
    t(
      "errAuthBlocked",
      [],
      "Die Anmeldung am Mailserver ist fehlgeschlagen. Damit der Server deine IP-Adresse nicht sperrt, fragt Tarnpost ihn erst wieder, wenn du dich in den Einstellungen neu anmeldest oder die Zugangsdaten speicherst."
    ),
    { code: "AUTH_ERROR" }
  );
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") {
    return;
  }
  invalidateSwStateCaches();
  if (changes[SETTINGS_KEY]) {
    void syncFieldSuggestScript();
    void refreshActiveTabBadge();
  }
  if (accountsChanged(changes[STORAGE_KEY])) {
    void dropChangedAccounts(changes[STORAGE_KEY]);
    void clearChangedAuthBlocks(changes[STORAGE_KEY]);
    syncContextMenuTitle();
    void refreshActiveTabBadge();
  }
});

/* ------------------------------------------------------------------------
 * Address list for counter and suggestions: shared cache first, then the
 * server. Parallel lookups of one account share a single request.
 * --------------------------------------------------------------------- */

const listInFlight = new Map();

export async function getCachedItems(profile) {
  const known = await readList(profile);
  if (known?.fresh) {
    return known.items;
  }
  // Automatic lookups never retry a login that already failed.
  if (await isAuthBlocked(profile)) {
    throw authBlockedError();
  }
  const running = listInFlight.get(profile.id);
  if (running && sameCredentials(running.profile, profile)) {
    return running.promise;
  }
  const flight = { profile, promise: withAuthTracking(profile, () => fetchItems(profile)) };
  listInFlight.set(profile.id, flight);
  try {
    return await flight.promise;
  } finally {
    if (listInFlight.get(profile.id) === flight) {
      listInFlight.delete(profile.id);
    }
  }
}

async function fetchItems(profile, retry = true) {
  const { items, cache } = await listMaskedEmails(profile);
  if (cache === "changed") {
    throw new JmapError(t("csProfileChanged", [], "Das aktive Konto hat sich geändert. Bitte öffne die Vorschläge erneut."), {
      code: "ACCOUNT_CHANGED",
    });
  }
  if (cache === "outdated" && retry) {
    // An address changed while loading (e.g. the popup created one).
    const known = await readList(profile);
    return known?.fresh ? known.items : fetchItems(profile, false);
  }
  return items;
}

function isUsable(item) {
  if (!item.enable) {
    return false;
  }
  if (item.expiresAt) {
    const expires = Date.parse(item.expiresAt);
    if (!Number.isNaN(expires) && expires <= Date.now()) {
      return false;
    }
  }
  return true;
}

function getAccountDomain(profile) {
  const username = String(profile?.username ?? "");
  const at = username.lastIndexOf("@");
  return at >= 0 ? username.slice(at + 1) : "";
}

/**
 * The user's own mail servers (and approved JMAP hosts): no suggestions there.
 */
function getExcludedHostnames(config, settings) {
  const hosts = new Set();
  for (const origin of settings?.approvedApiOrigins || []) {
    try {
      hosts.add(new URL(origin).hostname.toLowerCase());
    } catch {
      // ignore
    }
  }
  for (const profile of getProfilesList(config)) {
    const raw = profile?.baseUrl;
    if (!raw) {
      continue;
    }
    try {
      hosts.add(new URL(raw).hostname.toLowerCase());
    } catch {
      // Ignore malformed baseUrl here
    }
  }
  return hosts;
}

function describeError(err) {
  const needsOptions =
    err instanceof JmapError &&
    ["AUTH_ERROR", "CONFIG_ERROR", "HOST_PERMISSION_ERROR", "API_HOST_APPROVAL"].includes(
      err.code
    );
  return {
    ok: false,
    error: err?.message || t("swUnknownError", [], "Unbekannter Fehler."),
    needsOptions,
    needsLogin: err instanceof JmapError && err.code === "AUTH_ERROR",
  };
}

const createFlights = new Map();

/**
 * Creates a masked address for a website, with the site name as prefix.
 * Concurrent creations for the same profile and website share one server
 * request; sequential creations always create a new address.
 */
export async function createForSite(profile, meta) {
  const flightKey = `${profile.id}\0${getSiteKey(meta.hostname)}`;
  const running = createFlights.get(flightKey);
  if (running) {
    return running;
  }
  const request = {
    description: meta.description,
    forDomain: meta.origin,
    url: meta.url,
    emailPrefix: derivePrefixFromHostname(meta.hostname),
  };
  const promise = withAuthTracking(profile, () =>
    createMaskedEmailWithPrefixFallback(profile, request)
  );
  createFlights.set(flightKey, promise);
  try {
    return await promise;
  } finally {
    if (createFlights.get(flightKey) === promise) {
      createFlights.delete(flightKey);
    }
  }
}

function buildProfilesSummary(config) {
  return getProfilesList(config).map((p) => ({
    id: p.id,
    name: getShortProfileName(p),
    configured: isProfileConfigured(p),
  }));
}

/** A lookup error names its account, so the panel can offer its re-login. */
async function lookupResponse(config, profile, meta, isCrossOriginFrame) {
  try {
    return await buildLookupResponse(config, profile, meta, isCrossOriginFrame);
  } catch (err) {
    return { ...describeError(err), profileId: profile?.id || "" };
  }
}

async function buildLookupResponse(config, profile, meta, isCrossOriginFrame) {
  if (!isProfileConfigured(profile)) {
    return { ok: true, configured: false };
  }

  const siteKey = getSiteKey(meta.hostname);
  const items = await getCachedItems(profile);
  const matches = items
    .filter((item) => isUsable(item) && getSiteKey(getItemHostname(item)) === siteKey)
    .slice(0, 5)
    .map((item) => ({ email: item.email, description: item.description }));

  return {
    ok: true,
    configured: true,
    site: siteKey,
    prefix: derivePrefixFromHostname(meta.hostname),
    accountDomain: getAccountDomain(profile),
    activeProfile: { id: profile.id, name: getShortProfileName(profile) },
    profiles: buildProfilesSummary(config),
    isCrossOriginFrame,
    matches,
  };
}

/**
 * Determines the website metadata for a message sender.
 * For cross-site iframes, strictly uses the iframe's own URL so third-party
 * embeds can NEVER see or receive the parent page's masked addresses.
 */
function resolveSenderSite(sender) {
  const tabMeta = extractSiteMetadata(sender.tab?.url || "");
  const frameMeta = extractSiteMetadata(sender.url || "");
  const isSubframe = typeof sender.frameId === "number" && sender.frameId !== 0;

  if (isSubframe) {
    return {
      meta: frameMeta,
      isCrossOriginFrame: !frameMeta.hostname || !tabMeta.hostname ||
        !isSameSite(frameMeta.hostname, tabMeta.hostname),
    };
  }

  return {
    meta: tabMeta.hostname ? tabMeta : frameMeta,
    isCrossOriginFrame: false,
  };
}

async function handleExtensionMessage(message, sender) {
  // Popup or leak check changed or inserted an address: refresh the counter.
  if (message.type === "tarnpost:refreshBadge") {
    void refreshActiveTabBadge();
    return { ok: true };
  }
  // Popup/options report a successful login: automatic lookups may resume.
  if (message.type === "tarnpost:authOk") {
    if (sender.url?.startsWith(chrome.runtime.getURL("src/")) && message.profileId) {
      const profile = (await loadConfig()).profiles[message.profileId];
      if (!profile) return { ok: false };
      await setAuthBlocked(profile, false);
      void refreshActiveTabBadge();
    }
    return { ok: true };
  }

  if (!sender.tab) {
    return {
      ok: false,
      error: t("swInvalidSender", [], "Ungültiger Absender."),
      needsOptions: false,
    };
  }

  if (message.type === "tarnpost:openOptions") {
    const { activeProfileId, profiles } = await loadConfig();
    // A panel error names its account; it may no longer be the active one.
    const targetId = profiles?.[message.profileId] ? message.profileId : activeProfileId;
    if (message.relogin === true && targetId) {
      const params = new URLSearchParams({ account: targetId, action: "relogin" });
      await extensionApi().tabs.create({ url: chrome.runtime.getURL(`src/options/options.html?${params}`) });
    } else {
      chrome.runtime.openOptionsPage();
    }
    return { ok: true };
  }

  // Immediately silence already-open tabs when the feature is turned off.
  const settings = await getCachedSettings();
  if (!settings.fieldSuggestions || !(await extensionApi().permissions.contains({ origins: FIELD_SUGGEST_ORIGINS }))) {
    return { ok: false, disabled: true, error: "", needsOptions: false };
  }

  const { meta, isCrossOriginFrame } = resolveSenderSite(sender);
  if (!meta.hostname) {
    return {
      ok: false,
      error: t("swUnavailablePage", [], "Für diese Seite nicht verfügbar."),
      needsOptions: false,
    };
  }

  let config = await getCachedConfig();
  const excludedHosts = getExcludedHostnames(config, settings);
  if (excludedHosts.has(meta.hostname.toLowerCase())) {
    return { ok: true, ignored: true };
  }

  if (message.type === "tarnpost:prefs") {
    return { ok: true };
  }

  if (message.type === "tarnpost:switchProfile") {
    if (!isProfileConfigured(config.profiles[message.profileId])) {
      return {
        ok: false,
        error: t("errUnknownProfile", [], "Unbekanntes Kontoprofil."),
        needsOptions: false,
      };
    }
    config = await setActiveProfileId(message.profileId);
    syncContextMenuTitle();
    void refreshActiveTabBadge();
    const profile = config.profiles[config.activeProfileId];
    return lookupResponse(config, profile, meta, isCrossOriginFrame);
  }

  const profile = config.profiles[config.activeProfileId];

  if (message.type === "tarnpost:lookup") {
    return lookupResponse(config, profile, meta, isCrossOriginFrame);
  }

  if (message.type === "tarnpost:create") {
    if (message.profileId !== config.activeProfileId) {
      return { ok: false, needsOptions: false, error: t("csProfileChanged", [],
        "Das aktive Konto hat sich geändert. Bitte öffne die Vorschläge erneut.") };
    }
    if (!isProfileConfigured(profile)) {
      return { ok: true, configured: false };
    }
    const created = await createForSite(profile, meta);
    void refreshActiveTabBadge();
    return { ok: true, configured: true, email: created.email };
  }

  return {
    ok: false,
    error: t("swUnknownRequest", [], "Unbekannte Anfrage."),
    needsOptions: false,
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    sender.id !== chrome.runtime.id ||
    typeof message?.type !== "string" ||
    !message.type.startsWith("tarnpost:")
  ) {
    return false;
  }
  handleExtensionMessage(message, sender)
    .then(sendResponse)
    .catch((err) => sendResponse(describeError(err)));
  return true;
});

/* ------------------------------------------------------------------------
 * Page injection helpers (self-contained — cannot reference module scope)
 * --------------------------------------------------------------------- */

/*
 * Toasts live in a CLOSED shadow root and never contain the address itself:
 * the page could otherwise read an address it was never given (e.g. when only
 * the clipboard copy worked). The host reference is kept in the extension's
 * isolated world instead of a fixed element id the page could look for.
 */
export async function fillAndCopyInPage(email, messages, expectedOrigin) {
  // The target frame may have navigated while the server created the address.
  if (location.origin !== expectedOrigin || !document.hasFocus()) return false;
  function getDeepActiveElement() {
    let element = document.activeElement;
    while (element && element.shadowRoot && element.shadowRoot.activeElement) {
      element = element.shadowRoot.activeElement;
    }
    return element;
  }

  function copyFallback(text) {
    const previouslyFocused = getDeepActiveElement();
    const wrapper = document.createElement("div");
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.top = "-9999px";
      textarea.style.left = "-9999px";
      textarea.style.opacity = "0";
      wrapper.attachShadow({ mode: "closed" }).appendChild(textarea);
      document.body.appendChild(wrapper);
      textarea.select();
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      wrapper.remove();
      if (previouslyFocused?.isConnected && document.activeElement === document.body) {
        try {
          previouslyFocused.focus({ preventScroll: true });
        } catch {
          // ignore
        }
      }
    }
  }

  function showToast(message, isError) {
    if (window.__tarnpostToast) {
      window.__tarnpostToast.remove();
    }

    const host = document.createElement("div");
    host.style.cssText =
      "all:initial!important;position:fixed!important;right:16px!important;bottom:16px!important;z-index:2147483647!important;pointer-events:none!important;";
    window.__tarnpostToast = host;

    const shadow = host.attachShadow({ mode: "closed" });
    const box = document.createElement("div");
    box.textContent = message;
    box.style.cssText = [
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif',
      "font-size:13px",
      "line-height:1.4",
      "padding:10px 14px",
      "border-radius:10px",
      "max-width:380px",
      "word-break:break-word",
      "color:#ffffff",
      `background:${isError ? "#b42318" : "#1d2939"}`,
      "box-shadow:0 10px 25px rgba(0,0,0,0.28)",
      `border:1px solid ${isError ? "rgba(255,255,255,0.2)" : "rgba(255,255,255,0.14)"}`,
      "opacity:0",
      "transform:translateY(8px)",
      "transition:opacity 160ms ease,transform 160ms ease",
    ].join(";");
    box.setAttribute("role", isError ? "alert" : "status");

    shadow.appendChild(box);
    (document.body || document.documentElement).appendChild(host);

    requestAnimationFrame(() => {
      box.style.opacity = "1";
      box.style.transform = "translateY(0)";
    });

    setTimeout(() => {
      box.style.opacity = "0";
      box.style.transform = "translateY(8px)";
      setTimeout(() => {
        host.remove();
        if (window.__tarnpostToast === host) {
          window.__tarnpostToast = null;
        }
      }, 220);
    }, 4500);
  }

  let inserted = false;
  const active = getDeepActiveElement();

  try {
    if (
      active &&
      !active.disabled &&
      !active.readOnly &&
      !active.value &&
      (active.tagName === "TEXTAREA" ||
        (active.tagName === "INPUT" && ["email", "text", "search", "url", "tel"].includes(active.type)))
    ) {
      const proto =
        active.tagName === "TEXTAREA"
          ? window.HTMLTextAreaElement?.prototype
          : window.HTMLInputElement?.prototype;
      const descriptor = proto
        ? Object.getOwnPropertyDescriptor(proto, "value")
        : null;

      if (descriptor?.set) {
        descriptor.set.call(active, email);
      } else {
        active.value = email;
      }

      active.dispatchEvent(new Event("input", { bubbles: true }));
      active.dispatchEvent(new Event("change", { bubbles: true }));
      inserted = true;
    } else if (active?.isContentEditable && window.getSelection()?.isCollapsed) {
      let ok = false;
      try {
        ok = document.execCommand("insertText", false, email);
      } catch {
        ok = false;
      }
      inserted = ok;
    }
  } catch {
    inserted = false;
  }

  let copied = false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(email);
      copied = true;
    } else {
      copied = copyFallback(email);
    }
  } catch {
    copied = copyFallback(email);
  }

  if (inserted && copied) {
    showToast(messages.insertedCopied, false);
  } else if (inserted) {
    showToast(messages.inserted, false);
  } else if (copied) {
    showToast(messages.copied, false);
  } else {
    showToast(messages.fallback, false);
  }
  return true;
}

function showToastInPage(message, isError) {
  if (window.__tarnpostToast) {
    window.__tarnpostToast.remove();
  }

  const host = document.createElement("div");
  host.style.cssText =
    "all:initial!important;position:fixed!important;right:16px!important;bottom:16px!important;z-index:2147483647!important;pointer-events:none!important;";
  window.__tarnpostToast = host;

  const shadow = host.attachShadow({ mode: "closed" });
  const box = document.createElement("div");
  box.textContent = message;
  box.style.cssText = [
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif',
    "font-size:13px",
    "line-height:1.4",
    "padding:10px 14px",
    "border-radius:10px",
    "max-width:380px",
    "word-break:break-word",
    "color:#ffffff",
    `background:${isError ? "#b42318" : "#1d2939"}`,
    "box-shadow:0 10px 25px rgba(0,0,0,0.28)",
    `border:1px solid ${isError ? "rgba(255,255,255,0.2)" : "rgba(255,255,255,0.14)"}`,
  ].join(";");
  box.setAttribute("role", isError ? "alert" : "status");

  shadow.appendChild(box);
  (document.body || document.documentElement).appendChild(host);

  setTimeout(() => {
    host.remove();
    if (window.__tarnpostToast === host) {
      window.__tarnpostToast = null;
    }
  }, 5500);
}

/* ------------------------------------------------------------------------
 * Toolbar icon badge: passive site count (only when fieldSuggestions is on
 * and website access is already granted — requires NO `tabs` permission) plus
 * short-lived red "!" error notices.
 * --------------------------------------------------------------------- */

const errorBadgeTabs = new Map();
// A suspended worker may lose the timeout that clears a temporary warning.
// Reset the global warning on wake. Per-tab badges refresh on activation.
if (extensionApi().action) {
  void extensionApi().action.setBadgeText({ text: "" })?.catch(() => {});
  void extensionApi().action.setTitle({ title: "Tarnpost" })?.catch(() => {});
  void refreshActiveTabBadge();
}
const badgeJobs = new Map();
chrome.tabs.onRemoved.addListener((id) => {
  badgeJobs.delete(id);
  errorBadgeTabs.delete(id);
});

function clearTabBadge(tabId) {
  if (typeof tabId !== "number" || errorBadgeTabs.has(tabId)) {
    return;
  }
  try {
    void extensionApi().action.setBadgeText({ tabId, text: "" })?.catch(() => {});
    void extensionApi().action.setTitle({ tabId, title: "Tarnpost" })?.catch(() => {});
  } catch {
    // ignore
  }
}

async function updateTabBadge(tabId, tabUrl) {
  if (typeof tabId !== "number" || errorBadgeTabs.has(tabId)) {
    return;
  }
  const job = {};
  badgeJobs.set(tabId, job);
  const current = () => badgeJobs.get(tabId) === job && !errorBadgeTabs.has(tabId);
  try {
    const settings = await getCachedSettings();
    if (!settings.fieldSuggestions) {
      if (current()) clearTabBadge(tabId);
      return;
    }
    const hasPermission = await extensionApi().permissions.contains({
      origins: FIELD_SUGGEST_ORIGINS,
    });
    if (!hasPermission) {
      if (current()) clearTabBadge(tabId);
      return;
    }
    const meta = extractSiteMetadata(tabUrl || "");
    if (!meta.hostname) {
      if (current()) clearTabBadge(tabId);
      return;
    }
    const config = await loadConfig();
    if (getExcludedHostnames(config, settings).has(meta.hostname.toLowerCase())) {
      if (current()) clearTabBadge(tabId);
      return;
    }
    const profile = config.profiles[config.activeProfileId];
    if (!isProfileConfigured(profile)) {
      if (current()) clearTabBadge(tabId);
      return;
    }
    const siteKey = getSiteKey(meta.hostname);
    const items = await getCachedItems(profile);
    if (!current()) {
      return;
    }
    const count = items.filter(
      (item) => isUsable(item) && getSiteKey(getItemHostname(item)) === siteKey
    ).length;
    if (count === 0) {
      if (current()) clearTabBadge(tabId);
      return;
    }
    const text = count > 9 ? "9+" : String(count);
    const title =
      count === 1
        ? t("swBadgeTitleOne", [siteKey], `Tarnpost – 1 aktive Tarnadresse für ${siteKey}`)
        : t(
            "swBadgeTitleMany",
            [count, siteKey],
            `Tarnpost – ${count} aktive Tarnadressen für ${siteKey}`
          );
    void extensionApi().action.setBadgeBackgroundColor({ tabId, color: "#3949ab" })?.catch(() => {});
    void extensionApi().action.setBadgeText({ tabId, text })?.catch(() => {});
    void extensionApi().action.setTitle({ tabId, title })?.catch(() => {});
  } catch {
    if (current()) clearTabBadge(tabId);
  } finally {
    if (badgeJobs.get(tabId) === job) badgeJobs.delete(tabId);
  }
}

async function refreshActiveTabBadge() {
  try {
    const tabs = await extensionApi().tabs.query({ active: true });
    await Promise.all(tabs.map((tab) => updateTabBadge(tab.id, tab.url || "")));
  } catch {
    // ignore when tabs cannot be queried
  }
}

chrome.tabs?.onActivated?.addListener((activeInfo) => {
  if (typeof activeInfo?.tabId !== "number") {
    return;
  }
  try {
    chrome.tabs.get(activeInfo.tabId, (tab) => {
      if (chrome.runtime.lastError || !tab) {
        return;
      }
      void updateTabBadge(tab.id, tab.url || "");
    });
  } catch {
    // ignore
  }
});

chrome.tabs?.onUpdated?.addListener((tabId, changeInfo, tab) => {
  if (!tab?.active || (changeInfo.status !== "complete" && !changeInfo.url)) {
    return;
  }
  void updateTabBadge(tabId, changeInfo.url || tab?.url || "");
});

/**
 * Shows a short notice on the toolbar icon. Works on every tab, including
 * pages that cannot be scripted (chrome://, new tab page), and needs no permission.
 */
function flagActionBadge(tabId, title) {
  const ticket = {};
  const target = typeof tabId === "number" ? { tabId } : {};
  if (typeof tabId === "number") {
    badgeJobs.delete(tabId);
    errorBadgeTabs.set(tabId, ticket);
  }
  try {
    void extensionApi().action.setBadgeBackgroundColor({ ...target, color: "#b42318" })?.catch(() => {});
    void extensionApi().action.setBadgeText({ ...target, text: "!" })?.catch(() => {});
    void extensionApi().action.setTitle({ ...target, title: `Tarnpost: ${title}` })?.catch(() => {});
  } catch {
    if (typeof tabId === "number") {
      errorBadgeTabs.delete(tabId);
    }
    return;
  }
  setTimeout(() => {
    if (typeof tabId === "number") {
      if (errorBadgeTabs.get(tabId) !== ticket) return;
      errorBadgeTabs.delete(tabId);
    }
    try {
      void extensionApi().action.setBadgeText({ ...target, text: "" })?.catch(() => {});
      void extensionApi().action.setTitle({ ...target, title: "Tarnpost" })?.catch(() => {});
    } catch {
      // ignore
    }
    void refreshActiveTabBadge();
  }, 8000);
}

async function safeShowToast(tabId, message, isError) {
  if (typeof tabId !== "number") {
    if (isError) {
      flagActionBadge(tabId, message);
    }
    return;
  }
  try {
    await extensionApi().scripting.executeScript({
      target: { tabId },
      func: showToastInPage,
      args: [message, isError],
    });
  } catch {
    // Restricted pages (e.g. chrome://) cannot be scripted: use the toolbar badge.
    if (isError) {
      flagActionBadge(tabId, message);
    }
  }
}

const deliveringTabs = new Set();

async function createAndDeliver(tabId, frameIds, sourceUrl) {
  // A double click or a repeated shortcut must not create two addresses.
  const guardKey = typeof tabId === "number" ? tabId : "none";
  if (deliveringTabs.has(guardKey)) {
    return;
  }
  deliveringTabs.add(guardKey);
  try {
    await doCreateAndDeliver(tabId, frameIds, sourceUrl);
  } finally {
    deliveringTabs.delete(guardKey);
  }
}

async function doCreateAndDeliver(tabId, frameIds, sourceUrl) {
  const meta = extractSiteMetadata(sourceUrl);
  if (!meta.hostname) {
    // Never create an address that belongs to no website (new tab page,
    // chrome:// pages, PDFs, unknown URL): it would only waste the quota.
    flagActionBadge(
      tabId,
      t(
        "swToastNoWebsite",
        [],
        "Auf dieser Seite kann keine Tarnadresse erstellt werden (keine Website erkannt)."
      )
    );
    return;
  }

  const { profile } = await getActiveProfile();
  if (!isProfileConfigured(profile)) {
    await safeShowToast(
      tabId,
      t(
        "swToastSetupNeeded",
        [],
        "Bitte zuerst in den Einstellungen von Tarnpost bei deinem Server anmelden."
      ),
      true
    );
    chrome.runtime.openOptionsPage();
    return;
  }

  try {
    const created = await createForSite(profile, meta);
    void refreshActiveTabBadge();

    if (typeof tabId === "number") {
      try {
        const messages = {
          insertedCopied: t("swToastInsertedCopied", [], "Tarnadresse eingefügt und kopiert."),
          inserted: t("swToastInserted", [], "Tarnadresse eingefügt."),
          copied: t("swToastCopied", [], "Neue Tarnadresse in die Zwischenablage kopiert."),
          fallback: t(
            "swToastCreatedFallback",
            [],
            "Tarnadresse erstellt. Du findest sie im Tarnpost-Popup."
          ),
        };
        const results = await extensionApi().scripting.executeScript({
          target: { tabId, frameIds },
          func: fillAndCopyInPage,
          args: [created.email, messages, meta.origin],
        });
        if (!results?.some((entry) => entry.result === true)) {
          flagActionBadge(tabId, messages.fallback);
        }
      } catch {
        await safeShowToast(
          tabId,
          t(
            "swToastCreatedNoInsert",
            [],
            "Tarnadresse erstellt, konnte hier aber nicht eingefügt werden. Du findest sie im Tarnpost-Popup."
          ),
          false
        );
      }
    }
  } catch (err) {
    let message =
      err?.message ||
      t("swToastCreateFailed", [], "Die Tarnadresse konnte nicht erstellt werden.");
    if (err instanceof JmapError && err.code === "AUTH_ERROR") {
      message = t(
        "swToastAuthHint",
        [message],
        `${message} (Rechtsklick → Erweiterungsoptionen öffnen.)`
      );
    }
    await safeShowToast(tabId, message, true);
  }
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID) {
    return;
  }
  const tabId = tab?.id;
  const frameIds = typeof info.frameId === "number" ? [info.frameId] : [0];
  const sourceUrl = info.frameUrl || info.pageUrl || tab?.url || "";
  await createAndDeliver(tabId, frameIds, sourceUrl);
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "create-for-active-tab") {
    return;
  }
  try {
    const [tab] = await extensionApi().tabs.query({ active: true, currentWindow: true });
    if (!tab) {
      return;
    }
    const origin = extractSiteMetadata(tab.url || "").origin;
    if (origin) {
      const [check] = await extensionApi().scripting.executeScript({
        target: { tabId: tab.id },
        func: (expected) => document.hasFocus() && location.origin === expected &&
          !["IFRAME", "FRAME"].includes(document.activeElement?.tagName),
        args: [origin],
      }).catch(() => []);
      if (!check?.result) {
        flagActionBadge(tab.id, t("swToastCreateFailed", [], "Die Tarnadresse konnte nicht erstellt werden."));
        return;
      }
    }
    await createAndDeliver(tab.id, [0], tab.url || "");
  } catch {
    // Ignore restricted tabs gracefully
  }
});
