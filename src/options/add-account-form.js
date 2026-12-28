import { extensionApi } from "../lib/constants.js";
import { EXAMPLE_BASE_URL } from "../lib/constants.js";
import { t } from "../lib/i18n.js";
import { testPendingPassword } from "../lib/jmap.js";
import { moveAccessToken, revokeOAuth } from "../lib/oauth.js";
import {
  buildCandidateOrigins,
  discoverServerForEmail,
  extractEmailDomain,
} from "../lib/server-discovery.js";
import {
  addProfile,
  trackPendingOrigins,
  finishPendingOrigins,
  findDuplicateProfile,
  generateProfileId,
  recordApiOriginApproval,
  transferApiOriginApprovals,
} from "../lib/storage.js";
import { getOriginPattern, normalizeBaseUrl, tryGetServerOrigin } from "../lib/url-utils.js";
import { performOAuthPopupFlow } from "./oauth-flow.js";
import {
  addStatusButton,
  clearStatus,
  hostOf,
  makeLeakCheckbox,
  makePasswordRow,
  notifyAuthOk,
  showStatus,
} from "./ui-helpers.js";

function openAttempt() {
  const id = generateProfileId();
  let release;
  const lifetime = new Promise((resolve) => { release = resolve; });
  if (globalThis.navigator?.locks?.request) {
    void navigator.locks.request("tarnpost-form-" + id, () => lifetime);
  }
  return { id, release };
}

/**
 * Builds the "Konto verbinden" / "Weiteres Konto hinzufügen" form card.
 */
export function buildAddAccountCard({
  canCancel,
  getConfig,
  requestHostAccess,
  onCancel,
  onAccountAdded,
  onJumpToAccount,
}) {
  const card = document.createElement("section");
  card.className = "card add-account-card";

  // Stable ID for this add attempt so foreign-host approvals and session tokens
  // stay aligned until the profile is persisted (or cleaned up on cancel).
  let attempt = openAttempt();
  let pendingId = attempt.id;
  const observer = new MutationObserver(() => {
    if (!card.isConnected) {
      observer.disconnect();
      attempt.release();
      void finishPendingOrigins(pendingId);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  let pendingLogin = "";
  let discoveredEmail = "";
  let discoveredOrigin = "";

  async function bindPendingLogin(origin, method) {
    const next = JSON.stringify([origin, method]);
    if (pendingLogin && pendingLogin !== next) {
      await finishPendingOrigins(pendingId, origin);
      attempt.release();
      attempt = openAttempt();
      pendingId = attempt.id;
    }
    pendingLogin = next;
    await trackPendingOrigins(pendingId, [origin]);
  }
  let busy = false;
  let search = null;

  const header = document.createElement("div");
  header.className = "add-header";
  const heading = document.createElement("h2");
  heading.textContent = canCancel
    ? t("optionsAddTitle", [], "Weiteres Konto hinzufügen")
    : t("optionsConnectTitle", [], "Konto verbinden");
  header.appendChild(heading);

  if (canCancel) {
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn btn-secondary btn-sm";
    cancelBtn.textContent = t("commonCancel", [], "Abbrechen");
    cancelBtn.addEventListener("click", async () => {
      if (busy) {
        search?.abort();
        return;
      }
      busy = true;
      try {
        await finishPendingOrigins(pendingId);
      } catch {
        // ignore cleanup error on cancel
      } finally {
        busy = false;
      }
      onCancel();
    });
    header.appendChild(cancelBtn);
  }
  card.appendChild(header);

  // Feature 1: optional email-based server auto-discovery
  const discoverField = document.createElement("div");
  discoverField.className = "field";
  const discoverLabel = document.createElement("label");
  discoverLabel.htmlFor = "add-discoverEmail";
  discoverLabel.textContent = t(
    "optionsDiscoverLabel",
    [],
    "E-Mail-Adresse (optional – findet Server automatisch)"
  );
  const discoverRow = document.createElement("div");
  discoverRow.className = "password-row";
  const discoverInput = document.createElement("input");
  discoverInput.id = "add-discoverEmail";
  discoverInput.type = "email";
  discoverInput.placeholder = t("optionsExampleEmail", [], "name@beispiel.de");
  discoverInput.autocomplete = "off";
  discoverInput.spellcheck = false;
  const discoverBtn = document.createElement("button");
  discoverBtn.type = "button";
  discoverBtn.className = "btn btn-secondary";
  discoverBtn.textContent = t("optionsDiscoverBtn", [], "Server suchen");
  discoverRow.appendChild(discoverInput);
  discoverRow.appendChild(discoverBtn);
  discoverField.appendChild(discoverLabel);
  discoverField.appendChild(discoverRow);
  card.appendChild(discoverField);

  // Server URL
  const urlField = document.createElement("div");
  urlField.className = "field";
  const urlLabel = document.createElement("label");
  urlLabel.htmlFor = "add-baseUrl";
  urlLabel.textContent = t("optionsServerUrlLabel", [], "Server-URL");
  const urlInput = document.createElement("input");
  urlInput.id = "add-baseUrl";
  urlInput.type = "url";
  urlInput.placeholder = EXAMPLE_BASE_URL;
  urlInput.autocomplete = "off";
  urlInput.spellcheck = false;
  const urlHint = document.createElement("span");
  urlHint.className = "hint";
  urlHint.textContent = t(
    "optionsServerUrlHint",
    [],
    "Adresse deines Stalwart-Servers (nur https). Der Browser fragt einmal nach Zugriff auf genau diesen Server."
  );
  urlField.appendChild(urlLabel);
  urlField.appendChild(urlInput);
  urlField.appendChild(urlHint);
  card.appendChild(urlField);

  // Optional label
  const nameField = document.createElement("div");
  nameField.className = "field";
  const nameLabel = document.createElement("label");
  nameLabel.htmlFor = "add-label";
  nameLabel.textContent = t("optionsOptionalNameLabel", [], "Name (optional)");
  const nameInput = document.createElement("input");
  nameInput.id = "add-label";
  nameInput.type = "text";
  nameInput.placeholder = t(
    "optionsOptionalNamePlaceholder",
    [],
    "z. B. Privat oder Arbeit – leer = automatisch"
  );
  nameInput.autocomplete = "off";
  nameField.appendChild(nameLabel);
  nameField.appendChild(nameInput);
  card.appendChild(nameField);

  // Opt-in Leak-Check checkbox (Variante A: default off)
  const { label: mailLabel, checkbox: mailCheck } = makeLeakCheckbox(
    "add-oauthMail",
    false
  );
  card.appendChild(mailLabel);

  // Single primary CTA
  const loginBtn = document.createElement("button");
  loginBtn.type = "button";
  loginBtn.className = "btn btn-primary";
  loginBtn.textContent = t("optionsSignInStalwartBtn", [], "Bei Stalwart anmelden");
  const loginRow = document.createElement("div");
  loginRow.className = "actions-row";
  loginRow.appendChild(loginBtn);
  card.appendChild(loginRow);

  // Collapsed fallback: app password
  const advanced = document.createElement("details");
  advanced.className = "advanced";
  const summary = document.createElement("summary");
  summary.textContent = t(
    "optionsSwitchToPwSummary",
    [],
    "Stattdessen App-Passwort verwenden"
  );
  advanced.appendChild(summary);
  const advHint = document.createElement("p");
  advHint.className = "hint";
  advHint.textContent = t(
    "optionsPwFallbackHint",
    [],
    "Nur nötig, wenn dein Server keine Anmeldung über OAuth anbietet. Lege dafür in der Stalwart-Weboberfläche ein eigenes App-Passwort an – nicht dein Hauptpasswort."
  );
  advanced.appendChild(advHint);

  const userField = document.createElement("div");
  userField.className = "field";
  const userLabel = document.createElement("label");
  userLabel.htmlFor = "add-username";
  userLabel.textContent = t("optionsUsernameLabel", [], "Benutzername (E-Mail-Adresse)");
  const userInput = document.createElement("input");
  userInput.id = "add-username";
  userInput.type = "email";
  userInput.placeholder = t("optionsExampleEmail", [], "name@beispiel.de");
  userInput.autocomplete = "off";
  userInput.spellcheck = false;
  userField.appendChild(userLabel);
  userField.appendChild(userInput);
  advanced.appendChild(userField);

  const passField = document.createElement("div");
  passField.className = "field";
  const passLabel = document.createElement("label");
  passLabel.htmlFor = "add-password";
  passLabel.textContent = t("optionsPwLabel", [], "App-Passwort");
  const { row: passRow, input: passInput } = makePasswordRow(
    "add-password",
    t("optionsPwLabel", [], "App-Passwort")
  );
  passField.appendChild(passLabel);
  passField.appendChild(passRow);
  advanced.appendChild(passField);

  const connectPwBtn = document.createElement("button");
  connectPwBtn.type = "button";
  connectPwBtn.className = "btn btn-secondary";
  connectPwBtn.textContent = t("optionsConnectWithPwBtn", [], "Mit App-Passwort verbinden");
  advanced.appendChild(connectPwBtn);
  card.appendChild(advanced);

  // Status box
  const statusEl = document.createElement("div");
  statusEl.className = "status-box hidden";
  statusEl.setAttribute("role", "status");
  card.appendChild(statusEl);

  function setBusy(nextBusy) {
    busy = nextBusy;
    if (canCancel) header.querySelector("button").disabled = nextBusy && !search;
    for (const input of card.querySelectorAll("input")) input.disabled = nextBusy;
    discoverBtn.disabled = nextBusy;
    loginBtn.disabled = nextBusy;
    connectPwBtn.disabled = nextBusy;
  }

  // Discard approval and duplicate buttons bound to earlier credentials.
  card.addEventListener("input", (event) => {
    if (busy) return;
    clearStatus(statusEl);
    if (event.target === urlInput || event.target === userInput) passInput.value = "";
    if (event.target === discoverInput && discoveredOrigin) {
      if (urlInput.value === discoveredOrigin) {
        urlInput.value = "";
        passInput.value = "";
      }
      if (userInput.value === discoveredEmail) userInput.value = "";
      discoveredOrigin = discoveredEmail = "";
    }
  });

  async function handleDiscoverServer() {
    if (busy) {
      return;
    }
    clearStatus(statusEl);
    const email = discoverInput.value.trim();
    const domain = extractEmailDomain(email);
    if (!domain) {
      showStatus(
        statusEl,
        t(
          "optionsDiscoverInvalidEmail",
          [],
          "Bitte eine gültige E-Mail-Adresse eingeben (z. B. name@beispiel.de)."
        ),
        true
      );
      return;
    }
    const candidates = buildCandidateOrigins(domain);
    search = new AbortController();
    setBusy(true);
    discoverBtn.textContent = t("optionsDiscoverSearching", [], "Suche…");
    try {
      // First await of the click handler
      let granted = false;
      try {
        granted = await extensionApi().permissions.request({
          origins: candidates.map(getOriginPattern),
        });
      } catch {
        granted = false;
      }
      if (!granted) {
        showStatus(
          statusEl,
          t(
            "optionsDiscoverPermissionDenied",
            [],
            "Ohne Zugriff zum Prüfen konnte der Server nicht automatisch gesucht werden. Bitte Server-URL direkt eintragen."
          ),
          true
        );
        return;
      }

      let match;
      const probe = openAttempt();
      try {
        await trackPendingOrigins(probe.id, candidates);
        ({ match } = await discoverServerForEmail(email, { signal: search.signal }));
      } finally {
        probe.release();
        await finishPendingOrigins(probe.id);
      }

      if (search.signal.aborted) return clearStatus(statusEl);
      if (match) {
        if (tryGetServerOrigin(urlInput.value) !== match.origin || userInput.value.trim() !== email) {
          passInput.value = "";
          userInput.value = "";
        }
        discoveredOrigin = match.origin;
        urlInput.value = discoveredOrigin;
        if (!userInput.value.trim()) {
          discoveredEmail = email;
          userInput.value = discoveredEmail;
        }
        showStatus(
          statusEl,
          match.hasOAuth
            ? t(
                "optionsDiscoverFoundOAuth",
                [match.origin],
                `Server gefunden: ${match.origin} (OAuth-Anmeldung verfügbar).`
              )
            : t(
                "optionsDiscoverFoundPw",
                [match.origin],
                `Server gefunden: ${match.origin} (kein OAuth erkannt – bitte App-Passwort nutzen).`
              ),
          false
        );
      } else {
        const triedHosts = candidates.map(hostOf).join(", ");
        showStatus(
          statusEl,
          t(
            "optionsDiscoverNotFound",
            [triedHosts],
            `Kein Stalwart/JMAP-Server unter ${triedHosts} gefunden. Bitte Server-URL manuell eintragen.`
          ),
          true
        );
      }
    } catch (err) {
      showStatus(
        statusEl,
        err?.message || t("optionsConnectFailed", [], "Verbindung fehlgeschlagen."),
        true
      );
    } finally {
      search = null;
      discoverBtn.textContent = t("optionsDiscoverBtn", [], "Server suchen");
      setBusy(false);
    }
  }

  discoverBtn.addEventListener("click", () => {
    void handleDiscoverServer();
  });
  discoverInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void handleDiscoverServer();
    }
  });

  const runAddOAuthFlow = async (origin) => {
    const scopeLevel = mailCheck.checked ? "settings+mail" : "settings";
    const flowResult = await performOAuthPopupFlow(
      { id: pendingId, accessId: pendingId, baseUrl: origin, oauth: null },
      {
        scopeLevel,
        statusEl,
        requestHostAccess,
        onApproveOrigin: (foreignOrigin) => recordApiOriginApproval(pendingId, foreignOrigin),
        isBusy: () => busy,
        setBusy,
        onRetryApproval: () => runAddOAuthFlow(origin),
        onWithoutLeakCheck: () => {
          mailCheck.checked = false;
          return runAddOAuthFlow(origin);
        },
      }
    );
    if (!flowResult) {
      return;
    }
    const { oauth, result } = flowResult;
    // Resolve duplicates inside the storage lock. A different tab may have
    // added or removed the account while the sign-in window was open.
    let added;
    try {
      added = await addProfile({
        id: pendingId, label: nameInput.value, baseUrl: origin,
        username: result.username, password: "", authType: "oauth", oauth,
      }, { replaceDuplicate: true });
    } catch (error) {
      await revokeOAuth({ id: pendingId, accessId: pendingId, baseUrl: origin, oauth });
      throw error;
    }
    if (added.profile.id !== pendingId) {
      await transferApiOriginApprovals(pendingId, added.profile.id);
      await moveAccessToken(pendingId, added.profile.id);
    }
    if (added.previousProfile?.oauth?.refreshToken &&
        added.previousProfile.oauth.refreshToken !== oauth.refreshToken) {
      await revokeOAuth(added.previousProfile, { keepAccessToken: true });
    }
    await notifyAuthOk(added.profile.id);
    onAccountAdded(added.config, {
      focusProfileId: added.profile.id,
      notice: added.replacedExisting
        ? t("optionsDuplicateUpdated", [], "Konto war bereits vorhanden – Anmeldung wurde aktualisiert.")
        : "",
    });
  };

  loginBtn.addEventListener("click", async () => {
    if (busy) {
      return;
    }
    clearStatus(statusEl);
    let origin;
    try {
      origin = normalizeBaseUrl(urlInput.value);
    } catch (err) {
      showStatus(statusEl, err.message, true);
      return;
    }
    setBusy(true);
    try {
      // First await of the click handler
      const granted = await requestHostAccess(origin);
      if (!granted) {
        showStatus(
          statusEl,
          t(
            "optionsAccessNeededLogin",
            [hostOf(origin)],
            `Ohne Zugriff auf ${hostOf(origin)} kann Tarnpost sich nicht anmelden.`
          ),
          true
        );
        return;
      }
      await bindPendingLogin(origin, "oauth");
      await runAddOAuthFlow(origin);
    } catch (err) {
      showStatus(
        statusEl,
        err?.message || t("optionsAccountSaveFailed", [], "Konto konnte nicht gespeichert werden."),
        true
      );
    } finally {
      setBusy(false);
    }
  });

  function showDuplicatePrompt(origin, username, existingProfile) {
    showStatus(
      statusEl,
      t(
        "optionsDuplicateExistsPrompt",
        [username, hostOf(origin)],
        `Das Konto ${username} auf ${hostOf(origin)} ist bereits eingerichtet.`
      ),
      true
    );
    let updateBusy = false;
    const updateBtn = addStatusButton(
      statusEl,
      t("optionsUpdateExistingBtn", [], "Bestehendes Konto aktualisieren"),
      async () => {
        if (updateBusy || busy) {
          return;
        }
        updateBusy = true;
        setBusy(true);
        updateBtn.disabled = true;
        try {
          // First await of the click handler
          const granted = await requestHostAccess(origin);
          if (!granted) {
            showStatus(
              statusEl,
              t(
                "optionsAccessNeededReach",
                [hostOf(origin)],
                `Ohne Zugriff auf ${hostOf(origin)} kann Tarnpost den Server nicht erreichen.`
              ),
              true
            );
            return;
          }
          await runAddPasswordFlow(origin, { replaceDuplicate: true });
        } catch (err) {
          showStatus(
            statusEl,
            err?.message || t("optionsUpdateFailed", [], "Aktualisierung fehlgeschlagen."),
            true
          );
        } finally {
          updateBusy = false;
          setBusy(false);
          updateBtn.disabled = false;
        }
      }
    );
    addStatusButton(
      statusEl,
      t("optionsJumpToAccountBtn", [], "Zum Konto springen"),
      async () => {
        if (busy) return;
        setBusy(true);
        try {
          await finishPendingOrigins(pendingId);
        } catch {
          // ignore
        }
        onJumpToAccount(existingProfile.id);
      }
    );
  }

  const runAddPasswordFlow = async (origin, { replaceDuplicate = false } = {}) => {
    const username = userInput.value.trim();
    const password = passInput.value;
    if (!username || !password) {
      showStatus(
        statusEl,
        t("optionsPwEnterPrompt", [], "Bitte Benutzername und App-Passwort angeben."),
        true
      );
      return;
    }

    const existingBefore = findDuplicateProfile(getConfig(), origin, username);
    if (existingBefore && !replaceDuplicate) {
      showDuplicatePrompt(origin, username, existingBefore);
      return;
    }

    connectPwBtn.textContent = t("optionsConnectingBtn", [], "Verbinde…");
    try {
      const candidate = {
        id: pendingId,
        baseUrl: origin,
        username,
        password,
        authType: "password",
        oauth: null,
      };
      const result = await testPendingPassword(candidate);
      const resolvedUsername = result.username || username;
      const duplicate = findDuplicateProfile(getConfig(), origin, resolvedUsername);
      if (duplicate && !replaceDuplicate) {
        showDuplicatePrompt(origin, resolvedUsername, duplicate);
        return;
      }

      const added = await addProfile(
        {
          id: pendingId,
          label: nameInput.value,
          baseUrl: origin,
          username: resolvedUsername,
          password,
          authType: "password",
          oauth: null,
        },
        { replaceDuplicate: Boolean(duplicate) }
      );
      if (added.profile.id !== pendingId) {
        await transferApiOriginApprovals(pendingId, added.profile.id);
      }
      if (added.replacedExisting && added.previousProfile?.oauth?.refreshToken) {
        await revokeOAuth(added.previousProfile);
      }
      await notifyAuthOk(added.profile.id);
      onAccountAdded(added.config, {
        focusProfileId: added.profile.id,
        notice: added.replacedExisting
          ? t(
              "optionsDuplicateUpdated",
              [],
              "Konto war bereits vorhanden – Anmeldung wurde aktualisiert."
            )
          : "",
      });
    } catch (err) {
      showStatus(
        statusEl,
        err?.message || t("optionsConnectFailed", [], "Verbindung fehlgeschlagen."),
        true
      );
      if (err?.code === "API_HOST_APPROVAL" && err.details) {
        const apiOrigin = err.details;
        const apiHost = hostOf(apiOrigin);
        let approveBusy = false;
        const approveBtn = addStatusButton(
          statusEl,
          t("optionsAllowHostBtn", [apiHost], `Zugriff auf ${apiHost} erlauben`),
          async () => {
            if (approveBusy || busy) {
              return;
            }
            approveBusy = true;
            setBusy(true);
            approveBtn.disabled = true;
            try {
              // First await of the click handler
              const granted = await requestHostAccess(apiOrigin);
              if (!granted) {
                showStatus(
                  statusEl,
                  t(
                    "optionsAccessNeededServer",
                    [apiHost],
                    `Ohne Zugriff auf ${apiHost} kann Tarnpost mit diesem Server nicht arbeiten.`
                  ),
                  true
                );
                return;
              }
              await recordApiOriginApproval(pendingId, apiOrigin);
              await runAddPasswordFlow(origin, { replaceDuplicate });
            } catch (retryErr) {
              showStatus(
                statusEl,
                retryErr?.message || t("optionsConnectFailed", [], "Verbindung fehlgeschlagen."),
                true
              );
            } finally {
              approveBusy = false;
              setBusy(false);
              approveBtn.disabled = false;
            }
          }
        );
      }
    } finally {
      connectPwBtn.textContent = t(
        "optionsConnectWithPwBtn",
        [],
        "Mit App-Passwort verbinden"
      );
    }
  };

  connectPwBtn.addEventListener("click", async () => {
    if (busy) {
      return;
    }
    clearStatus(statusEl);
    let origin;
    try {
      origin = normalizeBaseUrl(urlInput.value);
    } catch (err) {
      showStatus(statusEl, err.message, true);
      return;
    }
    const username = userInput.value.trim();
    const password = passInput.value;
    if (!username || !password) {
      showStatus(
        statusEl,
        t("optionsPwEnterPrompt", [], "Bitte Benutzername und App-Passwort angeben."),
        true
      );
      return;
    }
    setBusy(true);
    try {
      // First await of the click handler
      const granted = await requestHostAccess(origin);
      if (!granted) {
        showStatus(
          statusEl,
          t(
            "optionsAccessNeededReach",
            [hostOf(origin)],
            `Ohne Zugriff auf ${hostOf(origin)} kann Tarnpost den Server nicht erreichen.`
          ),
          true
        );
        return;
      }
      await bindPendingLogin(origin, "password");
      await runAddPasswordFlow(origin);
    } catch (err) {
      showStatus(
        statusEl,
        err?.message || t("optionsConnectFailed", [], "Verbindung fehlgeschlagen."),
        true
      );
    } finally {
      setBusy(false);
    }
  });

  return card;
}
