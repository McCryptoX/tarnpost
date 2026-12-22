import { extensionApi } from "../lib/constants.js";
import {
  FIELD_SUGGEST_ERROR_KEY,
  FIELD_SUGGEST_ORIGINS,
  FIELD_SUGGEST_SCRIPT_ID,
} from "../lib/constants.js";
import { applyI18n, t } from "../lib/i18n.js";
import { accountsChanged, cleanupClosedForms, getProfilesList, loadConfig, loadSettings, saveSettings, watchAccounts } from "../lib/storage.js";
import { hasHostAccess } from "../lib/host-access.js";
import { getOriginPattern } from "../lib/url-utils.js";
import { buildAccountCard } from "./account-card.js";
import { buildAddAccountCard } from "./add-account-form.js";
import { clearStatus, showStatus } from "./ui-helpers.js";

const accountsList = document.getElementById("accountsList");
const addAccountArea = document.getElementById("addAccountArea");

let config = null;
let showAddForm = false;
const accessRefreshers = [];

/**
 * Asks Chrome for access to exactly one server. Must be the first await in a
 * click handler, because Chrome only shows the prompt right after a user action.
 */
async function requestHostAccess(origin) {
  let granted = false;
  try {
    granted = await extensionApi().permissions.request({ origins: [getOriginPattern(origin)] });
  } catch {
    granted = false;
  }
  for (const refresh of accessRefreshers) {
    void refresh();
  }
  return granted;
}

function focusAccountCard(profileId) {
  if (!profileId) {
    return;
  }
  const card = accountsList.querySelector(
    `[data-profile-id="${CSS.escape(profileId)}"]`
  );
  if (!card) {
    return;
  }
  card.classList.add("account-card-focus");
  card.scrollIntoView?.({ behavior: "smooth", block: "center" });
}

function renderAccounts({
  focusProfileId = "",
  focusAction = "",
  notice = "",
  scrollToFocused = false,
  keepForm = false,
} = {}) {
  accessRefreshers.length = 0;
  accountsList.textContent = "";
  if (!keepForm) addAccountArea.textContent = "";

  const profiles = getProfilesList(config);
  for (const profile of profiles) {
    const isFocused = Boolean(focusProfileId) && profile.id === focusProfileId;
    accountsList.appendChild(
      buildAccountCard(profile, {
        isActive: profile.id === config.activeProfileId,
        totalCount: profiles.length,
        getConfig: () => config,
        requestHostAccess,
        registerAccessRefresher: (fn) => accessRefreshers.push(fn),
        onConfigChanged: (nextConfig, options = {}) => {
          config = nextConfig;
          renderAccounts({
            ...options, scrollToFocused: Boolean(options.focusProfileId),
            keepForm: Boolean(addAccountArea.querySelector(".add-account-card")),
          });
        },
        initialFocusAction: isFocused ? focusAction : "",
        initialNotice: isFocused ? notice : "",
      })
    );
  }

  if (keepForm) return;
  if (profiles.length === 0 || showAddForm) {
    addAccountArea.appendChild(
      buildAddAccountCard({
        canCancel: profiles.length > 0,
        getConfig: () => config,
        requestHostAccess,
        onCancel: () => {
          showAddForm = false;
          renderAccounts();
        },
        onAccountAdded: (nextConfig, options = {}) => {
          config = nextConfig;
          showAddForm = false;
          renderAccounts({ ...options, scrollToFocused: Boolean(options.focusProfileId) });
        },
        onJumpToAccount: (profileId) => {
          showAddForm = false;
          renderAccounts({ focusProfileId: profileId, scrollToFocused: true });
        },
      })
    );
  } else {
    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "btn add-account-trigger";
    addBtn.textContent = t("optionsAddAnotherBtn", [], "+ Weiteres Konto hinzufügen");
    addBtn.addEventListener("click", () => {
      showAddForm = true;
      renderAccounts();
    });
    addAccountArea.appendChild(addBtn);
  }

  if (scrollToFocused && focusProfileId) {
    focusAccountCard(focusProfileId);
  }
}

/* ---------------------------------------------------------------------
 * Optional feature: suggestions in e-mail fields.
 * ------------------------------------------------------------------ */
const fieldSuggestToggle = document.getElementById("fieldSuggestToggle");
const fieldSuggestStatus = document.getElementById("fieldSuggestStatus");

async function isFieldSuggestActive() {
  const settings = await loadSettings();
  const hasPermission = await extensionApi().permissions.contains({
    origins: FIELD_SUGGEST_ORIGINS,
  });
  return settings.fieldSuggestions && hasPermission;
}

async function isScriptRegistered() {
  const registered = await extensionApi().scripting.getRegisteredContentScripts({
    ids: [FIELD_SUGGEST_SCRIPT_ID],
  });
  return registered.length > 0;
}

async function getRegistrationError() {
  const result = await extensionApi().storage.local.get(FIELD_SUGGEST_ERROR_KEY);
  return result?.[FIELD_SUGGEST_ERROR_KEY] || "";
}

async function waitForRegistration(expected, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if ((await isScriptRegistered()) === expected) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

async function refreshFieldSuggestToggle() {
  const active = await isFieldSuggestActive();
  fieldSuggestToggle.checked = active;
  if (active && !(await isScriptRegistered())) {
    const error = await getRegistrationError();
    showStatus(
      fieldSuggestStatus,
      t(
        "optionsScriptInactive",
        [],
        "Eingeschaltet, aber das Skript für Websites ist nicht aktiv. Bitte den Schalter einmal aus- und wieder einschalten."
      ),
      true,
      error ? [t("optionsChromeReports", [error], `Der Browser meldet: ${error}`)] : []
    );
  }
}

fieldSuggestToggle.addEventListener("change", async () => {
  clearStatus(fieldSuggestStatus);
  fieldSuggestToggle.disabled = true;
  try {
    if (fieldSuggestToggle.checked) {
      // First await of the click handler
      const granted = await extensionApi().permissions.request({
        origins: FIELD_SUGGEST_ORIGINS,
      });
      if (!granted) {
        fieldSuggestToggle.checked = false;
        showStatus(
          fieldSuggestStatus,
          t(
            "optionsFieldSuggestDenied",
            [],
            "Ohne Zugriff auf Websites bleiben Vorschläge und Zähler aus."
          ),
          true
        );
        return;
      }
      await saveSettings({ fieldSuggestions: true });
      if (await waitForRegistration(true)) {
        showStatus(
          fieldSuggestStatus,
          t(
            "optionsFieldSuggestEnabled",
            [],
            "Vorschläge und Zähler eingeschaltet. Bereits geöffnete Seiten bitte einmal neu laden."
          ),
          false
        );
      } else {
        const error = await getRegistrationError();
        showStatus(
          fieldSuggestStatus,
          t(
            "optionsFieldSuggestScriptError",
            [],
            "Eingeschaltet, aber der Browser hat das Skript für Websites nicht aktiviert."
          ),
          true,
          error ? [t("optionsChromeReports", [error], `Der Browser meldet: ${error}`)] : []
        );
      }
    } else {
      await saveSettings({ fieldSuggestions: false });
      await waitForRegistration(false);
      await extensionApi().permissions.remove({ origins: FIELD_SUGGEST_ORIGINS });
      if (await extensionApi().permissions.contains({ origins: FIELD_SUGGEST_ORIGINS })) {
        await refreshFieldSuggestToggle();
        showStatus(fieldSuggestStatus, t("optionsSettingChangeFailed", [], "Die Einstellung konnte nicht geändert werden."), true);
        return;
      }
      const hosts = new Set([
        ...getProfilesList(await loadConfig()).map((p) => p.baseUrl).filter(Boolean),
        ...(await loadSettings()).approvedApiOrigins,
      ]);
      for (const host of hosts) {
        if (!(await hasHostAccess(host))) {
          showStatus(fieldSuggestStatus, t("optionsRestoreHosts", [],
            "Vorschläge ausgeschaltet. Bitte den fehlenden Serverzugriff auf den Kontokarten erneut erlauben."), true);
          return;
        }
      }
      showStatus(
        fieldSuggestStatus,
        t(
          "optionsFieldSuggestDisabled",
          [],
          "Vorschläge und Zähler ausgeschaltet. Der Zugriff auf Websites wurde zurückgegeben."
        ),
        false
      );
    }
  } catch (err) {
    showStatus(
      fieldSuggestStatus,
      err?.message || t("optionsSettingChangeFailed", [], "Die Einstellung konnte nicht geändert werden."),
      true
    );
    await refreshFieldSuggestToggle();
  } finally {
    fieldSuggestToggle.disabled = false;
  }
});

chrome.permissions.onRemoved.addListener(() => {
  void refreshFieldSuggestToggle();
  for (const refresh of accessRefreshers) {
    void refresh();
  }
});
chrome.permissions.onAdded?.addListener(() => {
  for (const refresh of accessRefreshers) {
    void refresh();
  }
});

// macOS: show the Option key symbols Chrome actually uses there.
const IS_MAC = /mac/i.test(navigator.userAgentData?.platform || navigator.platform || "");
if (IS_MAC) {
  const macLabels = { "alt-down": "⌥↓", "alt-shift-t": "⌥⇧T" };
  for (const element of document.querySelectorAll("code[data-key]")) {
    element.textContent = macLabels[element.dataset.key] || element.textContent;
  }
}

async function init() {
  applyI18n();
  void cleanupClosedForms();
  // Also notify the worker on navigation, when this page can no longer await cleanup.
  const port = extensionApi().runtime.connect?.({ name: "tarnpost-settings" });
  window.addEventListener("pagehide", () => port?.disconnect(), { once: true });
  void refreshFieldSuggestToggle();
  config = await loadConfig();
  const profiles = getProfilesList(config);
  showAddForm = profiles.length === 0;

  const params = new URLSearchParams(location.search);
  const requestedAccount = params.get("account") || "";
  const requestedAction = params.get("action") || "";
  const validTarget =
    requestedAccount && Boolean(config.profiles[requestedAccount]);

  renderAccounts(
    validTarget
      ? {
          focusProfileId: requestedAccount,
          focusAction: requestedAction,
          scrollToFocused: true,
        }
      : {}
  );

  if (requestedAccount || requestedAction) {
    history.replaceState?.(null, "", location.pathname);
  }
}

let accountTimer;
async function syncAccounts() {
  const next = await loadConfig();
  if (!accountsChanged({ oldValue: config, newValue: next })) return;
  // Keep open drawers and running actions intact: rebuilding the cards now
  // would discard unsaved input typed into a drawer.
  if ([...accountsList.children].some((card) => card.isBusy?.()) ||
      accountsList.querySelector(".account-drawer:not(.hidden)")) {
    accountTimer = setTimeout(syncAccounts, 300);
    return;
  }
  config = next;
  renderAccounts({ keepForm: Boolean(addAccountArea.querySelector(".add-account-card")) });
}
watchAccounts(() => {
  clearTimeout(accountTimer);
  accountTimer = setTimeout(syncAccounts, 100);
});
void init();
