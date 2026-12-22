import { readList } from "../lib/address-cache.js";
import { extensionApi } from "../lib/constants.js";
import { insertFromPopup } from "./insert.js";
import {
  buildMaskedEmailsCsv,
  makeExportFilename,
  triggerCsvDownload,
} from "../lib/export-csv.js";
import { applyI18n, t } from "../lib/i18n.js";
import {
  createMaskedEmail,
  createMaskedEmailWithPrefixFallback,
  deleteMaskedEmail,
  JmapError,
  listMaskedEmails,
  setMaskedEmailEnabled,
  updateMaskedEmail,
} from "../lib/jmap.js";
import {
  getProfileDisplayName,
  getProfilesList,
  isProfileConfigured,
  loadConfig,
  sameCredentials,
  watchAccounts,
  setActiveProfileId,
} from "../lib/storage.js";
import {
  computeExpiresAt,
  derivePrefixFromHostname,
  extractSiteMetadata,
  formatDateDe,
  getItemHostname,
  getSiteKey,
  normalizeSiteInput,
  sanitizePrefix,
} from "../lib/url-utils.js";

const els = {
  profileSelect: document.getElementById("profileSelect"),
  refreshBtn: document.getElementById("refreshBtn"),
  exportBtn: document.getElementById("exportBtn"),
  optionsBtn: document.getElementById("optionsBtn"),
  leakBtn: document.getElementById("leakBtn"),
  errorBanner: document.getElementById("errorBanner"),
  errorText: document.getElementById("errorText"),
  errorOptionsBtn: document.getElementById("errorOptionsBtn"),
  errorCloseBtn: document.getElementById("errorCloseBtn"),
  setupCard: document.getElementById("setupCard"),
  setupTitle: document.querySelector("#setupCard .setup-title"),
  setupDesc: document.querySelector("#setupCard .setup-desc"),
  setupOptionsBtn: document.getElementById("setupOptionsBtn"),
  mainContent: document.getElementById("mainContent"),
  createForm: document.getElementById("createForm"),
  createDomain: document.getElementById("createDomain"),
  createDescription: document.getElementById("createDescription"),
  createPrefix: document.getElementById("createPrefix"),
  createExpiry: document.getElementById("createExpiry"),
  prefixPreview: document.getElementById("prefixPreview"),
  siteDuplicateHint: document.getElementById("siteDuplicateHint"),
  createBtn: document.getElementById("createBtn"),
  createdResult: document.getElementById("createdResult"),
  createToggleBtn: document.getElementById("createToggleBtn"),
  siteList: document.getElementById("siteList"),
  searchInput: document.getElementById("searchInput"),
  searchClearBtn: document.getElementById("searchClearBtn"),
  listCount: document.getElementById("listCount"),
  statusSummary: document.getElementById("statusSummary"),
  filterPills: Array.from(document.querySelectorAll(".pill[data-filter]")),
  loadingState: document.getElementById("loadingState"),
  emptyState: document.getElementById("emptyState"),
  listContainer: document.getElementById("listContainer"),
};

// More addresses of one website stay in the list below, so that the form and
// the search remain within reach.
const MAX_SITE_ITEMS = 3;

const state = {
  config: null,
  items: [],
  // Account the items belong to, so a failed reload can keep them safely.
  itemsProfile: null,
  listStale: false,
  // The last load failed: the items (if any) are the last known state.
  listFailed: false,
  listComplete: true,
  filterStatus: "all",
  pendingDeleteId: null,
  editingId: null,
  // Unsaved input of the open editor; survives every rebuild of the list.
  editDraft: null,
  // The banner says that a new address may exist; a failed reload keeps it.
  createUnclear: false,
  // Address created last; shown first together with the confirmation.
  createdId: null,
  // null: the form is open only if the website has no usable address yet.
  formOpen: null,
  busyIds: new Set(),
  isLoading: false,
  isCreating: false,
  prefixTouched: false,
  descriptionTouched: false,
  tabMeta: extractSiteMetadata(""),
  errorOptionsTarget: null,
  setupOptionsTarget: null,
};

function getActiveProfile() {
  if (!state.config) {
    return null;
  }
  return state.config.profiles[state.config.activeProfileId] || null;
}

function sendBackgroundMessage(type, profileId) {
  try {
    const result = extensionApi().runtime.sendMessage({ type, profileId });
    if (result && typeof result.catch === "function") {
      result.catch(() => {});
    }
  } catch {
    // Ignore when background worker is inactive
  }
}

function renderEmail(element, email) {
  element.textContent = "";
  const text = String(email ?? "");
  const at = text.lastIndexOf("@");
  if (at <= 0) {
    element.textContent = text;
    return;
  }
  const local = document.createElement("span");
  local.className = "email-local";
  local.textContent = text.slice(0, at);
  const domain = document.createElement("span");
  domain.className = "email-domain";
  domain.textContent = text.slice(at);
  element.appendChild(local);
  element.appendChild(document.createElement("wbr"));
  element.appendChild(domain);
}

function getAccountDomain() {
  const username = getActiveProfile()?.username || "";
  const at = username.lastIndexOf("@");
  return at >= 0 ? username.slice(at + 1) : "domain";
}

function updatePrefixPreview() {
  const prefix = sanitizePrefix(els.createPrefix.value);
  const shownPrefix = prefix || t("commonRandomPlaceholder", [], "‹zufällig›");
  const code = t("commonCodePlaceholder", [], "‹Code›");
  els.prefixPreview.textContent = t(
    "popupPrefixPreview",
    [shownPrefix, code, getAccountDomain()],
    `Vorschau: ${shownPrefix}.${code}@${getAccountDomain()}`
  );
}

function getSiteFieldHostname() {
  try {
    return normalizeSiteInput(els.createDomain.value).hostname;
  } catch {
    return "";
  }
}

function isExpired(item) {
  if (!item.expiresAt) {
    return false;
  }
  const timestamp = Date.parse(item.expiresAt);
  return !Number.isNaN(timestamp) && timestamp <= Date.now();
}

function isActiveUsable(item) {
  return item.enable && !isExpired(item);
}

// Only for another website than the current one: its addresses are not shown
// above the form. The address created just now is no reason for a warning.
function updateDuplicateHint() {
  const siteKey = getSiteKey(getSiteFieldHostname());
  if (!siteKey || siteKey === getSiteKey(state.tabMeta.hostname) || state.items.length === 0) {
    els.siteDuplicateHint.classList.add("hidden");
    els.siteDuplicateHint.textContent = "";
    return;
  }

  const activeMatches = state.items.filter(
    (item) => item.id !== state.createdId && isActiveUsable(item) &&
      getSiteKey(getItemHostname(item)) === siteKey
  ).length;

  if (activeMatches === 0) {
    els.siteDuplicateHint.classList.add("hidden");
    els.siteDuplicateHint.textContent = "";
    return;
  }

  els.siteDuplicateHint.textContent =
    activeMatches === 1
      ? t("popupDuplicateOne", [siteKey], `Für ${siteKey} gibt es bereits 1 aktive Tarnadresse.`)
      : t(
          "popupDuplicateMany",
          [siteKey, activeMatches],
          `Für ${siteKey} gibt es bereits ${activeMatches} aktive Tarnadressen.`
        );
  els.siteDuplicateHint.classList.remove("hidden");
}

function showError(
  message,
  {
    showOptionsCta = false,
    optionsCtaLabel = "",
    optionsTarget = null,
  } = {}
) {
  els.errorText.textContent = message;
  state.errorOptionsTarget = optionsTarget;
  els.errorOptionsBtn.textContent =
    optionsCtaLabel || t("commonOpenSettings", [], "Einstellungen öffnen");
  els.errorOptionsBtn.classList.toggle("hidden", !showOptionsCta);
  els.errorBanner.classList.remove("hidden");
}

function hideError() {
  state.createUnclear = false;
  els.errorBanner.classList.add("hidden");
  els.errorText.textContent = "";
  state.errorOptionsTarget = null;
  els.errorOptionsBtn.textContent = t("commonOpenSettings", [], "Einstellungen öffnen");
  els.errorOptionsBtn.classList.add("hidden");
}

function openOptions({ profileId = "", action = "" } = {}) {
  if (profileId) {
    const params = new URLSearchParams({ account: profileId });
    if (action) {
      params.set("action", action);
    }
    void extensionApi().tabs.create({
      url: chrome.runtime.getURL(`src/options/options.html?${params.toString()}`),
    });
    window.close();
    return;
  }
  chrome.runtime.openOptionsPage();
}

async function copyText(text) {
  if (!text) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand("copy");
      textarea.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

function flashButtonCopied(button, defaultLabel = "") {
  const restoreLabel = defaultLabel || t("commonCopy", [], "Kopieren");
  button.textContent = t("commonCopied", [], "Kopiert!");
  setTimeout(() => {
    if (document.body.contains(button)) {
      button.textContent = restoreLabel;
    }
  }, 1500);
}

function populateProfileSelect() {
  els.profileSelect.textContent = "";
  const profiles = getProfilesList(state.config);
  els.profileSelect.classList.toggle("hidden", profiles.length <= 1);
  for (const profile of profiles) {
    const option = document.createElement("option");
    option.value = profile.id;
    const baseName = getProfileDisplayName(profile);
    option.textContent = isProfileConfigured(profile)
      ? baseName
      : `${baseName}${t("commonSignedOutSuffix", [], " (nicht angemeldet)")}`;
    if (profile.id === state.config.activeProfileId) {
      option.selected = true;
    }
    els.profileSelect.appendChild(option);
  }
}

function updateStatusSummary() {
  let activeCount = 0;
  let disabledCount = 0;
  for (const item of state.items) {
    if (isActiveUsable(item)) {
      activeCount += 1;
    } else {
      disabledCount += 1;
    }
  }
  els.statusSummary.textContent =
    state.items.length === 0
      ? ""
      : t(
          "popupStatusSummary",
          [activeCount, disabledCount],
          `${activeCount} aktiv · ${disabledCount} inaktiv`
        );
}

function updateExportButtonState() {
  const writing = state.isCreating || state.busyIds.size > 0;
  els.profileSelect.disabled = writing;
  els.refreshBtn.disabled = writing || state.isLoading || !isProfileConfigured(getActiveProfile());
  els.createBtn.disabled = state.isCreating || state.isLoading;
  if (!els.exportBtn) {
    return;
  }
  els.exportBtn.disabled =
    writing || state.isLoading || state.listStale || !state.listComplete ||
    !isProfileConfigured(getActiveProfile()) ||
    state.items.length === 0;
}

function getFilteredItems() {
  const query = els.searchInput.value.trim().toLowerCase();
  const terms = query ? query.split(/\s+/).filter(Boolean) : [];
  return state.items.filter((item) => {
    if (state.filterStatus === "active" && !isActiveUsable(item)) {
      return false;
    }
    if (state.filterStatus === "disabled" && isActiveUsable(item)) {
      return false;
    }
    if (terms.length === 0) {
      return true;
    }
    const haystack = [item.email, item.forDomain, item.url, item.description]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

/** Website as shown in the list: without https://, www. and a closing slash. */
function shortSite(text) {
  return String(text ?? "").replace(/^https:\/\//i, "").replace(/^www\./i, "").replace(/\/$/, "");
}

function buildAddressItem(item, { isSiteMatch = false } = {}) {
  const expired = isExpired(item);
  const isBusy = state.busyIds.has(item.id);
  const isEditing = state.editingId === item.id;

  const li = document.createElement("li");
  li.className = "address-item";
  if (isSiteMatch) {
    li.classList.add("is-site-match");
  }
  if (!item.enable || expired) {
    li.classList.add("is-disabled");
  }

  // Header row: email + status badge
  const top = document.createElement("div");
  top.className = "item-top";

  const emailEl = document.createElement("span");
  emailEl.className = "item-email";
  renderEmail(emailEl, item.email);

  const badge = document.createElement("span");
  badge.className = "badge";
  if (!item.enable) {
    badge.classList.add("badge-disabled");
    badge.textContent = t("popupBadgeDisabled", [], "Deaktiviert");
  } else if (expired) {
    badge.classList.add("badge-expired");
    badge.textContent = t("popupBadgeExpired", [], "Abgelaufen");
  } else {
    badge.classList.add("badge-active");
    badge.textContent = t("popupBadgeActive", [], "Aktiv");
  }

  top.appendChild(emailEl);
  top.appendChild(badge);
  li.appendChild(top);

  // Metadata row: description, site, created date, expiry date
  const meta = document.createElement("div");
  meta.className = "item-meta";

  const siteText = item.forDomain || item.url;
  const siteLabel = shortSite(siteText);

  if (item.description && shortSite(item.description) !== siteLabel) {
    const descEl = document.createElement("span");
    descEl.textContent = item.description;
    meta.appendChild(descEl);
  }

  if (siteLabel) {
    const siteEl = document.createElement("span");
    siteEl.textContent = siteLabel;
    siteEl.title = siteText;
    meta.appendChild(siteEl);
  }

  const dateText = formatDateDe(item.createdAt);
  if (dateText) {
    const dateEl = document.createElement("span");
    dateEl.textContent = dateText;
    meta.appendChild(dateEl);
  }

  const expiryText = formatDateDe(item.expiresAt);
  if (expiryText) {
    const expEl = document.createElement("span");
    expEl.textContent = expired
      ? t("popupExpiredOn", [expiryText], `Abgelaufen: ${expiryText}`)
      : t("popupExpiresOn", [expiryText], `Läuft ab: ${expiryText}`);
    meta.appendChild(expEl);
  }

  if (meta.childNodes.length > 0) {
    li.appendChild(meta);
  }

  // Action buttons
  const actions = document.createElement("div");
  actions.className = "item-actions";

  const copyLabel = t("commonCopy", [], "Kopieren");
  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "btn btn-sm btn-secondary";
  copyBtn.textContent = copyLabel;
  copyBtn.addEventListener("click", async () => {
    const ok = await copyText(item.email);
    if (ok) {
      flashButtonCopied(copyBtn, copyLabel);
    } else {
      showError(
        t(
          "popupCopyFailed",
          [],
          "Adresse konnte nicht in die Zwischenablage kopiert werden."
        )
      );
    }
  });

  const editBtn = document.createElement("button");
  editBtn.type = "button";
  editBtn.className = "btn btn-sm btn-secondary";
  editBtn.textContent = isEditing
    ? t("commonClose", [], "Schließen")
    : t("commonEdit", [], "Bearbeiten");
  editBtn.disabled = isBusy;
  editBtn.addEventListener("click", () => {
    state.pendingDeleteId = null;
    state.editDraft = null;
    state.editingId = isEditing ? null : item.id;
    renderList();
  });

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "btn btn-sm btn-secondary";
  toggleBtn.textContent = item.enable
    ? t("popupDisableBtn", [], "Deaktivieren")
    : t("popupEnableBtn", [], "Aktivieren");
  toggleBtn.disabled = isBusy;
  toggleBtn.addEventListener("click", () => handleToggle(item));

  const deleteBtn = document.createElement("button");
  deleteBtn.type = "button";
  deleteBtn.className = "btn btn-sm btn-danger-ghost";
  deleteBtn.textContent = t("commonDelete", [], "Löschen");
  deleteBtn.disabled = isBusy;
  deleteBtn.addEventListener("click", () => {
    state.editingId = null;
    state.pendingDeleteId = item.id;
    renderList();
  });

  const insertBtn = document.createElement("button");
  insertBtn.type = "button";
  insertBtn.className = "btn btn-sm btn-secondary";
  insertBtn.textContent = t("popupInsert", [], "Einfügen");
  insertBtn.disabled = isBusy;
  insertBtn.addEventListener("click", () => insertAddress(item.id));

  actions.appendChild(copyBtn);
  if (canInsert(item)) {
    actions.appendChild(insertBtn);
  }
  actions.appendChild(editBtn);
  actions.appendChild(toggleBtn);
  actions.appendChild(deleteBtn);
  li.appendChild(actions);

  // Inline edit panel
  if (isEditing) {
    const draft = state.editDraft || {
      description: item.description || "",
      domain: item.forDomain || item.url || "",
    };
    const editForm = document.createElement("form");
    editForm.className = "edit-panel";
    editForm.noValidate = true;

    const descField = document.createElement("div");
    descField.className = "field";
    const descLabel = document.createElement("label");
    descLabel.textContent = t("popupDescriptionLabel", [], "Beschreibung");
    const descInput = document.createElement("input");
    descInput.type = "text";
    descInput.value = draft.description;
    descInput.disabled = isBusy;
    descInput.placeholder = t("popupDescriptionPlaceholder", [], "z. B. Newsletter");
    descField.appendChild(descLabel);
    descField.appendChild(descInput);

    const domainField = document.createElement("div");
    domainField.className = "field";
    const domainLabel = document.createElement("label");
    domainLabel.textContent = t("popupWebsiteLabel", [], "Website");
    const domainInput = document.createElement("input");
    domainInput.type = "text";
    domainInput.value = draft.domain;
    domainInput.disabled = isBusy;
    domainInput.placeholder = "https://example.com";
    domainInput.spellcheck = false;
    domainField.appendChild(domainLabel);
    domainField.appendChild(domainInput);

    const editButtons = document.createElement("div");
    editButtons.className = "edit-buttons";

    const cancelEditBtn = document.createElement("button");
    cancelEditBtn.type = "button";
    cancelEditBtn.className = "btn btn-sm btn-secondary";
    cancelEditBtn.textContent = t("commonCancel", [], "Abbrechen");
    cancelEditBtn.disabled = isBusy;
    cancelEditBtn.addEventListener("click", () => {
      state.editingId = null;
      renderList();
    });

    const saveEditBtn = document.createElement("button");
    saveEditBtn.type = "submit";
    saveEditBtn.className = "btn btn-sm btn-primary";
    saveEditBtn.textContent = t("commonSave", [], "Speichern");
    saveEditBtn.disabled = isBusy;

    editButtons.appendChild(cancelEditBtn);
    editButtons.appendChild(saveEditBtn);
    editForm.appendChild(descField);
    editForm.appendChild(domainField);
    editForm.appendChild(editButtons);

    editForm.addEventListener("input", () => {
      state.editDraft = { description: descInput.value, domain: domainInput.value };
    });

    editForm.addEventListener("submit", (event) => {
      event.preventDefault();
      void handleEditSave(item, descInput.value, domainInput.value);
    });

    li.appendChild(editForm);
  }

  // Inline delete confirmation
  if (state.pendingDeleteId === item.id) {
    const confirmBar = document.createElement("div");
    confirmBar.className = "confirm-bar";

    const confirmLabel = document.createElement("span");
    confirmLabel.textContent = t("popupConfirmDelete", [], "Endgültig löschen?");

    const confirmButtons = document.createElement("div");
    confirmButtons.className = "confirm-buttons";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn btn-sm btn-secondary";
    cancelBtn.textContent = t("commonCancel", [], "Abbrechen");
    cancelBtn.disabled = isBusy;
    cancelBtn.addEventListener("click", () => {
      state.pendingDeleteId = null;
      renderList();
    });

    const yesBtn = document.createElement("button");
    yesBtn.type = "button";
    yesBtn.className = "btn btn-sm btn-danger";
    yesBtn.textContent = t("popupConfirmDeleteYes", [], "Ja, löschen");
    yesBtn.disabled = isBusy;
    yesBtn.addEventListener("click", () => handleDelete(item));

    confirmButtons.appendChild(cancelBtn);
    confirmButtons.appendChild(yesBtn);
    confirmBar.appendChild(confirmLabel);
    confirmBar.appendChild(confirmButtons);
    li.appendChild(confirmBar);
  }

  return li;
}

function renderListSection(title, items, { isSiteSection = false } = {}) {
  const wrapper = document.createElement("div");
  if (title) {
    const heading = document.createElement("div");
    heading.className = isSiteSection
      ? "group-heading group-heading-site"
      : "group-heading";
    heading.textContent = title;
    wrapper.appendChild(heading);
  }
  const ul = document.createElement("ul");
  ul.className = "address-list";
  for (const item of items) {
    ul.appendChild(buildAddressItem(item, { isSiteMatch: isSiteSection }));
  }
  wrapper.appendChild(ul);
  return wrapper;
}

/**
 * Shows what is needed most at the very top: the address created just now and
 * the addresses of the current website. They stay there while searching.
 * Returns the ids shown, so the list below does not repeat them.
 */
function renderSiteSection() {
  els.siteList.textContent = "";
  const created = state.items.find((item) => item.id === state.createdId);
  els.createdResult.classList.toggle("hidden", !created);
  if (created) {
    els.siteList.appendChild(renderListSection("", [created], { isSiteSection: true }));
  }

  const siteKey = getSiteKey(state.tabMeta.hostname);
  const matches = siteKey
    ? state.items.filter((item) => item !== created && getSiteKey(getItemHostname(item)) === siteKey)
    : [];
  // Usable addresses first if there are too many; otherwise keep the order.
  const chosen = matches.length > MAX_SITE_ITEMS
    ? [...matches.filter(isActiveUsable), ...matches.filter((item) => !isActiveUsable(item))].slice(0, MAX_SITE_ITEMS)
    : matches;
  if (chosen.length > 0) {
    els.siteList.appendChild(
      renderListSection(t("popupGroupForSite", [siteKey], `Für ${siteKey}`), chosen, { isSiteSection: true })
    );
  }

  const collapsible = Boolean(created) || matches.some(isActiveUsable);
  const open = !collapsible || state.formOpen === true;
  els.createToggleBtn.classList.toggle("hidden", !collapsible);
  els.createToggleBtn.setAttribute("aria-expanded", String(open));
  els.createForm.classList.toggle("hidden", !open);
  return new Set([created, ...chosen].filter(Boolean).map((item) => item.id));
}

function renderList() {
  const filtered = getFilteredItems();
  const hasQuery = els.searchInput.value.trim().length > 0;
  const hasFilter = state.filterStatus !== "all";

  els.searchClearBtn.classList.toggle("hidden", !hasQuery);
  const nothingKnown = state.listFailed && state.items.length === 0;
  const staleLabel = state.listFailed
    ? t("popupNotCurrent", [], "nicht aktuell")
    : t("popupUpdating", [], "wird aktualisiert");
  els.listCount.textContent = nothingKnown
    ? "–"
    : (hasQuery || hasFilter
        ? `${filtered.length}/${state.items.length}`
        : String(state.items.length)) +
      (state.listStale ? ` · ${staleLabel}` : "");

  updateStatusSummary();
  updateDuplicateHint();
  updateExportButtonState();

  els.listContainer.textContent = "";
  const shownAbove = renderSiteSection();

  if (state.isLoading) {
    els.loadingState.classList.remove("hidden");
    els.emptyState.classList.add("hidden");
    return;
  }

  els.loadingState.classList.add("hidden");

  if (filtered.length === 0) {
    // After a failed load nobody knows whether the account is empty.
    els.emptyState.textContent = nothingKnown
      ? t("popupListFailed", [], "Die Adressliste konnte nicht geladen werden. Bitte später erneut aktualisieren.")
      : hasQuery || hasFilter
        ? t("popupEmptyFiltered", [], "Keine passenden Tarnadressen gefunden.")
        : t("popupEmptyAll", [], "Noch keine Tarnadressen für dieses Konto vorhanden.");
    els.emptyState.classList.remove("hidden");
    return;
  }

  const others = filtered.filter((item) => !shownAbove.has(item.id));
  const onlyAbove = others.length === 0;
  // Matches exist, but all of them are already visible at the top.
  els.emptyState.textContent = t("popupEmptyOthers", [], "Keine weiteren passenden Tarnadressen.");
  els.emptyState.classList.toggle("hidden", !onlyAbove || !(hasQuery || hasFilter));
  if (!onlyAbove) {
    const title = shownAbove.size > 0 ? t("popupGroupOthers", [], "Alle weiteren Adressen") : "";
    els.listContainer.appendChild(renderListSection(title, others));
  }
}

function handleApiError(err) {
  const activeProfileId = getActiveProfile()?.id || "";
  if (err instanceof JmapError && err.code === "AUTH_ERROR") {
    showError(err.message, {
      showOptionsCta: true,
      optionsCtaLabel: t("commonSignInAgain", [], "Neu anmelden"),
      optionsTarget: { profileId: activeProfileId, action: "relogin" },
    });
    return;
  }
  const showOptionsCta =
    err instanceof JmapError &&
    (err.code === "CONFIG_ERROR" ||
      err.code === "HOST_PERMISSION_ERROR" ||
      err.code === "API_HOST_APPROVAL");
  showError(
    err?.message || t("popupUnexpectedError", [], "Ein unerwarteter Fehler ist aufgetreten."),
    {
      showOptionsCta,
      optionsTarget: showOptionsCta ? { profileId: activeProfileId } : null,
    }
  );
}

// Each load gets a number; a slower answer for a previously selected account
// must never replace the list of the account that is selected now.
let loadToken = 0;

// Last known list per account while the popup is open; used after failed loads.
const lastKnownLists = new Map();

// A completed write makes every still-running load answer outdated: bump the
// token so it is discarded instead of overwriting the newer local change.
// If a load was running or the list is only cached, one batched silent reload
// restores a consistent, live-confirmed list (and lifts the updating marker
// and the export block again). With an already complete live list the write
// was applied locally, so no reload is needed at all.
let staleReloadTimer = null;
let activeLoads = 0;
function scheduleListReload() {
  clearTimeout(staleReloadTimer);
  staleReloadTimer = setTimeout(() => {
    if (state.isCreating || state.busyIds.size > 0 || state.editingId || state.pendingDeleteId) {
      scheduleListReload();
      return;
    }
    void loadAddresses({ silent: true });
  }, 300);
}
function invalidatePendingLoad() {
  loadToken += 1;
  if (state.listStale || activeLoads > 0) {
    scheduleListReload();
  }
}

async function loadAddresses({ silent = false } = {}) {
  // Any explicit or scheduled load supersedes a pending batched reload.
  clearTimeout(staleReloadTimer);
  const token = ++loadToken;
  activeLoads += 1;
  try {
    return await loadAddressesInner(token, silent);
  } finally {
    activeLoads -= 1;
  }
}

async function loadAddressesInner(token, silent) {
  const profile = getActiveProfile();
  if (!isProfileConfigured(profile)) {
    state.items = [];
    state.itemsProfile = null;
    state.listStale = false;
    state.listFailed = false;
    state.isLoading = false;
    const isSignedOut = Boolean(profile?.baseUrl);
    if (els.setupTitle) {
      els.setupTitle.textContent = isSignedOut
        ? t("popupSignedOutTitle", [], "Konto nicht angemeldet")
        : t("popupSetupTitle", [], "Konto noch nicht eingerichtet");
    }
    if (els.setupDesc) {
      els.setupDesc.textContent = isSignedOut
        ? t(
            "popupSignedOutDesc",
            [],
            "Melde dich für dieses Konto in den Einstellungen erneut an, um Tarnadressen zu erstellen und zu verwalten."
          )
        : t(
            "popupSetupDesc",
            [],
            "Trage in den Einstellungen die Adresse deines Stalwart-Servers ein und melde dich dort an, um Tarnadressen zu erstellen und zu verwalten."
          );
    }
    els.setupOptionsBtn.textContent = isSignedOut
      ? t("commonSignInAgain", [], "Neu anmelden")
      : t("commonOpenSettings", [], "Einstellungen öffnen");
    state.setupOptionsTarget = isSignedOut
      ? { profileId: profile.id, action: "relogin" }
      : null;
    els.setupCard.classList.remove("hidden");
    els.mainContent.classList.add("hidden");
    els.refreshBtn.disabled = true;
    updateExportButtonState();
    return;
  }
  state.setupOptionsTarget = null;

  els.setupCard.classList.add("hidden");
  els.mainContent.classList.remove("hidden");
  if (!silent) {
    // Remember the last known list; it comes back if this load fails.
    if (state.itemsProfile && !(state.listFailed && state.items.length === 0)) {
      lastKnownLists.set(state.itemsProfile.id, { profile: state.itemsProfile, items: state.items });
    }
    els.refreshBtn.disabled = true;
    state.items = [];
    state.itemsProfile = null;
    state.listStale = false;
    state.listFailed = false;
    state.isLoading = true;
    state.pendingDeleteId = null;
    state.editingId = null;
    hideError();
    renderList();

    // Stale-while-revalidate: show the last known list immediately (marked as
    // updating), then replace it with the live result.
    const known = await readList(profile);
    if (token === loadToken && known) {
      state.items = known.items;
      state.itemsProfile = profile;
      state.listStale = true;
      state.isLoading = false;
      renderList();
    }
  }

  let items = [];
  let error = null;
  let complete = true;
  let outdated = false;
  try {
    const result = await listMaskedEmails(profile, { allowIncomplete: true });
    items = result.items;
    complete = result.complete !== false;
    outdated = result.cache === "outdated";
    // Login works again: suggestions in web pages may ask the server again.
    sendBackgroundMessage("tarnpost:authOk", profile.id);
  } catch (err) {
    error = err;
  }

  if (token !== loadToken) {
    return;
  }
  if (state.editingId || state.pendingDeleteId) {
    // An editor or delete confirmation opened while loading (also on the
    // first load after the cached preview): apply nothing now, retry
    // silently once it is closed so inputs are never discarded.
    scheduleListReload();
    return;
  }
  if (error) {
    // Keep the last known list and mark it as outdated, which also blocks the
    // export; never claim that the account is empty. No automatic retry loop.
    // The visible items win: they may contain changes made while loading.
    if (!state.itemsProfile) {
      const known = lastKnownLists.get(profile.id);
      state.items = sameCredentials(known?.profile, profile) ? known.items : [];
      state.itemsProfile = profile;
    }
    state.listStale = true;
    state.listFailed = true;
    state.isLoading = false;
    if (!state.createUnclear) handleApiError(error);
    renderList();
    return;
  }
  const scrollY = silent ? window.scrollY : 0;
  state.items = items;
  state.itemsProfile = profile;
  state.listStale = false;
  state.listFailed = false;
  state.listComplete = complete;
  state.isLoading = false;
  els.refreshBtn.disabled = false;
  if (!complete) {
    showError(t("popupIncompleteList", [], "Die Liste konnte nicht vollständig geladen werden und ist möglicherweise unvollständig. Der Export bleibt gesperrt. Bitte neu laden."));
  }
  renderList();
  if (silent) {
    // Restore the position explicitly instead of relying on the browser.
    window.scrollTo(0, scrollY);
  }
  if (outdated) {
    // Another page changed an address while this list was loading.
    scheduleListReload();
  }
}

async function handleCreate() {
  const profile = getActiveProfile();
  if (!isProfileConfigured(profile) || state.isCreating || state.isLoading) {
    return;
  }

  let forDomain;
  try {
    forDomain = normalizeSiteInput(els.createDomain.value).origin;
  } catch (err) {
    showError(err.message);
    els.createDomain.focus();
    return;
  }
  els.createDomain.value = forDomain;

  const description = els.createDescription.value.trim();
  const url =
    forDomain && forDomain === state.tabMeta.origin
      ? state.tabMeta.url
      : forDomain;
  const emailPrefix = sanitizePrefix(els.createPrefix.value);
  els.createPrefix.value = emailPrefix;
  updatePrefixPreview();

  const expiresAt = computeExpiresAt(els.createExpiry.value);

  state.isCreating = true;
  updateExportButtonState();
  els.createBtn.disabled = true;
  els.createBtn.textContent = t("popupCreatingBtn", [], "Erstelle…");
  hideError();
  if (state.createdId) {
    // The old confirmation must not look like the answer to this click.
    state.createdId = null;
    renderList();
  }

  try {
    const request = {
      description,
      forDomain,
      url,
      emailPrefix,
      expiresAt,
    };
    // An automatically derived prefix may silently fall back to the server's
    // random prefix. A prefix typed by the user is never changed silently:
    // a rejection is shown so the user can edit or clear it deliberately.
    const created = state.prefixTouched
      ? await createMaskedEmail(profile, request)
      : await createMaskedEmailWithPrefixFallback(profile, request);

    invalidatePendingLoad();
    // A live answer during the write may already list the new address:
    // never show it twice.
    if (!state.items.some((entry) => entry.id === created.id)) {
      state.items.unshift(created);
    }
    sendBackgroundMessage("tarnpost:refreshBadge");
    state.createdId = created.id;
    state.formOpen = null;
    renderList();
    window.scrollTo(0, 0);
    // The form just closed: continue at the new address.
    els.siteList.querySelector("button")?.focus({ preventScroll: true });
  } catch (err) {
    handleApiError(err);
    if (err?.outcomeUnknown) {
      // Show what the server really has before the user tries again.
      state.createUnclear = true;
      scheduleListReload();
    }
  } finally {
    state.isCreating = false;
    updateExportButtonState();
    els.createBtn.disabled = false;
    els.createBtn.textContent = t("popupCreateBtn", [], "Neue Adresse erstellen");
  }
}

async function handleEditSave(item, rawDescription, rawDomain) {
  const profile = getActiveProfile();
  if (!isProfileConfigured(profile) || state.busyIds.has(item.id)) {
    return;
  }

  let forDomain;
  try {
    forDomain = normalizeSiteInput(rawDomain).origin;
  } catch (err) {
    showError(err.message);
    return;
  }

  const description = String(rawDescription ?? "").trim();
  const fields = { description, forDomain };

  // The stored page URL must follow the website, otherwise an address whose
  // website was changed or cleared would still match the old site.
  let previousOrigin = "";
  try {
    previousOrigin = normalizeSiteInput(item.forDomain || item.url).origin;
  } catch {
    previousOrigin = "";
  }
  if (forDomain !== previousOrigin || (!forDomain && item.url)) {
    fields.url = forDomain;
  }

  // Nothing changed: close the editor without a server request.
  if (description === (item.description || "") && fields.url === undefined && forDomain === previousOrigin) {
    state.editingId = null;
    renderList();
    return;
  }

  state.busyIds.add(item.id);
  hideError();
  renderList();

  try {
    const updated = await updateMaskedEmail(profile, item.id, fields);
    // Apply to the entry the list holds now: a live answer during the write
    // may have replaced the captured object with a fresh one.
    const current = state.items.find((entry) => entry.id === item.id) || item;
    current.description = updated.description;
    current.forDomain = updated.forDomain;
    if (updated.url !== undefined) {
      current.url = updated.url;
    }
    state.editingId = null;
    invalidatePendingLoad();
    sendBackgroundMessage("tarnpost:refreshBadge");
  } catch (err) {
    handleApiError(err);
  } finally {
    state.busyIds.delete(item.id);
    renderList();
  }
}

async function handleToggle(item) {
  const profile = getActiveProfile();
  if (!isProfileConfigured(profile) || state.busyIds.has(item.id)) {
    return;
  }

  const nextEnable = !item.enable;
  state.busyIds.add(item.id);
  hideError();
  renderList();

  try {
    await setMaskedEmailEnabled(profile, item.id, nextEnable);
    // Apply to the entry the list holds now (see handleEditSave).
    const current = state.items.find((entry) => entry.id === item.id) || item;
    current.enable = nextEnable;
    invalidatePendingLoad();
    sendBackgroundMessage("tarnpost:refreshBadge");
  } catch (err) {
    handleApiError(err);
  } finally {
    state.busyIds.delete(item.id);
    renderList();
  }
}

async function handleDelete(item) {
  const profile = getActiveProfile();
  if (!isProfileConfigured(profile) || state.busyIds.has(item.id)) {
    return;
  }

  state.busyIds.add(item.id);
  hideError();
  renderList();

  try {
    await deleteMaskedEmail(profile, item.id);
    invalidatePendingLoad();
    state.items = state.items.filter((entry) => entry.id !== item.id);
    state.pendingDeleteId = null;
    sendBackgroundMessage("tarnpost:refreshBadge");
  } catch (err) {
    handleApiError(err);
    if (err?.outcomeUnknown) {
      // The address may be gone already; show what the server really has.
      state.pendingDeleteId = null;
      scheduleListReload();
    }
  } finally {
    state.busyIds.delete(item.id);
    renderList();
  }
}

// Only usable addresses of the current website can be inserted; everywhere
// else the button is not offered at all.
function canInsert(item) {
  const { hostname } = state.tabMeta;
  return Boolean(hostname) && isActiveUsable(item) &&
    getSiteKey(getItemHostname(item)) === getSiteKey(hostname);
}

async function insertAddress(id) {
  const item = state.items.find((entry) => entry.id === id);
  const { origin } = state.tabMeta;
  if (!item || !canInsert(item)) return;
  try {
    const [tab] = await extensionApi().tabs.query({ active: true, currentWindow: true });
    if (tab?.id !== state.tabId || extractSiteMetadata(tab?.url).origin !== origin) return;
    const [result] = await extensionApi().scripting.executeScript({
      target: { tabId: state.tabId, frameIds: [0] },
      func: insertFromPopup,
      args: [origin, item.email],
    });
    if (result?.result === true) {
      sendBackgroundMessage("tarnpost:refreshBadge");
      window.close();
      return;
    }
  } catch {
    // Restricted page, lost activeTab grant, or navigation.
  }
  showError(t("popupInsertFailed", [], "Bitte zuerst ein leeres E-Mail-Feld auf der Website auswählen."));
}

async function prefillFromActiveTab() {
  try {
    const [tab] = await extensionApi().tabs.query({
      active: true,
      currentWindow: true,
    });
    if (tab?.url) {
      state.tabId = tab.id;
      state.tabMeta = extractSiteMetadata(tab.url);
      els.createDomain.value = state.tabMeta.origin;
      els.createDescription.value = state.tabMeta.description;
      els.createPrefix.value = derivePrefixFromHostname(state.tabMeta.hostname);
    }
  } catch {
    // Active tab URL may be unavailable; leave fields empty safely.
  }
}

async function init() {
  applyI18n();
  // Tab metadata and stored config are independent; load them together.
  const [, config] = await Promise.all([prefillFromActiveTab(), loadConfig()]);
  state.config = config;
  populateProfileSelect();
  updatePrefixPreview();
  await loadAddresses();
}

els.profileSelect.addEventListener("change", async () => {
  const nextId = els.profileSelect.value;
  // Locked only until the choice is stored. While the server of the new account
  // answers, everything stays usable, including the way back.
  document.body.inert = true;
  try {
    state.config = await setActiveProfileId(nextId);
    updatePrefixPreview();
    state.createdId = null;
    state.formOpen = null;
    state.pendingDeleteId = null;
    state.editingId = null;
  } catch (err) {
    populateProfileSelect();
    handleApiError(err);
    return;
  } finally {
    document.body.inert = false;
  }
  await loadAddresses();
});

els.refreshBtn.addEventListener("click", () => {
  void loadAddresses();
});

els.exportBtn.addEventListener("click", () => {
  const profile = getActiveProfile();
  if (!profile || state.items.length === 0 || state.listStale || !state.listComplete) {
    return;
  }
  const csv = buildMaskedEmailsCsv(state.items);
  triggerCsvDownload(csv, makeExportFilename(profile));
});

els.optionsBtn.addEventListener("click", () => openOptions());
els.leakBtn.addEventListener("click", async () => {
  await extensionApi().tabs.create({ url: chrome.runtime.getURL("src/leaks/leaks.html") });
  window.close();
});
els.setupOptionsBtn.addEventListener("click", () =>
  openOptions(state.setupOptionsTarget || {})
);
els.errorOptionsBtn.addEventListener("click", () =>
  openOptions(state.errorOptionsTarget || {})
);
els.errorCloseBtn.addEventListener("click", hideError);

els.createToggleBtn.addEventListener("click", () => {
  state.formOpen = els.createForm.classList.contains("hidden");
  renderSiteSection();
});

// Never close the form under someone who is already using it.
els.createForm.addEventListener("focusin", () => {
  state.formOpen = true;
});

els.createForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void handleCreate();
});

els.createDomain.addEventListener("input", () => {
  const hostname = getSiteFieldHostname();
  if (!state.prefixTouched) {
    els.createPrefix.value = derivePrefixFromHostname(hostname);
    updatePrefixPreview();
  }
  if (!state.descriptionTouched) {
    els.createDescription.value = hostname.replace(/^www\./, "");
  }
  updateDuplicateHint();
});

els.createDescription.addEventListener("input", () => {
  state.descriptionTouched = true;
});

els.createPrefix.addEventListener("input", () => {
  state.prefixTouched = true;
  updatePrefixPreview();
});

els.createPrefix.addEventListener("blur", () => {
  els.createPrefix.value = sanitizePrefix(els.createPrefix.value);
  updatePrefixPreview();
});

for (const pill of els.filterPills) {
  pill.addEventListener("click", () => {
    state.filterStatus = pill.dataset.filter || "all";
    for (const p of els.filterPills) {
      const active = p === pill;
      p.classList.toggle("is-active", active);
      p.setAttribute("aria-pressed", String(active));
    }
    state.pendingDeleteId = null;
    state.editingId = null;
    renderList();
  });
}

let searchRenderTimer;
els.searchInput.addEventListener("input", () => {
  state.pendingDeleteId = null;
  state.editingId = null;
  // Rebuilding a large list per keystroke blocks typing; coalesce bursts.
  clearTimeout(searchRenderTimer);
  searchRenderTimer = setTimeout(renderList, 60);
});

els.searchInput.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && els.searchInput.value) {
    event.preventDefault();
    els.searchInput.value = "";
    state.pendingDeleteId = null;
    state.editingId = null;
    renderList();
  }
});

els.searchClearBtn.addEventListener("click", () => {
  els.searchInput.value = "";
  state.pendingDeleteId = null;
  state.editingId = null;
  renderList();
  els.searchInput.focus();
});

watchAccounts(async () => {
  if (!state.config) return;
  const next = await loadConfig();
  const active = getActiveProfile();
  if ((active && !sameCredentials(next.profiles[active.id], active)) ||
      next.activeProfileId !== state.config.activeProfileId || next.profileOrder.join() !== state.config.profileOrder.join()) location.reload();
});
void init();
