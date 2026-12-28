import { t } from "../lib/i18n.js";
import { hasHostAccess, testConnection, testPendingPassword } from "../lib/jmap.js";
import { moveAccessToken, removeAccount, revokeOAuth } from "../lib/oauth.js";
import {
  cleanupApiOriginApprovalsForProfile,
  releaseUnusedOrigins,
  findDuplicateProfile,
  generateProfileId,
  isAuthBlocked,
  isOAuthProfile,
  loadSettings,
  isProfileConfigured,
  recordApiOriginApproval,
  replaceProfileLogin,
  saveProfile,
  setActiveProfileId,
} from "../lib/storage.js";
import { normalizeBaseUrl, tryGetServerOrigin } from "../lib/url-utils.js";
import { performOAuthPopupFlow } from "./oauth-flow.js";
import {
  addStatusButton,
  clearStatus,
  hostOf,
  makeLeakCheckbox,
  makePasswordRow,
  makePill,
  notifyAuthOk,
  showStatus,
} from "./ui-helpers.js";

function appendScopePill(pills, scopeLevel) {
  if (scopeLevel === "settings+mail") {
    pills.appendChild(makePill(t("optionsPillScopeBoth", [], "Tarnadressen & Leak-Check")));
    return;
  }
  if (scopeLevel === "settings") {
    pills.appendChild(makePill(t("optionsPillScopeSettings", [], "Nur Tarnadressen")));
    return;
  }
  if (scopeLevel === "full") {
    pills.appendChild(
      makePill(
        t("optionsPillScopeFull", [], "Alter Vollzugriff – bitte neu anmelden"),
        "pill-warning"
      )
    );
    return;
  }
  if (scopeLevel === "mail") {
    pills.appendChild(
      makePill(
        t("optionsPillScopeMail", [], "Alter E-Mail-Zugriff – bitte neu anmelden"),
        "pill-warning"
      )
    );
    return;
  }
  pills.appendChild(
    makePill(
      t("optionsPillScopeUnknown", [], "Veralteter Zugriff – bitte neu anmelden"),
      "pill-warning"
    )
  );
}

/**
 * Builds an account card for either a connected or a signed-out account
 * (e.g. preserved from the legacy 2-slot format when only `baseUrl` was left).
 */
export function buildAccountCard(
  profile,
  {
    isActive,
    totalCount,
    getConfig,
    requestHostAccess,
    registerAccessRefresher,
    onConfigChanged,
    initialFocusAction = "",
    initialNotice = "",
  }
) {
  const card = document.createElement("section");
  card.className = "card account-card";
  card.dataset.profileId = profile.id;
  if (initialFocusAction === "relogin") {
    card.classList.add("account-card-focus");
  }

  const configured = isProfileConfigured(profile);
  const isOAuth = isOAuthProfile(profile);
  let cardBusy = false;
  card.isBusy = () => cardBusy;

  // Header
  const header = document.createElement("div");
  header.className = "account-header";

  const identity = document.createElement("div");
  identity.className = "account-identity";

  const nameInput = document.createElement("input");
  nameInput.className = "account-name-input";
  nameInput.type = "text";
  nameInput.value = profile.label;
  nameInput.setAttribute("aria-label", t("optionsAccountNameAria", [], "Kontoname"));
  nameInput.title = t("optionsAccountRenameTitle", [], "Klicken zum Umbenennen");

  const sub = document.createElement("p");
  sub.className = "account-sub";
  sub.textContent = profile.username
    ? `${profile.username} · ${hostOf(profile.baseUrl)}`
    : hostOf(profile.baseUrl);

  identity.appendChild(nameInput);
  identity.appendChild(sub);
  header.appendChild(identity);

  if (totalCount > 1) {
    if (isActive) {
      const badge = document.createElement("span");
      badge.className = "badge-default";
      badge.textContent = t("optionsDefaultBadge", [], "Standardkonto");
      header.appendChild(badge);
    } else {
      const setDefaultBtn = document.createElement("button");
      setDefaultBtn.type = "button";
      setDefaultBtn.className = "btn btn-secondary btn-sm";
      setDefaultBtn.textContent = t("optionsSetDefaultBtn", [], "Als Standard");
      setDefaultBtn.addEventListener("click", async () => {
        if (cardBusy) {
          return;
        }
        cardBusy = true;
        setDefaultBtn.disabled = true;
        try {
          const nextConfig = await setActiveProfileId(profile.id);
          onConfigChanged(nextConfig);
        } catch (err) {
          showStatus(
            statusEl,
            err?.message || t("optionsDefaultChangeFailed", [], "Standardkonto konnte nicht geändert werden."),
            true
          );
          cardBusy = false;
          setDefaultBtn.disabled = false;
        }
      });
      header.appendChild(setDefaultBtn);
    }
  }
  card.appendChild(header);

  // Pills
  const pills = document.createElement("div");
  pills.className = "account-pills";
  if (!configured) {
    pills.appendChild(makePill(t("optionsPillSignedOut", [], "Nicht angemeldet"), "pill-warning"));
  } else if (isOAuth) {
    pills.appendChild(
      profile.oauth?.clientKind === "preregistered"
        ? makePill(t("optionsPillOAuthClient", [], "OAuth (Client „tarnpost“)"))
        : makePill(t("optionsPillOAuth", [], "OAuth"))
    );
    appendScopePill(pills, profile.oauth?.scopeLevel);
  } else {
    pills.appendChild(makePill(t("optionsPillPassword", [], "App-Passwort")));
  }
  card.appendChild(pills);

  // Host access notice (only when permission is missing)
  const accessEl = document.createElement("div");
  accessEl.className = "status-box hidden";
  accessEl.setAttribute("role", "status");
  card.appendChild(accessEl);

  // 3 clear action buttons
  const actions = document.createElement("div");
  actions.className = "account-actions";

  let primaryFocusTarget = null;
  let testBtn = null;
  let quickReloginBtn = null;

  if (configured) {
    testBtn = document.createElement("button");
    testBtn.type = "button";
    testBtn.className = "btn btn-secondary";
    testBtn.textContent = t("optionsBtnTest", [], "Verbindung testen");
    actions.appendChild(testBtn);
  } else {
    quickReloginBtn = document.createElement("button");
    quickReloginBtn.type = "button";
    quickReloginBtn.className = "btn btn-primary";
    quickReloginBtn.textContent = t("commonSignInAgain", [], "Neu anmelden");
    actions.appendChild(quickReloginBtn);
    primaryFocusTarget = quickReloginBtn;
  }

  const editAccessDefaultLabel = !configured
    ? t("optionsBtnAuthOptions", [], "Anmeldeoptionen")
    : isOAuth
      ? t("optionsBtnEditAccess", [], "Zugriff ändern")
      : t("optionsBtnEditPassword", [], "Passwort ändern");

  const editAccessBtn = document.createElement("button");
  editAccessBtn.type = "button";
  editAccessBtn.className = "btn btn-secondary";
  editAccessBtn.textContent = editAccessDefaultLabel;
  actions.appendChild(editAccessBtn);

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "btn btn-danger-ghost btn-remove";
  removeBtn.textContent = t("optionsBtnRemove", [], "Konto entfernen");
  actions.appendChild(removeBtn);
  card.appendChild(actions);

  // Collapsible drawer for changing access / password / sign-in options
  const drawer = document.createElement("div");
  drawer.className = "account-drawer hidden";
  card.appendChild(drawer);

  // Status box
  const statusEl = document.createElement("div");
  statusEl.className = "status-box hidden";
  statusEl.setAttribute("role", "status");
  card.appendChild(statusEl);

  if (initialNotice) {
    showStatus(statusEl, initialNotice, false);
  }

  async function updateAccessNotice() {
    let origin = tryGetServerOrigin(profile.baseUrl);
    if (origin && await hasHostAccess(origin)) {
      const settings = await loadSettings();
      origin = "";
      for (const extra of settings.approvedApiOriginsByProfile[profile.id] || []) {
        if (!(await hasHostAccess(extra))) {
          origin = extra;
          break;
        }
      }
    }
    if (!origin) {
      clearStatus(accessEl);
      return;
    }
    const host = hostOf(origin);
    showStatus(
      accessEl,
      t("optionsHostMissing", [host], `Tarnpost hat noch keinen Zugriff auf ${host}.`),
      true,
      [
        t(
          "optionsHostMissingDetail",
          [],
          "Der Browser fragt einmal nach; danach spricht Tarnpost nur mit diesem Server."
        ),
      ]
    );
    let allowBusy = false;
    const allowBtn = addStatusButton(
      accessEl,
      t("optionsAllowAccessBtn", [], "Zugriff erlauben"),
      async () => {
        if (allowBusy || cardBusy) {
          return;
        }
        allowBusy = cardBusy = true;
        allowBtn.disabled = true;
        try {
          // First await of the click handler
          const granted = await requestHostAccess(origin);
          await updateAccessNotice();
          if (granted) {
            showStatus(
              statusEl,
              t("optionsAccessAllowed", [host], `Zugriff auf ${host} erlaubt.`),
              false
            );
          }
        } finally {
          allowBusy = cardBusy = false;
          allowBtn.disabled = false;
        }
      }
    );
  }
  registerAccessRefresher(updateAccessNotice);
  void updateAccessNotice();

  // Inline rename (auto-saves on change / Enter)
  nameInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      nameInput.blur();
    }
  });
  nameInput.addEventListener("change", async () => {
    const nextLabel = nameInput.value.trim();
    if (cardBusy || !nextLabel || nextLabel === profile.label) {
      nameInput.value = profile.label;
      return;
    }
    try {
      await saveProfile(profile.id, { label: nextLabel });
      profile.label = nextLabel;
      if (!cardBusy) showStatus(statusEl, t("optionsNameSaved", [], "Kontoname gespeichert."), false);
    } catch (err) {
      if (!cardBusy) showStatus(statusEl, err?.message || t("optionsRenameFailed", [], "Umbenennen fehlgeschlagen."), true);
      nameInput.value = profile.label;
    }
  });

  // Shared OAuth re-login helper for this card
  async function runOAuthLogin({ scopeLevel, triggerBtn, onRetry }) {
    clearStatus(statusEl);
    const origin = normalizeBaseUrl(profile.baseUrl);
    // Keep an unverified login isolated from the account used by open tabs.
    const accessId = generateProfileId();
    const loginWithoutLeakCheck = () => {
      const mailCheck = drawer.querySelector('input[type="checkbox"]');
      if (mailCheck) mailCheck.checked = false;
      return runOAuthLogin({ scopeLevel: "settings", triggerBtn, onRetry: loginWithoutLeakCheck });
    };
    const flowResult = await performOAuthPopupFlow(
      { ...profile, baseUrl: origin, accessId },
      {
        scopeLevel,
        statusEl,
        requestHostAccess,
        onApproveOrigin: (foreignOrigin) => recordApiOriginApproval(profile.id, foreignOrigin),
        isBusy: () => cardBusy,
        setBusy: (value) => { cardBusy = value; },
        onRetryApproval: onRetry,
        onWithoutLeakCheck: loginWithoutLeakCheck,
      }
    );
    if (!flowResult) {
      return false;
    }
    const { oauth, result } = flowResult;
    const duplicate = findDuplicateProfile(getConfig(), origin, result.username, {
      excludeId: profile.id,
    });
    if (duplicate) {
      await revokeOAuth({ ...profile, accessId, baseUrl: origin, authType: "oauth", oauth });
      showStatus(
        statusEl,
        t(
          "optionsDuplicateExists",
          [result.username, hostOf(origin), duplicate.label],
          `Das Konto ${result.username} auf ${hostOf(origin)} existiert bereits als „${duplicate.label}“.`
        ),
        true
      );
      return false;
    }
    let saved;
    try {
      saved = await replaceProfileLogin(profile.id, {
        authType: "oauth", oauth, username: result.username, password: "",
      }, profile);
    } catch (error) {
      await revokeOAuth({ ...profile, accessId, oauth });
      throw error;
    }
    const { config: nextConfig, previousProfile: previous } = saved;
    await moveAccessToken(accessId, profile.id);
    if (previous.oauth?.refreshToken && previous.oauth.refreshToken !== oauth.refreshToken) {
      await revokeOAuth(previous, { keepAccessToken: true });
    }
    await notifyAuthOk(profile.id);
    onConfigChanged(nextConfig, {
      focusProfileId: profile.id,
      notice:
        scopeLevel === "settings+mail"
          ? t("optionsLoginUpdatedBoth", [], "Anmeldung aktualisiert (Tarnadressen & Leak-Check).")
          : t("optionsLoginUpdatedSettings", [], "Anmeldung aktualisiert (nur Tarnadressen)."),
    });
    if (triggerBtn) {
      triggerBtn.disabled = false;
    }
    return true;
  }

  // Action 1 (signed-out): quick OAuth re-login
  if (quickReloginBtn) {
    const defaultScope =
      profile.oauth?.scopeLevel === "settings+mail" ? "settings+mail" : "settings";
    const doQuickRelogin = async () => {
      await runOAuthLogin({
        scopeLevel: defaultScope,
        triggerBtn: quickReloginBtn,
        onRetry: doQuickRelogin,
      });
    };

    quickReloginBtn.addEventListener("click", async () => {
      if (cardBusy) {
        return;
      }
      clearStatus(statusEl);
      const origin = tryGetServerOrigin(profile.baseUrl);
      if (!origin) {
        showStatus(statusEl, t("optionsInvalidServerUrl", [], "Ungültige Server-URL."), true);
        return;
      }
      cardBusy = true;
      quickReloginBtn.disabled = true;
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
        await runOAuthLogin({
          scopeLevel: defaultScope,
          triggerBtn: quickReloginBtn,
          onRetry: doQuickRelogin,
        });
      } catch (err) {
        showStatus(
          statusEl,
          err?.message || t("optionsLoginSaveFailed", [], "Anmeldung konnte nicht gespeichert werden."),
          true
        );
      } finally {
        cardBusy = false;
        quickReloginBtn.disabled = false;
      }
    });
  }

  // Action 1 (configured): Test connection
  if (testBtn) {
    const runConnectionTest = async () => {
      clearStatus(statusEl);
      testBtn.textContent = t("optionsBtnTesting", [], "Teste…");
      try {
        const result = await testConnection(profile);
        await notifyAuthOk(profile.id);
        const details = [
          t("optionsTestDetailUser", [result.username], `Benutzername: ${result.username}`),
          t("optionsTestDetailAccountId", [result.accountId], `Konto-ID: ${result.accountId}`),
          t("optionsTestDetailApiUrl", [result.apiUrl], `API-URL: ${result.apiUrl}`),
          result.mailAccess
            ? t("optionsTestDetailMailYes", [], "Postfach lesbar: Leak-Check möglich.")
            : isOAuth && profile.oauth?.scopeLevel === "settings"
              ? t(
                  "optionsTestDetailMailOff",
                  [],
                  "Leak-Check nicht aktiv (Postfach-Zugriff bewusst nicht erteilt)."
                )
              : t(
                  "optionsTestDetailMailNo",
                  [],
                  "Postfach nicht per JMAP lesbar: Leak-Check nicht möglich."
                ),
        ];
        if (isOAuth && profile.oauth?.clientKind === "preregistered") {
          details.push(t("optionsTestDetailClient", [], "OAuth-Client: tarnpost."));
        }
        showStatus(statusEl, t("optionsTestSuccess", [], "Verbindung erfolgreich!"), false, details);
      } catch (err) {
        showStatus(
          statusEl,
          err?.message || t("optionsTestFailed", [], "Verbindungstest fehlgeschlagen."),
          true
        );
        if (err?.code === "AUTH_ERROR") offerRelogin();
        if (err?.code === "API_HOST_APPROVAL" && err.details) {
          const apiOrigin = err.details;
          const apiHost = hostOf(apiOrigin);
          let approveBusy = false;
          const approveBtn = addStatusButton(
            statusEl,
            t("optionsAllowHostBtn", [apiHost], `Zugriff auf ${apiHost} erlauben`),
            async () => {
              if (approveBusy || cardBusy) {
                return;
              }
              approveBusy = cardBusy = true;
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
                await recordApiOriginApproval(profile.id, apiOrigin);
                await runConnectionTest();
              } finally {
                approveBusy = cardBusy = false;
                approveBtn.disabled = false;
              }
            }
          );
        }
        await updateAccessNotice();
      } finally {
        testBtn.textContent = t("optionsBtnTest", [], "Verbindung testen");
      }
    };

    testBtn.addEventListener("click", async () => {
      if (cardBusy) {
        return;
      }
      clearStatus(statusEl);
      let origin;
      try {
        origin = normalizeBaseUrl(profile.baseUrl);
      } catch (err) {
        showStatus(statusEl, err.message, true);
        return;
      }
      cardBusy = true;
      testBtn.disabled = true;
      try {
        // First await of the click handler
        if (await requestHostAccess(origin)) await runConnectionTest();
        else showStatus(statusEl, t("optionsAccessNeededShort", [hostOf(origin)],
          "Zugriff auf $1 wird benötigt."), true);
      } finally {
        cardBusy = false;
        testBtn.disabled = false;
      }
    });
  }

  /** Puts the way out right next to the message about a rejected login. */
  function offerRelogin() {
    addStatusButton(statusEl, isOAuth
      ? t("commonSignInAgain", [], "Neu anmelden")
      : t("optionsBtnEditPassword", [], "Passwort ändern"), () => {
      if (cardBusy) return;
      openDrawer();
      if (isOAuth) primaryFocusTarget?.click();
      else primaryFocusTarget?.focus();
    });
  }

  async function showRejectedLogin() {
    if (!(await isAuthBlocked(profile)) || cardBusy || !statusEl.classList.contains("hidden")) return;
    showStatus(statusEl, t("optionsLoginRejected", [],
      "Der Server hat die letzte Anmeldung abgelehnt. Bitte melde dich neu an."), true);
    offerRelogin();
  }
  if (configured && initialFocusAction !== "relogin") {
    void showRejectedLogin().catch(() => {});
  }

  function offerPasswordApproval(err, retryBtn) {
    if (err?.code !== "API_HOST_APPROVAL" || !err.details) return;
    const origin = err.details;
    const btn = addStatusButton(statusEl, t("optionsAllowHostBtn", [hostOf(origin)],
      "Zugriff auf $1 erlauben"), async () => {
      if (cardBusy) return;
      cardBusy = btn.disabled = true;
      try {
        if (!(await requestHostAccess(origin))) {
          showStatus(statusEl, t("optionsAccessNeededShort", [hostOf(origin)], "Zugriff auf $1 wird benötigt."), true);
          return;
        }
        await recordApiOriginApproval(profile.id, origin);
        showStatus(statusEl, t("optionsRetryPassword", [], "Zugriff erteilt. Bitte die Anmeldung erneut starten."), false);
        retryBtn.focus();
      } catch (error) {
        showStatus(statusEl, error.message, true);
      } finally {
        cardBusy = btn.disabled = false;
      }
    });
  }

  // Action 2: Drawer for changing access (OAuth), password, or signed-out options
  function populateDrawer() {
    drawer.textContent = "";
    primaryFocusTarget = null;

    if (!configured || isOAuth) {
      const { label: mailLabel, checkbox: mailCheck } = makeLeakCheckbox(
        `${profile.id}-edit-mail`,
        profile.oauth?.scopeLevel === "settings+mail"
      );
      drawer.appendChild(mailLabel);

      const reloginBtn = document.createElement("button");
      reloginBtn.type = "button";
      reloginBtn.className = "btn btn-primary";
      reloginBtn.textContent = t("commonSignInAgain", [], "Neu anmelden");
      primaryFocusTarget = reloginBtn;

      const doRelogin = async () => {
        const scopeLevel = mailCheck.checked ? "settings+mail" : "settings";
        await runOAuthLogin({
          scopeLevel,
          triggerBtn: reloginBtn,
          onRetry: doRelogin,
        });
      };

      reloginBtn.addEventListener("click", async () => {
        if (cardBusy) {
          return;
        }
        clearStatus(statusEl);
        const origin = tryGetServerOrigin(profile.baseUrl);
        if (!origin) {
          showStatus(statusEl, t("optionsInvalidServerUrl", [], "Ungültige Server-URL."), true);
          return;
        }
        const scopeLevel = mailCheck.checked ? "settings+mail" : "settings";
        cardBusy = true;
        reloginBtn.disabled = true;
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
          await runOAuthLogin({
            scopeLevel,
            triggerBtn: reloginBtn,
            onRetry: doRelogin,
          });
        } catch (err) {
          showStatus(
            statusEl,
            err?.message || t("optionsLoginSaveFailed", [], "Anmeldung konnte nicht gespeichert werden."),
            true
          );
        } finally {
          cardBusy = false;
          reloginBtn.disabled = false;
        }
      });

      const btnRow = document.createElement("div");
      btnRow.className = "actions-row";
      btnRow.appendChild(reloginBtn);
      drawer.appendChild(btnRow);

      // Collapsed option: App-Passwort
      const switchDetails = document.createElement("details");
      switchDetails.className = "advanced";
      const switchSummary = document.createElement("summary");
      switchSummary.textContent = t(
        "optionsSwitchToPwSummary",
        [],
        "Stattdessen App-Passwort verwenden"
      );
      switchDetails.appendChild(switchSummary);

      let userInput = null;
      if (!profile.username) {
        const userField = document.createElement("div");
        userField.className = "field";
        const userLabel = document.createElement("label");
        userLabel.htmlFor = `${profile.id}-switch-user`;
        userLabel.textContent = t("optionsUsernameLabel", [], "Benutzername (E-Mail-Adresse)");
        userInput = document.createElement("input");
        userInput.id = `${profile.id}-switch-user`;
        userInput.type = "email";
        userInput.placeholder = t("optionsExampleEmail", [], "name@beispiel.de");
        userInput.autocomplete = "off";
        userInput.spellcheck = false;
        userField.appendChild(userLabel);
        userField.appendChild(userInput);
        switchDetails.appendChild(userField);
      }

      const pwField = document.createElement("div");
      pwField.className = "field";
      const pwLabel = document.createElement("label");
      pwLabel.htmlFor = `${profile.id}-switch-pw`;
      pwLabel.textContent = profile.username
        ? t("optionsPwForUserLabel", [profile.username], `App-Passwort für ${profile.username}`)
        : t("optionsPwLabel", [], "App-Passwort");
      const { row: pwRow, input: pwInput } = makePasswordRow(
        `${profile.id}-switch-pw`,
        t("optionsPwLabel", [], "App-Passwort")
      );
      pwField.appendChild(pwLabel);
      pwField.appendChild(pwRow);
      switchDetails.appendChild(pwField);

      const switchBtn = document.createElement("button");
      switchBtn.type = "button";
      switchBtn.className = "btn btn-secondary";
      switchBtn.textContent = configured
        ? t("optionsSwitchToPwBtn", [], "Mit App-Passwort wechseln")
        : t("optionsLoginWithPwBtn", [], "Mit App-Passwort anmelden");
      switchBtn.addEventListener("click", async () => {
        if (cardBusy) {
          return;
        }
        clearStatus(statusEl);
        const origin = tryGetServerOrigin(profile.baseUrl);
        if (!origin) {
          showStatus(statusEl, t("optionsInvalidServerUrl", [], "Ungültige Server-URL."), true);
          return;
        }
        const targetUsername = (userInput ? userInput.value : profile.username).trim();
        const newPassword = pwInput.value;
        if (!targetUsername || !newPassword) {
          showStatus(
            statusEl,
            t("optionsPwEnterPrompt", [], "Bitte Benutzername und App-Passwort eingeben."),
            true
          );
          return;
        }
        cardBusy = true;
        switchBtn.disabled = true;
        try {
          // First await of the click handler
          const granted = await requestHostAccess(origin);
          if (!granted) {
            showStatus(
              statusEl,
              t("optionsAccessNeededShort", [hostOf(origin)], `Zugriff auf ${hostOf(origin)} wird benötigt.`),
              true
            );
            return;
          }
          const candidate = {
            ...profile,
            baseUrl: origin,
            username: targetUsername,
            authType: "password",
            password: newPassword,
            oauth: null,
          };
          const result = await testPendingPassword(candidate);
          const resolvedUsername = result.username || targetUsername;
          const duplicate = findDuplicateProfile(getConfig(), origin, resolvedUsername, {
            excludeId: profile.id,
          });
          if (duplicate) {
            showStatus(
              statusEl,
              t(
                "optionsDuplicateExists",
                [resolvedUsername, hostOf(origin), duplicate.label],
                `Das Konto ${resolvedUsername} auf ${hostOf(origin)} existiert bereits als „${duplicate.label}“.`
              ),
              true
            );
            return;
          }
          const { config: nextConfig, previousProfile } = await replaceProfileLogin(profile.id, {
            authType: "password",
            username: resolvedUsername,
            password: newPassword,
            oauth: null,
          }, profile);
          if (previousProfile.oauth) await revokeOAuth(previousProfile);
          await notifyAuthOk(profile.id);
          onConfigChanged(nextConfig, {
            focusProfileId: profile.id,
            notice: t("optionsPwSaved", [], "App-Passwort gespeichert."),
          });
        } catch (err) {
          showStatus(statusEl, err?.message || t("optionsSwitchFailed", [], "Wechsel fehlgeschlagen."), true);
          offerPasswordApproval(err, switchBtn);
        } finally {
          cardBusy = false;
          switchBtn.disabled = false;
        }
      });
      switchDetails.appendChild(switchBtn);
      drawer.appendChild(switchDetails);
      return;
    }

    // Configured App-Passwort drawer
    const pwField = document.createElement("div");
    pwField.className = "field";
    const pwLabel = document.createElement("label");
    pwLabel.htmlFor = `${profile.id}-update-pw`;
    pwLabel.textContent = t("optionsPwNewLabel", [], "Neues App-Passwort");
    const { row: pwRow, input: pwInput } = makePasswordRow(
      `${profile.id}-update-pw`,
      t("optionsPwLabel", [], "App-Passwort")
    );
    pwField.appendChild(pwLabel);
    pwField.appendChild(pwRow);
    drawer.appendChild(pwField);
    primaryFocusTarget = pwInput;

    const updatePwBtn = document.createElement("button");
    updatePwBtn.type = "button";
    updatePwBtn.className = "btn btn-primary";
    updatePwBtn.textContent = t("optionsPwUpdateBtn", [], "Passwort aktualisieren");
    updatePwBtn.addEventListener("click", async () => {
      if (cardBusy) {
        return;
      }
      clearStatus(statusEl);
      const origin = tryGetServerOrigin(profile.baseUrl);
      if (!origin) {
        showStatus(statusEl, t("optionsInvalidServerUrl", [], "Ungültige Server-URL."), true);
        return;
      }
      const nextPassword = pwInput.value;
      if (!nextPassword) {
        showStatus(statusEl, t("optionsPwNewPrompt", [], "Bitte ein neues App-Passwort eingeben."), true);
        return;
      }
      cardBusy = true;
      updatePwBtn.disabled = true;
      try {
        // First await of the click handler
        const granted = await requestHostAccess(origin);
        if (!granted) {
          showStatus(
            statusEl,
            t("optionsAccessNeededShort", [hostOf(origin)], `Zugriff auf ${hostOf(origin)} wird benötigt.`),
            true
          );
          return;
        }
        await testPendingPassword({ ...profile, password: nextPassword });
        const { config: nextConfig } = await replaceProfileLogin(profile.id, { password: nextPassword }, profile);
        await notifyAuthOk(profile.id);
        onConfigChanged(nextConfig, {
          focusProfileId: profile.id,
          notice: t("optionsPwUpdated", [], "App-Passwort aktualisiert."),
        });
      } catch (err) {
        showStatus(
          statusEl,
          err?.message || t("optionsPwRejected", [], "Passwort wurde nicht akzeptiert."),
          true
        );
        offerPasswordApproval(err, updatePwBtn);
      } finally {
        cardBusy = false;
        updatePwBtn.disabled = false;
      }
    });

    const upgradeBtn = document.createElement("button");
    upgradeBtn.type = "button";
    upgradeBtn.className = "btn btn-secondary";
    upgradeBtn.textContent = t("optionsUpgradeToOAuthBtn", [], "Auf OAuth wechseln");

    const { label: mailLabel, checkbox: mailCheck } = makeLeakCheckbox(
      `${profile.id}-upgrade-mail`,
      false
    );

    const doUpgrade = async () => {
      const scopeLevel = mailCheck.checked ? "settings+mail" : "settings";
      await runOAuthLogin({
        scopeLevel,
        triggerBtn: upgradeBtn,
        onRetry: doUpgrade,
      });
    };

    upgradeBtn.addEventListener("click", async () => {
      if (cardBusy) {
        return;
      }
      clearStatus(statusEl);
      const origin = tryGetServerOrigin(profile.baseUrl);
      if (!origin) {
        showStatus(statusEl, t("optionsInvalidServerUrl", [], "Ungültige Server-URL."), true);
        return;
      }
      const scopeLevel = mailCheck.checked ? "settings+mail" : "settings";
      cardBusy = true;
      upgradeBtn.disabled = true;
      try {
        // First await of the click handler
        const granted = await requestHostAccess(origin);
        if (!granted) {
          showStatus(
            statusEl,
            t("optionsAccessNeededShort", [hostOf(origin)], `Zugriff auf ${hostOf(origin)} wird benötigt.`),
            true
          );
          return;
        }
        await runOAuthLogin({
          scopeLevel,
          triggerBtn: upgradeBtn,
          onRetry: doUpgrade,
        });
      } catch (err) {
        showStatus(
          statusEl,
          err?.message || t("optionsUpgradeFailed", [], "Wechsel auf OAuth fehlgeschlagen."),
          true
        );
      } finally {
        cardBusy = false;
        upgradeBtn.disabled = false;
      }
    });

    const btnRow = document.createElement("div");
    btnRow.className = "actions-row";
    btnRow.appendChild(updatePwBtn);
    drawer.appendChild(btnRow);

    const upgradeBox = document.createElement("details");
    upgradeBox.className = "advanced";
    const upgradeSummary = document.createElement("summary");
    upgradeSummary.textContent = t(
      "optionsUpgradeToOAuthSummary",
      [],
      "Auf Anmeldung über Stalwart (OAuth) wechseln"
    );
    upgradeBox.appendChild(upgradeSummary);
    upgradeBox.appendChild(mailLabel);
    upgradeBox.appendChild(upgradeBtn);
    drawer.appendChild(upgradeBox);
  }

  function openDrawer() {
    populateDrawer();
    drawer.classList.remove("hidden");
    editAccessBtn.textContent = t("commonClose", [], "Schließen");
  }

  editAccessBtn.addEventListener("click", () => {
    if (cardBusy) return;
    const opening = drawer.classList.contains("hidden");
    if (opening) {
      openDrawer();
    } else {
      drawer.classList.add("hidden");
      editAccessBtn.textContent = editAccessDefaultLabel;
    }
  });

  if (initialFocusAction === "relogin") {
    if (configured) {
      openDrawer();
    }
    if (primaryFocusTarget) {
      queueMicrotask(() => primaryFocusTarget?.focus?.());
    }
  }

  // Action 3: Remove account (2-step 5s confirm — revokes token + cleans up approvals & host permissions)
  let removeTimer = null;
  function resetRemoveBtn() {
    clearTimeout(removeTimer);
    removeTimer = null;
    removeBtn.textContent = t("optionsBtnRemove", [], "Konto entfernen");
    removeBtn.className = "btn btn-danger-ghost btn-remove";
  }

  removeBtn.addEventListener("click", async () => {
    if (cardBusy) {
      return;
    }
    if (!removeTimer) {
      removeBtn.textContent = t("optionsBtnRemoveConfirm", [], "Wirklich entfernen? Erneut klicken");
      removeBtn.className = "btn btn-danger btn-remove";
      removeTimer = setTimeout(resetRemoveBtn, 5000);
      return;
    }
    resetRemoveBtn();
    clearStatus(statusEl);
    cardBusy = true;
    removeBtn.disabled = true;
    try {
      const removedOrigin = tryGetServerOrigin(profile.baseUrl);
      const nextConfig = await removeAccount(profile.id);
      const { revokableOrigins } = await cleanupApiOriginApprovalsForProfile(profile.id);
      await releaseUnusedOrigins([...revokableOrigins, removedOrigin]);
      onConfigChanged(nextConfig);
    } catch (err) {
      showStatus(
        statusEl,
        err?.message || t("optionsRemoveFailed", [], "Konto konnte nicht entfernt werden."),
        true
      );
      cardBusy = false;
      removeBtn.disabled = false;
    }
  });

  return card;
}
