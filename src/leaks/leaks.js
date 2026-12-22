import { extensionApi } from "../lib/constants.js";
import { applyI18n, t } from "../lib/i18n.js";
import {
  createMaskedEmailWithPrefixFallback,
  JmapError,
  listMaskedEmails,
  listRecentMailMetadata,
  setMaskedEmailEnabled,
} from "../lib/jmap.js";
import {
  analyzeLeaks,
  leakVerdict,
  getDomainOfAddress,
} from "../lib/leak-check.js";
import {
  getProfileDisplayName,
  getProfilesList,
  isProfileConfigured,
  loadConfig,
  leakApprovals,
  sameCredentials,
  watchAccounts,
} from "../lib/storage.js";
import {
  derivePrefixFromHostname,
  formatDateDe,
  getItemHostname,
  getSiteKey,
} from "../lib/url-utils.js";

const MAX_EMAILS = 2000;

const els = {
  form: document.getElementById("checkForm"),
  profileSelect: document.getElementById("profileSelect"),
  periodSelect: document.getElementById("periodSelect"),
  startBtn: document.getElementById("startBtn"),
  statusBox: document.getElementById("statusBox"),
  results: document.getElementById("results"),
  summary: document.getElementById("summary"),
  suspiciousTitle: document.getElementById("suspiciousTitle"),
  noSuspicious: document.getElementById("noSuspicious"),
  suspiciousList: document.getElementById("suspiciousList"),
  cleanDetails: document.getElementById("cleanDetails"),
  cleanSummary: document.getElementById("cleanSummary"),
  cleanList: document.getElementById("cleanList"),
  unassignedDetails: document.getElementById("unassignedDetails"),
  unassignedSummary: document.getElementById("unassignedSummary"),
  unassignedList: document.getElementById("unassignedList"),
  silentDetails: document.getElementById("silentDetails"),
  silentSummary: document.getElementById("silentSummary"),
  silentList: document.getElementById("silentList"),
};

const state = {
  config: null,
  profile: null,
  items: [],
  mail: null,
  allow: {},
  // Per-address results of actions (replace/deactivate), kept across re-renders.
  outcomes: new Map(),
  busy: new Set(),
  // Addresses already replaced in this run: no second replacement by accident.
  replaced: new Set(),
};

/* ----------------------------------------------------------------- helpers */

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function emailNode(email) {
  const wrap = el("span", "leak-email");
  const at = email.lastIndexOf("@");
  if (at <= 0) {
    wrap.textContent = email;
    return wrap;
  }
  wrap.appendChild(el("span", "", email.slice(0, at)));
  wrap.appendChild(document.createElement("wbr"));
  wrap.appendChild(el("span", "email-domain", email.slice(at)));
  return wrap;
}

function plural(count, oneKey, manyKey, oneFallback, manyFallback) {
  return count === 1
    ? t(oneKey, [count], oneFallback.replace("$1", String(count)))
    : t(manyKey, [count], manyFallback.replace("$1", String(count)));
}

function showStatus(message, isError = false) {
  els.statusBox.textContent = message;
  els.statusBox.className = `status-box ${isError ? "status-error" : "status-success"}`;
}

function clearStatus() {
  els.statusBox.textContent = "";
  els.statusBox.className = "status-box hidden";
}

function notifyBackground() {
  try {
    const result = extensionApi().runtime.sendMessage({ type: "tarnpost:refreshBadge" });
    result?.catch?.(() => {});
  } catch {
    // background not reachable
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

async function updateAllow(address, site, approved) {
  try {
    state.allow = await leakApprovals(state.profile, { address, site, approved });
    render();
  } catch (error) {
    showStatus(error.message, true);
  }
}

function getOwnSites() {
  const sites = new Set();
  for (const profile of getProfilesList(state.config)) {
    const domain = getDomainOfAddress(profile?.username);
    if (domain) {
      sites.add(getSiteKey(domain));
    }
  }
  return [...sites];
}

/* ------------------------------------------------------------------- check */

async function runCheck() {
  if (state.busy.size || els.startBtn.disabled) return;
  const profile = state.config.profiles[els.profileSelect.value];
  if (!isProfileConfigured(profile)) {
    showStatus(
      t(
        "leaksAccountNotConfigured",
        [],
        "Dieses Konto ist noch nicht eingerichtet. Bitte zuerst in den Einstellungen bei deinem Server anmelden."
      ),
      true
    );
    return;
  }

  const sinceDays = Number(els.periodSelect.value) || 90;
  els.startBtn.disabled = els.profileSelect.disabled = els.periodSelect.disabled = true;
  els.results.classList.add("hidden");
  state.outcomes.clear();
  state.replaced.clear();

  try {
    showStatus(t("leaksLoadingAddresses", [], "Lade Tarnadressen…"));
    const { items } = await listMaskedEmails(profile);
    showStatus(t("leaksLoadingSenders", [], "Lese Absender der neuesten Mails…"));
    const mail = await listRecentMailMetadata(profile, {
      sinceDays,
      maxEmails: MAX_EMAILS,
    });
    state.profile = profile;
    state.items = items;
    state.mail = mail;
    state.allow = await leakApprovals(profile);
    clearStatus();
    render();
  } catch (err) {
    const message =
      err instanceof JmapError || err?.message
        ? err.message
        : t("leaksCheckFailed", [], "Der Leak-Check ist fehlgeschlagen.");
    showStatus(message, true);
    if (["MAIL_SCOPE_MISSING", "AUTH_ERROR", "HOST_PERMISSION_ERROR", "API_HOST_APPROVAL"].includes(err?.code)) {
      const btnLabel =
        err?.code === "AUTH_ERROR"
          ? t("commonSignInAgain", [], "Neu anmelden")
          : t("commonOpenSettings", [], "Einstellungen öffnen");
      const btn = el("button", "btn btn-secondary btn-sm", btnLabel);
      btn.type = "button";
      btn.style.marginLeft = "10px";
      btn.addEventListener("click", () => {
        if (profile?.id) {
          const params = new URLSearchParams({
            account: profile.id,
            action: "relogin",
          });
          void extensionApi().tabs.create({
            url: chrome.runtime.getURL(`src/options/options.html?${params.toString()}`),
          });
        } else {
          chrome.runtime.openOptionsPage();
        }
      });
      els.statusBox.appendChild(btn);
    }
  } finally {
    els.startBtn.disabled = els.profileSelect.disabled = els.periodSelect.disabled = false;
  }
}

/* ------------------------------------------------------------------ render */

function render() {
  els.startBtn.disabled = els.profileSelect.disabled = els.periodSelect.disabled = state.busy.size > 0;
  const analysis = analyzeLeaks(state.items, state.mail.emails, {
    allow: state.allow,
    ownSites: getOwnSites(),
  });

  const withMail =
    analysis.suspicious.length + analysis.clean.length + analysis.unassigned.length;
  const mailsLabel = plural(
    analysis.scannedEmails,
    "leaksMailOne",
    "leaksMailMany",
    "$1 Mail",
    "$1 Mails"
  );
  const addrsHasLabel = plural(
    withMail,
    "leaksAddrHasOne",
    "leaksAddrHasMany",
    "$1 Tarnadresse hat",
    "$1 Tarnadressen haben"
  );
  let summary = t(
    "leaksSummary",
    [mailsLabel, state.mail.sinceDays, analysis.matchedEmails, addrsHasLabel],
    `${mailsLabel} der letzten ${state.mail.sinceDays} Tage geprüft · davon ${analysis.matchedEmails} an Tarnadressen · ${addrsHasLabel} Post bekommen.`
  );
  if (state.mail.truncated) {
    summary += t(
      "leaksSummaryTruncated",
      [state.mail.total, analysis.scannedEmails],
      ` Im Zeitraum liegen ${state.mail.total} Mails; geprüft wurden die neuesten ${analysis.scannedEmails}.`
    );
  }
  els.summary.textContent = summary;

  els.suspiciousTitle.textContent =
    analysis.suspicious.length === 0
      ? t("leaksSuspiciousTitleNone", [], "Auffällige Absender")
      : t(
          "leaksSuspiciousTitleSome",
          [
            plural(
              analysis.suspicious.length,
              "leaksAddrOne",
              "leaksAddrMany",
              "$1 Tarnadresse",
              "$1 Tarnadressen"
            ),
          ],
          `Auffällige Absender bei ${plural(
            analysis.suspicious.length,
            "leaksAddrOne",
            "leaksAddrMany",
            "$1 Tarnadresse",
            "$1 Tarnadressen"
          )}`
        );
  const verdict = leakVerdict(analysis, state.mail.truncated);
  els.noSuspicious.classList.toggle("hidden", verdict === "suspicious");
  els.noSuspicious.classList.toggle("is-neutral", verdict !== "clear");
  els.noSuspicious.textContent =
    verdict === "unknown"
      ? t("leaksNoVerdict", [], "Keine Aussage möglich: Im Zeitraum gab es keine Mail an eine Tarnadresse mit bekannter Website.")
      : verdict === "partial"
        ? t("leaksPartialVerdict", [], "In den geprüften Mails keine auffälligen Absender gefunden. Ältere Mails im Zeitraum wurden nicht geprüft.")
        : t("leaksNoSuspicious", [], "Keine auffälligen Absender gefunden.");
  els.suspiciousList.textContent = "";
  const suspiciousFragment = document.createDocumentFragment();
  for (const result of analysis.suspicious) {
    suspiciousFragment.appendChild(buildResultItem(result, { withActions: true }));
  }
  els.suspiciousList.appendChild(suspiciousFragment);

  fillGroup(
    els.cleanDetails,
    els.cleanSummary,
    els.cleanList,
    analysis.clean,
    t("leaksCleanSummary", [analysis.clean.length], `Unauffällig (${analysis.clean.length})`)
  );
  fillGroup(
    els.unassignedDetails,
    els.unassignedSummary,
    els.unassignedList,
    analysis.unassigned,
    t(
      "leaksUnassignedSummary",
      [analysis.unassigned.length],
      `Ohne Website – nicht beurteilbar (${analysis.unassigned.length})`
    )
  );

  els.silentDetails.classList.toggle("hidden", analysis.silent.length === 0);
  els.silentSummary.textContent = t(
    "leaksSilentSummary",
    [analysis.silent.length],
    `Keine zuordenbare Post im Zeitraum (${analysis.silent.length})`
  );
  els.silentList.textContent = "";
  const silentFragment = document.createDocumentFragment();
  for (const item of analysis.silent) {
    const li = el("li", "", item.email);
    if (!item.enable) {
      li.appendChild(el("span", "badge-off", t("leaksBadgeDisabled", [], "deaktiviert")));
    }
    silentFragment.appendChild(li);
  }
  els.silentList.appendChild(silentFragment);

  els.results.classList.remove("hidden");
}

function fillGroup(details, summaryEl, list, results, title) {
  details.classList.toggle("hidden", results.length === 0);
  summaryEl.textContent = title;
  list.textContent = "";
  const fragment = document.createDocumentFragment();
  for (const result of results) {
    fragment.appendChild(buildResultItem(result, { withActions: false }));
  }
  list.appendChild(fragment);
}

function buildResultItem(result, { withActions }) {
  const { item } = result;
  const li = el("li", "leak-item");

  const head = el("div", "leak-head");
  const left = el("div");
  left.appendChild(emailNode(item.email));
  if (!item.enable) {
    left.appendChild(el("span", "badge-off", t("leaksBadgeDisabled", [], "deaktiviert")));
  }
  head.appendChild(left);
  const metaParts = [];
  if (result.site) {
    metaParts.push(t("leaksForSite", [result.site], `für ${result.site}`));
  }
  metaParts.push(
    plural(result.mailCount, "leaksMailOne", "leaksMailMany", "$1 Mail", "$1 Mails")
  );
  if (result.lastAt) {
    const formatted = formatDateDe(result.lastAt);
    metaParts.push(t("leaksLastAt", [formatted], `zuletzt ${formatted}`));
  }
  head.appendChild(el("span", "leak-meta", metaParts.join(" · ")));
  li.appendChild(head);

  const senders = el("ul", "sender-list");
  for (const sender of result.senders) {
    senders.appendChild(buildSenderRow(result, sender));
  }
  li.appendChild(senders);

  if (withActions) {
    li.appendChild(buildActions(result));
  }

  const outcome = state.outcomes.get(item.id);
  if (outcome) {
    li.appendChild(outcome);
  }
  return li;
}

function buildSenderRow(result, sender) {
  // Without a website there is nothing to compare against: show senders neutrally.
  const flagged = !sender.expected && Boolean(result.site);
  const row = el("li", flagged ? "sender is-suspicious" : "sender");
  const info = el("div", "sender-info");
  const siteLabel = sender.site || t("leaksUnknownSender", [], "Unbekannter Absender");
  const title = el("span");
  title.appendChild(el("span", "sender-site", siteLabel));
  const details = [
    plural(sender.count, "leaksMailOne", "leaksMailMany", "$1 Mail", "$1 Mails"),
  ];
  if (sender.lastAt) {
    const formatted = formatDateDe(sender.lastAt);
    details.push(t("leaksLastAt", [formatted], `zuletzt ${formatted}`));
  }
  if (sender.approved) {
    details.push(t("leaksSenderApproved", [], "von dir freigegeben"));
  } else if (flagged) {
    details.push(t("leaksSenderUnexpected", [], "gehört nicht zu dieser Website"));
  }
  title.appendChild(document.createTextNode(` · ${details.join(" · ")}`));
  info.appendChild(title);
  if (sender.examples.length > 0) {
    info.appendChild(el("span", "sender-example", sender.examples.join(", ")));
  }
  row.appendChild(info);

  const address = String(result.item.email).toLowerCase();
  if (flagged && sender.site) {
    const approve = el("button", "btn btn-secondary btn-sm", t("leaksApproveBtn", [], "Gehört dazu"));
    approve.type = "button";
    approve.setAttribute(
      "aria-label",
      `${t("leaksApproveBtn", [], "Gehört dazu")}: ${siteLabel} (${result.item.email})`
    );
    approve.addEventListener("click", () => void updateAllow(address, sender.site, true));
    row.appendChild(approve);
  } else if (sender.approved) {
    const revoke = el("button", "btn btn-secondary btn-sm", t("leaksRevokeBtn", [], "Freigabe entfernen"));
    revoke.type = "button";
    revoke.setAttribute(
      "aria-label",
      `${t("leaksRevokeBtn", [], "Freigabe entfernen")}: ${siteLabel} (${result.item.email})`
    );
    revoke.addEventListener("click", () => void updateAllow(address, sender.site, false));
    row.appendChild(revoke);
  }
  return row;
}

function buildActions(result) {
  const { item } = result;
  const actions = el("div", "leak-actions");
  const busy = state.busy.has(item.id);
  if (!state.replaced.has(item.id)) {
    const replaceBtn = el("button", "btn btn-primary btn-sm", t("leaksReplaceBtn", [], "Ersetzen"));
    replaceBtn.type = "button";
    replaceBtn.disabled = busy;
    replaceBtn.title = t(
      "leaksReplaceTitle",
      [],
      "Neue Tarnadresse für dieselbe Website erstellen, kopieren und diese hier deaktivieren"
    );
    replaceBtn.setAttribute("aria-label", `${t("leaksReplaceBtn", [], "Ersetzen")}: ${item.email}`);
    replaceBtn.addEventListener("click", () => void handleReplace(result));
    actions.appendChild(replaceBtn);
  }

  if (item.enable) {
    const disableBtn = el("button", "btn btn-secondary btn-sm", t("leaksDisableOnlyBtn", [], "Nur deaktivieren"));
    disableBtn.type = "button";
    disableBtn.disabled = busy;
    disableBtn.setAttribute("aria-label", `${t("popupDisableBtn", [], "Deaktivieren")}: ${item.email}`);
    disableBtn.addEventListener("click", () => void handleDisable(result));
    actions.appendChild(disableBtn);
  }
  return actions;
}

function outcomeBox(isError) {
  return el("div", `leak-result ${isError ? "error" : "ok"}`);
}

async function handleDisable(result) {
  const { item } = result;
  if (state.busy.has(item.id)) return;
  state.busy.add(item.id);
  render();
  const box = outcomeBox(false);
  try {
    await setMaskedEmailEnabled(state.profile, item.id, false);
    item.enable = false;
    notifyBackground();
    box.textContent = t(
      "leaksDisabledOutcome",
      [],
      "Deaktiviert: An diese Adresse wird keine Mail mehr zugestellt. Im Popup lässt sie sich wieder aktivieren."
    );
  } catch (err) {
    box.className = "leak-result error";
    box.textContent = err?.message || t("leaksDisableFailed", [], "Deaktivieren fehlgeschlagen.");
  } finally {
    state.busy.delete(item.id);
    state.outcomes.set(item.id, box);
    render();
  }
}

/**
 * "Burned" address: create a fresh one for the same website first (so nothing is
 * lost if that fails), then disable the old one and copy the new one.
 */
async function handleReplace(result) {
  const { item } = result;
  if (state.busy.has(item.id)) return;
  state.busy.add(item.id);
  render();
  const box = outcomeBox(false);
  try {
    const request = {
      description: item.description,
      forDomain: item.forDomain,
      url: item.url,
      emailPrefix: derivePrefixFromHostname(getItemHostname(item)),
    };
    const created = await createMaskedEmailWithPrefixFallback(state.profile, request);
    state.items.unshift(created);
    state.replaced.add(item.id);

    let disabledOld = true;
    try {
      if (item.enable) {
        await setMaskedEmailEnabled(state.profile, item.id, false);
        item.enable = false;
      }
    } catch {
      disabledOld = false;
    }
    notifyBackground();
    const copied = await copyText(created.email);

    box.appendChild(document.createTextNode(t("leaksReplacePrefix", [], "Neue Adresse ")));
    box.appendChild(el("code", "", created.email));
    box.appendChild(
      document.createTextNode(
        `${copied ? t("leaksReplaceCopied", [], " (kopiert)") : ""}. ${
          disabledOld
            ? t("leaksReplaceOldDisabled", [], "Die alte Adresse ist deaktiviert.")
            : t(
                "leaksReplaceOldFailed",
                [],
                "Die alte Adresse ist noch aktiv. Bitte „Nur deaktivieren“ wählen."
              )
        }${t("leaksReplaceChangeHint", [], " Jetzt bei der Website die E-Mail-Adresse ändern")}`
      )
    );
    const raw = item.url || item.forDomain;
    const target = /^[\w.-]+\.[a-z]+$/i.test(raw) ? "https://" + raw : raw;
    if (/^https?:\/\//i.test(target)) {
      box.appendChild(document.createTextNode(": "));
      const link = el("a", "", result.site || target);
      link.href = target;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      box.appendChild(link);
    }
    box.appendChild(document.createTextNode("."));
    if (!copied) {
      const copyBtn = el("button", "btn btn-secondary btn-sm", t("commonCopy", [], "Kopieren"));
      copyBtn.type = "button";
      copyBtn.style.marginLeft = "8px";
      copyBtn.addEventListener("click", async () => {
        copyBtn.textContent = (await copyText(created.email))
          ? t("commonCopied", [], "Kopiert!")
          : t("commonError", [], "Fehler");
      });
      box.appendChild(copyBtn);
    }
  } catch (err) {
    box.className = "leak-result error";
    box.textContent = err?.message || t("leaksReplaceFailed", [], "Ersetzen fehlgeschlagen.");
  } finally {
    state.busy.delete(item.id);
    state.outcomes.set(item.id, box);
    render();
  }
}

/* -------------------------------------------------------------------- init */

async function init() {
  applyI18n();
  const selected = els.profileSelect.value;
  state.config = await loadConfig();
  els.profileSelect.textContent = "";
  const profiles = getProfilesList(state.config);
  if (profiles.length === 0) {
    const option = el("option", "", t("leaksNoAccountOption", [], "Kein Konto eingerichtet"));
    option.value = "";
    option.disabled = true;
    option.selected = true;
    els.profileSelect.appendChild(option);
    return;
  }
  for (const profile of profiles) {
    const baseName = getProfileDisplayName(profile);
    const label = isProfileConfigured(profile)
      ? baseName
      : `${baseName}${t("commonSignedOutSuffix", [], " (nicht angemeldet)")}`;
    const option = el("option", "", label);
    option.value = profile.id;
    option.selected = profile.id === (state.config.profiles[selected] ? selected : state.config.activeProfileId);
    els.profileSelect.appendChild(option);
  }
}

for (const select of [els.profileSelect, els.periodSelect]) {
  select.addEventListener("change", () => {
    els.results.classList.add("hidden");
    clearStatus();
  });
}

els.form.addEventListener("submit", (event) => {
  event.preventDefault();
  void runCheck();
});

watchAccounts(async () => {
  const next = await loadConfig();
  const previous = state.config?.profiles[els.profileSelect.value];
  if ((previous && !sameCredentials(next.profiles[previous.id], previous)) ||
      (state.profile && !sameCredentials(next.profiles[state.profile.id], state.profile))) {
    if (els.startBtn.disabled) {
      location.reload();
      return;
    }
    els.results.classList.add("hidden");
    for (const list of els.results.querySelectorAll("ul, ol")) list.replaceChildren();
    Object.assign(state, { profile: null, mail: null, items: [], allow: {} });
    state.outcomes.clear();
    state.replaced.clear();
    clearStatus();
  }
  await init();
});
void init();
