import { extensionApi } from "../lib/constants.js";
import { t } from "../lib/i18n.js";
import { testConnection } from "../lib/jmap.js";
import { revokeOAuth, signInWithOAuth } from "../lib/oauth.js";
import { addStatusButton, hostOf, showStatus } from "./ui-helpers.js";

/**
 * Runs the OAuth device flow inside a dedicated popup window.
 * Caller MUST have already requested host permission for `profileStub.baseUrl`
 * as the first await of its click handler.
 *
 * If the server refuses mail access (`invalid_scope`), the user can repeat the
 * login without the leak check: `onWithoutLeakCheck` starts it.
 */
export async function performOAuthPopupFlow(
  profileStub,
  { scopeLevel, statusEl, requestHostAccess, onApproveOrigin, onRetryApproval, onWithoutLeakCheck, isBusy, setBusy }
) {
  const controller = new AbortController();
  let authWindowId = null;
  let windowClosed = false;

  function cancelLogin() {
    cancelled = true;
    controller.abort();
    closeLogin();
  }

  // The user may have confirmed right before closing the window. Only the
  // cancel button stops at once; here one last check with the server follows.
  function onLoginClosed() {
    windowClosed = true;
    showStatus(
      statusEl,
      t("optionsOAuthLastCheck", [], "Fenster geschlossen. Prüfe ein letztes Mal, ob du bestätigt hast …"),
      false
    );
    addStatusButton(statusEl, t("commonCancel", [], "Abbrechen"), cancelLogin);
  }

  const onWindowRemoved = (windowId) => {
    if (windowId === authWindowId) {
      authWindowId = null;
      onLoginClosed();
    }
  };
  chrome.windows?.onRemoved?.addListener(onWindowRemoved);

  let opening = false;
  let finished = false;
  let cancelled = false;
  let authTabId = null;
  const onTabRemoved = (id) => {
    if (id === authTabId) {
      authTabId = null;
      onLoginClosed();
    }
  };
  chrome.tabs.onRemoved.addListener(onTabRemoved);

  function closeLogin() {
    finished = true;
    chrome.windows?.onRemoved?.removeListener(onWindowRemoved);
    chrome.tabs.onRemoved.removeListener(onTabRemoved);
    if (authWindowId !== null) extensionApi().windows.remove(authWindowId).catch(() => {});
    if (authTabId !== null) extensionApi().tabs.remove(authTabId).catch(() => {});
    authWindowId = authTabId = null;
  }

  async function openAuthWindow(url) {
    if (opening || finished || windowClosed || controller.signal.aborted) return;
    opening = true;
    try {
      if (authWindowId !== null) {
        await extensionApi().windows.update(authWindowId, { focused: true });
      } else if (authTabId !== null) {
        await extensionApi().tabs.update(authTabId, { active: true });
      } else {
        try {
          const created = await extensionApi().windows.create({
            url, type: "popup", width: 520, height: 760,
          });
          authWindowId = created.id;
        } catch {
          if (finished || controller.signal.aborted) return;
          authTabId = (await extensionApi().tabs.create({ url })).id;
        }
      }
    } catch {
      cancelled = true;
      controller.abort();
    } finally {
      opening = false;
      if (finished || cancelled) closeLogin();
    }
  }

  try {
    showStatus(
      statusEl,
      t("optionsOAuthConnecting", [], "Verbinde mit deinem Server …"),
      false
    );
    const oauth = await signInWithOAuth(profileStub, {
      scopeLevel,
      signal: controller.signal,
      isWindowClosed: () => windowClosed,
      onCode: ({ userCode, url }) => {
        showStatus(
          statusEl,
          t("optionsOAuthConfirmTitle", [], "Bestätige die Anmeldung im Fenster deines Servers."),
          false,
          [
            t("optionsOAuthCodeLine", [userCode], `Code: ${userCode} (dort schon eingetragen)`),
            t(
              "optionsOAuthConfirmLine",
              [],
              "Melde dich an und bestätige. Das Fenster schließt sich danach von selbst."
            ),
          ]
        );
        addStatusButton(
          statusEl,
          t("optionsOAuthShowWindowBtn", [], "Anmeldefenster zeigen"),
          () => void openAuthWindow(url)
        );
        addStatusButton(statusEl, t("commonCancel", [], "Abbrechen"), cancelLogin);
        void openAuthWindow(url);
      },
    });
    closeLogin();
    if (cancelled) {
      await revokeOAuth({ ...profileStub, oauth });
      showStatus(statusEl, t("errOAuthCancelled", [], "Die Anmeldung wurde abgebrochen."), true);
      return null;
    }

    showStatus(
      statusEl,
      t("optionsOAuthChecking", [], "Anmeldung bestätigt, prüfe Zugriff …"),
      false
    );
    const candidate = { ...profileStub, authType: "oauth", oauth, username: "", password: "" };

    let result;
    try {
      result = await testConnection(candidate);
    } catch (err) {
      await revokeOAuth(candidate);
      throw err;
    }
    return { oauth, result };
  } catch (err) {
    showStatus(
      statusEl,
      err?.message || t("optionsOAuthFailed", [], "Anmeldung fehlgeschlagen."),
      true
    );
    if (err?.details === "invalid_scope" && scopeLevel === "settings+mail" && onWithoutLeakCheck) {
      const plainBtn = addStatusButton(
        statusEl,
        t("optionsLoginWithoutLeakBtn", [], "Ohne Leak-Check anmelden"),
        async () => {
          if (isBusy() || !plainBtn.isConnected) {
            return;
          }
          setBusy(true);
          plainBtn.disabled = true;
          try {
            await onWithoutLeakCheck();
          } catch (retryErr) {
            showStatus(
              statusEl,
              retryErr?.message || t("optionsOAuthFailed", [], "Anmeldung fehlgeschlagen."),
              true
            );
          } finally {
            setBusy(false);
          }
        }
      );
    }
    if (err?.code === "API_HOST_APPROVAL" && err.details && onRetryApproval) {
      const foreignOrigin = err.details;
      const host = hostOf(foreignOrigin);
      let retryBusy = false;
      const approveBtn = addStatusButton(
        statusEl,
        t("optionsAllowHostBtn", [host], `Zugriff auf ${host} erlauben`),
        async () => {
          if (retryBusy || isBusy() || !approveBtn.isConnected) {
            return;
          }
          retryBusy = true;
          setBusy(true);
          approveBtn.disabled = true;
          try {
            // First await of the click handler
            const granted = await requestHostAccess(foreignOrigin);
            if (!granted) {
              showStatus(
                statusEl,
                t(
                  "optionsAccessNeededLogin",
                  [host],
                  `Ohne Zugriff auf ${host} ist keine Anmeldung möglich.`
                ),
                true
              );
              return;
            }
            if (onApproveOrigin) {
              await onApproveOrigin(foreignOrigin);
            }
            await onRetryApproval();
          } catch (retryErr) {
            showStatus(
              statusEl,
              retryErr?.message || t("optionsOAuthFailed", [], "Anmeldung fehlgeschlagen."),
              true
            );
          } finally {
            retryBusy = false;
            setBusy(false);
            approveBtn.disabled = false;
          }
        }
      );
    }
    return null;
  } finally {
    closeLogin();
  }
}
