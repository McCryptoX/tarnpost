import { extensionApi } from "./constants.js";
/**
 * OAuth 2.0 sign-in against the user's own Stalwart server.
 *
 * Flow: device authorization grant (RFC 8628) for a public client. Tarnpost
 * opens the server's own confirmation page (code pre-filled); the user signs in
 * there and Tarnpost polls the token endpoint until it is confirmed. Stalwart
 * only accepts loopback or private-scheme redirect URIs for self-registered
 * apps, so a browser-extension redirect is not possible – the device flow needs
 * none. Tarnpost first tries a pre-registered public client (`tarnpost`) so
 * servers whose admin configured it show a verified application without the
 * "unverified" notice. If the server does not know `tarnpost` (`invalid_client`),
 * Tarnpost falls back to dynamic client registration (RFC 7591).
 *
 * Storage:
 * - client registration, endpoints and the refresh token: chrome.storage.local,
 *   inside the profile (never synced, never logged)
 * - the short-lived access token: chrome.storage.session (memory only, gone
 *   when the browser closes)
 *
 * Tokens are only ever sent to the configured server's own endpoints, or to a
 * host the user explicitly approved in the settings.
 */
import { OAUTH_ACCESS_KEY } from "./constants.js";
import { JmapError, fetchWithTimeout } from "./errors.js";
import { approvalError, checkServerUrl, hostOf } from "./host-access.js";
import { t } from "./i18n.js";
import { exclusive, generateProfileId, loadConfig, removeProfile, updateProfileOAuth } from "./storage.js";
import { normalizeBaseUrl } from "./url-utils.js";

export const SCOPE_MAIL = "urn:ietf:params:oauth:scope:mail";
export const SCOPE_SETTINGS = "urn:stalwart:oauth:scope:settings";
export const PREREGISTERED_CLIENT_ID = "tarnpost";
const SCOPE_OFFLINE = "offline_access";
// Refresh a little before the server's expiry, so a request never races it.
const EXPIRY_MARGIN_MS = 60 * 1000;
const DEFAULT_LIFETIME_S = 3600;
const networkMsg = () =>
  t(
    "errNetworkDefault",
    [],
    "Server nicht erreichbar. Bitte Internetverbindung und Server-URL prüfen."
  );

const appPwHint = () =>
  t(
    "errAppPasswordHint",
    [],
    "Du kannst stattdessen ein App-Passwort verwenden."
  );

const authWhat = () => t("errApiHostWhatAuth", [], "die Anmeldung");

// Required by the registration endpoint; never used, the device flow has no redirect.
const PLACEHOLDER_REDIRECT_URI = "http://127.0.0.1/tarnpost";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const MIN_POLL_INTERVAL_S = 1;

/* ---------------------------------------------------------------------
 * Small helpers
 * ------------------------------------------------------------------ */

/**
 * Runs `task` exclusively per profile across the popup, the settings page, the
 * leak check and the background worker, so a refresh token is never used twice
 * at the same time (servers may rotate it on use).
 */
function withProfileLock(profileId, task) {
  return exclusive(`tarnpost-oauth-${profileId}`, task);
}

async function readAccess(profileId) {
  const stored = await extensionApi().storage.session.get(OAUTH_ACCESS_KEY);
  return stored?.[OAUTH_ACCESS_KEY]?.[profileId] || null;
}

function writeAccess(profileId, entry) {
  return exclusive("tarnpost-access", async () => {
    const stored = await extensionApi().storage.session.get(OAUTH_ACCESS_KEY);
    const all = { ...(stored?.[OAUTH_ACCESS_KEY] || {}) };
    if (entry) all[profileId] = entry;
    else delete all[profileId];
    await extensionApi().storage.session.set({ [OAUTH_ACCESS_KEY]: all });
  });
}

function isUsableAccess(entry, profile, baseUrl) {
  return Boolean(
    entry &&
      typeof entry.token === "string" &&
      entry.token &&
      (entry.loginId || "") === (profile.oauth?.loginId || "") &&
      entry.baseUrl === baseUrl &&
      entry.clientId === profile.oauth?.clientId &&
      typeof entry.expiresAt === "number" &&
      entry.expiresAt - EXPIRY_MARGIN_MS > Date.now()
  );
}

async function assertAllowed(url, baseUrl, what, profileId = "") {
  const check = await checkServerUrl(url, baseUrl, profileId);
  if (check === "invalid") {
    throw new JmapError(
      t(
        "errOAuthInvalidEndpoint",
        [what],
        `Der Server meldet eine ungültige Adresse für ${what} (nur https erlaubt).`
      ),
      { code: "INVALID_RESPONSE" }
    );
  }
  if (check !== "ok") {
    throw approvalError(baseUrl, check, what);
  }
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------------------
 * Server metadata and client registration
 * ------------------------------------------------------------------ */

/**
 * Reads RFC 8414 metadata from <server>/.well-known/oauth-authorization-server
 * and checks that every endpoint Tarnpost will use is on an allowed host.
 */
export async function fetchServerMetadata(baseUrl, { profileId = "" } = {}) {
  const response = await fetchWithTimeout(
    `${baseUrl}/.well-known/oauth-authorization-server`,
    {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
    },
    networkMsg()
  );
  const meta = response.ok ? await readJson(response) : null;
  if (!meta || typeof meta.token_endpoint !== "string") {
    throw new JmapError(
      t(
        "errOAuthUnsupported",
        [hostOf(baseUrl), appPwHint()],
        `${hostOf(baseUrl)} bietet keine OAuth-Anmeldung an. ${appPwHint()}`
      ),
      { code: "OAUTH_UNSUPPORTED", status: response.status }
    );
  }
  if (typeof meta.device_authorization_endpoint !== "string") {
    throw new JmapError(
      t(
        "errOAuthNoDeviceFlow",
        [hostOf(baseUrl), appPwHint()],
        `${hostOf(baseUrl)} bietet keine Geräte-Anmeldung an. ${appPwHint()}`
      ),
      { code: "OAUTH_UNSUPPORTED" }
    );
  }
  await assertAllowed(meta.device_authorization_endpoint, baseUrl, authWhat(), profileId);
  await assertAllowed(meta.token_endpoint, baseUrl, authWhat(), profileId);
  if (typeof meta.registration_endpoint === "string") {
    await assertAllowed(meta.registration_endpoint, baseUrl, authWhat(), profileId);
  }
  const revocationEndpoint =
    typeof meta.revocation_endpoint === "string" &&
    (await checkServerUrl(meta.revocation_endpoint, baseUrl, profileId)) === "ok"
      ? meta.revocation_endpoint
      : "";

  return {
    issuer: typeof meta.issuer === "string" ? meta.issuer : "",
    deviceEndpoint: meta.device_authorization_endpoint,
    tokenEndpoint: meta.token_endpoint,
    registrationEndpoint:
      typeof meta.registration_endpoint === "string" ? meta.registration_endpoint : "",
    revocationEndpoint,
    scopesSupported: Array.isArray(meta.scopes_supported) ? meta.scopes_supported : null,
  };
}

function assertSettingsScopeSupported(meta, baseUrl) {
  if (meta.scopesSupported && !meta.scopesSupported.includes(SCOPE_SETTINGS)) {
    throw new JmapError(
      t(
        "errOAuthScopeUnsupported",
        [hostOf(baseUrl), SCOPE_SETTINGS, appPwHint()],
        `${hostOf(baseUrl)} unterstützt den benötigten OAuth-Bereich für Tarnadressen (${SCOPE_SETTINGS}) nicht. ${appPwHint()}`
      ),
      { code: "OAUTH_UNSUPPORTED" }
    );
  }
}

function chooseScope(scopeLevel) {
  const wanted =
    scopeLevel === "settings+mail"
      ? [SCOPE_OFFLINE, SCOPE_SETTINGS, SCOPE_MAIL]
      : [SCOPE_OFFLINE, SCOPE_SETTINGS];
  return wanted.join(" ");
}

async function registerClient(meta, baseUrl, scope) {
  if (!meta.registrationEndpoint) {
    throw new JmapError(
      t(
        "errOAuthNoRegistration",
        [hostOf(baseUrl), appPwHint()],
        `${hostOf(baseUrl)} erlaubt keine automatische Registrierung von Apps. ${appPwHint()}`
      ),
      { code: "OAUTH_UNSUPPORTED" }
    );
  }
  const body = {
    client_name: "Tarnpost",
    redirect_uris: [PLACEHOLDER_REDIRECT_URI],
    grant_types: ["authorization_code", "refresh_token", DEVICE_GRANT],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  if (scope) {
    body.scope = scope;
  }
  const response = await fetchWithTimeout(
    meta.registrationEndpoint,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      credentials: "omit",
      cache: "no-store",
      body: JSON.stringify(body),
    },
    networkMsg()
  );
  const data = await readJson(response);
  if (!response.ok || typeof data?.client_id !== "string" || !data.client_id) {
    const reason = data?.error_description || data?.error || "";
    const reasonSuffix = reason ? `: ${reason}` : "";
    throw new JmapError(
      t(
        "errOAuthRegistrationRejected",
        [hostOf(baseUrl), response.status, reasonSuffix, appPwHint()],
        `${hostOf(baseUrl)} hat die Registrierung von Tarnpost abgelehnt (HTTP ${response.status}${reasonSuffix}). ${appPwHint()}`
      ),
      { code: "OAUTH_UNSUPPORTED", status: response.status, details: data?.error || null }
    );
  }
  return { clientId: data.client_id, registeredScope: scope };
}

/* ---------------------------------------------------------------------
 * Token endpoint
 * ------------------------------------------------------------------ */

async function postToken(tokenEndpoint, params, signal) {
  const response = await fetchWithTimeout(
    tokenEndpoint,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      credentials: "omit",
      cache: "no-store",
      signal,
      body: new URLSearchParams(params).toString(),
    },
    networkMsg()
  );
  return { response, data: await readJson(response) };
}

function validateScope(tokens, level) {
  if (level !== "settings" && level !== "settings+mail") {
    throw new JmapError(
      t("errScopeOutdated", [], "Veralteter Zugriff: Diese Anmeldung nutzt noch alte Berechtigungen. Bitte in den Einstellungen neu anmelden – Tarnpost fragt danach nur die nötigen Rechte an."),
      { code: "AUTH_ERROR" }
    );
  }
  const granted = new Set((tokens.scope || "").trim().split(/\s+/).filter(Boolean));
  const mail = level === "settings+mail";
  // A missing scope means the request was granted unchanged. An explicit
  // response must grant the selected capabilities and no additional ones.
  if ((!mail && level !== "settings") ||
      (granted.size && (!granted.has(SCOPE_SETTINGS) || granted.has(SCOPE_MAIL) !== mail ||
        [...granted].some((s) => ![SCOPE_OFFLINE, SCOPE_SETTINGS, SCOPE_MAIL, "openid", "email", "profile"].includes(s))))) {
    throw new JmapError(t("errScopeChanged", [], "Die erteilten Zugriffsrechte passen nicht zur Auswahl. Bitte neu anmelden."), {
      code: "AUTH_ERROR",
    });
  }
}

function parseTokens(data) {
  if (
    !data ||
    typeof data.access_token !== "string" ||
    !data.access_token ||
    (data.token_type && String(data.token_type).toLowerCase() !== "bearer")
  ) {
    throw new JmapError(
      t(
        "errOAuthInvalidTokenResponse",
        [],
        "Ungültige Antwort des Servers bei der Anmeldung."
      ),
      { code: "INVALID_RESPONSE" }
    );
  }
  const lifetime =
    typeof data.expires_in === "number" && data.expires_in > 0
      ? data.expires_in
      : DEFAULT_LIFETIME_S;
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : "",
    scope: typeof data.scope === "string" ? data.scope : "",
    expiresAt: Date.now() + lifetime * 1000,
  };
}

function tokenError(response, data) {
  const error = data?.error || "";
  if (["invalid_grant", "invalid_client", "unauthorized_client"].includes(error)) {
    return new JmapError(
      t(
        "errOAuthExpired",
        [],
        "Die Anmeldung ist abgelaufen oder wurde widerrufen. Bitte in den Einstellungen neu anmelden."
      ),
      { code: "AUTH_ERROR", status: response.status, details: error }
    );
  }
  const errSuffix = error ? `, ${error}` : "";
  return new JmapError(
    t(
      "errOAuthNotConfirmed",
      [response.status, errSuffix],
      `Der Server hat die Anmeldung nicht bestätigt (HTTP ${response.status}${errSuffix}).`
    ),
    { code: "HTTP_ERROR", status: response.status, details: error || null }
  );
}

async function tokenRequest(tokenEndpoint, params) {
  const { response, data } = await postToken(tokenEndpoint, params);
  if (!response.ok) {
    throw tokenError(response, data);
  }
  return parseTokens(data);
}

function cancelledError() {
  return new JmapError(
    t("errOAuthCancelled", [], "Die Anmeldung wurde abgebrochen."),
    { code: "OAUTH_CANCELLED" }
  );
}

/**
 * Waits `ms`, or less if `signal` aborts. Resolves true when aborted.
 */
function waitOrAbort(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(false);
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve(true);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/* ---------------------------------------------------------------------
 * Public API
 * ------------------------------------------------------------------ */

async function requestDeviceAuthorization(deviceEndpoint, clientId, scope) {
  const deviceParams = { client_id: clientId };
  if (scope) {
    deviceParams.scope = scope;
  }
  const response = await fetchWithTimeout(
    deviceEndpoint,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      credentials: "omit",
      cache: "no-store",
      body: new URLSearchParams(deviceParams).toString(),
    },
    networkMsg()
  );
  return { response, data: await readJson(response) };
}

/**
 * Signs in with the device flow and returns the new OAuth state for the
 * profile. `onCode({ userCode, url })` is called as soon as the server issued a
 * code: the caller opens `url` (the server's own confirmation page, code
 * pre-filled) and shows the code. Polling stops at once when `signal` aborts.
 * When `isWindowClosed()` turns true, the next regular check is the last one:
 * the user may have confirmed right before closing the window. Short network
 * failures only slow the polling down (RFC 8628, section 3.5).
 *
 * The access token is already stored in chrome.storage.session; the caller
 * persists `oauth` in the profile once the connection is verified.
 *
 * Tries the pre-registered client `tarnpost` first; if the server answers
 * `invalid_client` (HTTP 401), falls back to dynamic registration (RFC 7591).
 *
 * scopeLevel "settings" asks only for masked-email/settings access (no mail
 * reading, no security, no full/admin). "settings+mail" additionally requests
 * mail access for the optional read-only leak check.
 */
export async function signInWithOAuth(profile, { scopeLevel = "settings", onCode, signal, isWindowClosed } = {}) {
  const normalizedLevel = scopeLevel === "settings+mail" ? "settings+mail" : "settings";
  const baseUrl = normalizeBaseUrl(profile.baseUrl);
  const meta = await fetchServerMetadata(baseUrl, { profileId: profile.id || "" });
  assertSettingsScopeSupported(meta, baseUrl);

  const scope = chooseScope(normalizedLevel);
  const previous = profile.oauth || {};
  const wantedRegScope = scope;

  let clientId = PREREGISTERED_CLIENT_ID;
  let clientKind = "preregistered";
  let registeredScope = "";
  let registrationEndpoint = "";

  let { response: deviceResponse, data: device } = await requestDeviceAuthorization(
    meta.deviceEndpoint,
    PREREGISTERED_CLIENT_ID,
    scope
  );

  if (!deviceResponse.ok) {
    const deviceError = device?.error || "";
    if (deviceError === "invalid_client" || (!deviceError && deviceResponse.status === 401)) {
      // Server has no pre-registered "tarnpost" client: fall back to RFC 7591.
      const reuseDynamic =
        previous.clientKind !== "preregistered" &&
        previous.clientId &&
        previous.clientId !== PREREGISTERED_CLIENT_ID &&
        previous.clientOrigin === baseUrl &&
        previous.registrationEndpoint === meta.registrationEndpoint &&
        previous.registeredScope === wantedRegScope;

      const dynamic = reuseDynamic
        ? { clientId: previous.clientId, registeredScope: previous.registeredScope }
        : await registerClient(meta, baseUrl, scope);

      clientId = dynamic.clientId;
      registeredScope = dynamic.registeredScope;
      registrationEndpoint = meta.registrationEndpoint;
      clientKind = "dynamic";

      ({ response: deviceResponse, data: device } = await requestDeviceAuthorization(
        meta.deviceEndpoint,
        clientId,
        scope
      ));
    } else if (deviceError === "invalid_scope") {
      throw new JmapError(
        t(
          "errOAuthInvalidScope",
          [],
          "Der auf dem Server angelegte OAuth-Client „tarnpost“ erlaubt den angeforderten Zugriff nicht (invalid_scope). Bitte in Stalwart unter OAuth Clients die Bereiche „settings“ (und für den Leak-Check „mail“) aktivieren."
        ),
        { code: "HTTP_ERROR", status: deviceResponse.status, details: "invalid_scope" }
      );
    } else if (deviceError === "unauthorized_client") {
      throw new JmapError(
        t(
          "errOAuthUnauthorizedClient",
          [],
          "Der auf dem Server angelegte OAuth-Client „tarnpost“ erlaubt die Geräte-Anmeldung nicht (unauthorized_client). Bitte in Stalwart unter OAuth Clients „deviceCode“ und „refreshToken“ aktivieren."
        ),
        { code: "HTTP_ERROR", status: deviceResponse.status, details: "unauthorized_client" }
      );
    }
  }

  if (
    !deviceResponse.ok ||
    typeof device?.device_code !== "string" ||
    typeof device.user_code !== "string" ||
    typeof device.verification_uri !== "string"
  ) {
    const devErrSuffix = device?.error ? `, ${device.error}` : "";
    throw new JmapError(
      t(
        "errOAuthDeviceStartFailed",
        [hostOf(baseUrl), deviceResponse.status, devErrSuffix],
        `${hostOf(baseUrl)} hat die Anmeldung nicht gestartet (HTTP ${deviceResponse.status}${devErrSuffix}).`
      ),
      { code: "HTTP_ERROR", status: deviceResponse.status, details: device?.error || null }
    );
  }
  const url =
    typeof device.verification_uri_complete === "string"
      ? device.verification_uri_complete
      : device.verification_uri;
  // Only open a page on the user's own (or approved) server.
  await assertAllowed(url, baseUrl, authWhat(), profile.id || "");

  onCode?.({ userCode: device.user_code, url });

  let intervalMs =
    Math.max(MIN_POLL_INTERVAL_S, Number(device.interval) || 5) * 1000;
  const lifetimeS = Number(device.expires_in) > 0 ? Number(device.expires_in) : 900;
  const deadline = Date.now() + lifetimeS * 1000;

  let tokens = null;
  while (!tokens) {
    // Window already closed: the one last check happens at once, not only
    // after a full poll interval.
    if (!isWindowClosed?.()) {
      const aborted = await waitOrAbort(intervalMs, signal);
      if (aborted) throw cancelledError();
    }
    const lastCheck = Boolean(isWindowClosed?.());
    const mayWait = () => !lastCheck && Date.now() <= deadline;
    let answer;
    try {
      answer = await postToken(meta.tokenEndpoint, {
        grant_type: DEVICE_GRANT,
        device_code: device.device_code,
        client_id: clientId,
      }, signal);
    } catch (err) {
      if (err?.code !== "NETWORK_ERROR" || !mayWait()) throw err;
      intervalMs += 5000;
      continue;
    }
    const { response, data } = answer;
    if (response.ok) {
      tokens = parseTokens(data);
      try {
        validateScope(tokens, normalizedLevel);
      } catch (err) {
        await revokeOnServer({ ...profile, baseUrl, oauth: {
          clientId, revocationEndpoint: meta.revocationEndpoint, refreshToken: tokens.refreshToken,
        } });
        throw err;
      }
      break;
    }
    const error = data?.error || "";
    if (error === "authorization_pending" || error === "slow_down") {
      if (signal?.aborted || lastCheck) {
        throw cancelledError();
      }
      if (Date.now() > deadline) {
        throw new JmapError(
          t("errOAuthCodeExpired", [], "Der Anmeldecode ist abgelaufen. Bitte erneut anmelden."),
          { code: "OAUTH_CANCELLED" }
        );
      }
      if (error === "slow_down") {
        intervalMs += 5000;
      }
      continue;
    }
    if (error === "access_denied") {
      throw new JmapError(
        t("errOAuthDenied", [], "Die Anmeldung wurde auf dem Server abgelehnt."),
        { code: "OAUTH_CANCELLED" }
      );
    }
    if (error === "expired_token") {
      throw new JmapError(
        t("errOAuthCodeExpired", [], "Der Anmeldecode ist abgelaufen. Bitte erneut anmelden."),
        { code: "OAUTH_CANCELLED" }
      );
    }
    if (response.status >= 500 && !error && mayWait()) {
      intervalMs += 5000;
      continue;
    }
    throw tokenError(response, data);
  }

  const oauth = {
    signedIn: true,
    loginId: generateProfileId(),
    clientId,
    clientKind,
    clientOrigin: baseUrl,
    registrationEndpoint,
    registeredScope,
    tokenEndpoint: meta.tokenEndpoint,
    revocationEndpoint: meta.revocationEndpoint,
    scope: tokens.scope || scope,
    scopeLevel: normalizedLevel,
    refreshToken: tokens.refreshToken,
  };
  await writeAccess(profile.accessId || profile.id, {
    loginId: oauth.loginId,
    token: tokens.accessToken,
    expiresAt: tokens.expiresAt,
    baseUrl,
    clientId,
  });
  return oauth;
}

function sameLogin(current, profile) {
  return current?.authType === "oauth" && current.oauth?.signedIn &&
    current.baseUrl === profile.baseUrl &&
    current.oauth.clientId === profile.oauth?.clientId &&
    (current.oauth.loginId || "") === (profile.oauth?.loginId || "");
}

/**
 * Returns a valid access token for an OAuth profile, refreshing it when it is
 * (about to be) expired. `forceRefresh` is used after the server rejected
 * `failedToken` with HTTP 401.
 */
export async function getAccessToken(profile, { forceRefresh = false, failedToken = null } = {}) {
  const baseUrl = normalizeBaseUrl(profile.baseUrl);
  const profileId = profile.accessId || profile.id;

  return withProfileLock(profileId, async () => {
    // Only the connection test of a pending login may run without a saved
    // profile. A stale page must not revive a removed or replaced login.
    const stored = profile.accessId ? null : (await loadConfig()).profiles[profileId];
    if (!profile.accessId && !sameLogin(stored, profile)) {
      throw new JmapError(t("errOAuthSessionExpired", [], "Die Anmeldung ist abgelaufen. Bitte in den Einstellungen neu anmelden."), { code: "AUTH_ERROR" });
    }
    const oauth = stored ? stored.oauth : profile.oauth;
    try {
      validateScope(oauth, oauth.scopeLevel);
    } catch (err) {
      await writeAccess(profileId, null);
      throw err;
    }
    const cached = await readAccess(profileId);
    if (
      isUsableAccess(cached, profile, baseUrl) &&
      (!forceRefresh || (failedToken && cached.token !== failedToken))
    ) {
      return cached.token;
    }

    if (!oauth?.refreshToken) {
      throw new JmapError(
        t(
          "errOAuthSessionExpired",
          [],
          "Die Anmeldung ist abgelaufen. Bitte in den Einstellungen neu anmelden."
        ),
        { code: "AUTH_ERROR" }
      );
    }
    await assertAllowed(oauth.tokenEndpoint, baseUrl, authWhat(), profile.id);

    let tokens;
    try {
      tokens = await tokenRequest(oauth.tokenEndpoint, {
        grant_type: "refresh_token",
        refresh_token: oauth.refreshToken,
        client_id: oauth.clientId,
      });
      validateScope(tokens, oauth.scopeLevel);
    } catch (err) {
      if (err?.code === "AUTH_ERROR") {
        await writeAccess(profileId, null);
        if (tokens) {
          await revokeOnServer({ ...profile, oauth: {
            ...oauth, refreshToken: tokens.refreshToken || oauth.refreshToken,
          } });
          if (stored) {
            await updateProfileOAuth(profileId, { signedIn: false, refreshToken: "" }, oauth.refreshToken);
          }
        } else if (stored && err.details === "invalid_grant") {
          // The server withdrew this login for good: show it as signed out.
          await updateProfileOAuth(profileId, { signedIn: false, refreshToken: "" }, oauth.refreshToken);
        }
      }
      throw err;
    }

    if (tokens.refreshToken && tokens.refreshToken !== oauth.refreshToken) {
      if (stored) {
        try {
          await updateProfileOAuth(profileId, { refreshToken: tokens.refreshToken }, oauth.refreshToken);
        } catch (err) {
          await revokeOnServer({ ...profile, oauth: { ...oauth, refreshToken: tokens.refreshToken } });
          throw err;
        }
      }
      if (profile.oauth) {
        profile.oauth.refreshToken = tokens.refreshToken;
      }
    }
    await writeAccess(profileId, {
      loginId: oauth.loginId || "",
      token: tokens.accessToken,
      expiresAt: tokens.expiresAt,
      baseUrl,
      clientId: oauth.clientId,
    });
    return tokens.accessToken;
  });
}

/**
 * Signs out: revokes the refresh token on the server (best effort) and forgets
 * the access token. The caller updates the stored profile.
 */
export async function revokeOAuth(profile, { keepAccessToken = false } = {}) {
  if (!profile?.id) return;
  const key = profile.accessId || profile.id;
  return withProfileLock(key, async () => {
    // Another tab may have rotated the token since the settings page opened.
    // Never revoke the replacement login when retiring a previous one.
    const current = profile.accessId ? null : (await loadConfig()).profiles[profile.id];
    const target = sameLogin(current, profile) ? current : profile;
    if (!keepAccessToken) {
      const cached = await readAccess(key);
      if (cached && (cached.loginId || "") === (target.oauth?.loginId || "")) {
        await writeAccess(key, null);
      }
    }
    await revokeOnServer(target);
  });
}

// Detach exactly the login removed under the storage lock. A stale card
// cannot accidentally retire an earlier session and leave the current one.
export function removeAccount(profileId) {
  return withProfileLock(profileId, async () => {
    const { config, removed } = await removeProfile(profileId, { returnRemoved: true });
    await writeAccess(profileId, null);
    if (removed?.oauth) await revokeOnServer(removed);
    return config;
  });
}

async function revokeOnServer(profile) {
  const oauth = profile.oauth;
  if (!oauth?.refreshToken || !oauth.revocationEndpoint) {
    return;
  }
  try {
    const baseUrl = normalizeBaseUrl(profile.baseUrl);
    if ((await checkServerUrl(oauth.revocationEndpoint, baseUrl, profile.id || "")) !== "ok") {
      return;
    }
    await fetchWithTimeout(
      oauth.revocationEndpoint,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        credentials: "omit",
        cache: "no-store",
        body: new URLSearchParams({
          token: oauth.refreshToken,
          token_type_hint: "refresh_token",
          client_id: oauth.clientId,
        }).toString(),
      },
      networkMsg()
    );
  } catch {
    // Revocation is best effort; the token is forgotten locally either way.
  }
}

/**
 * Moves a cached session access token from `fromProfileId` to `toProfileId`
 * (used when adding a duplicate account updates the existing profile).
 */
export async function moveAccessToken(fromProfileId, toProfileId) {
  if (!fromProfileId || !toProfileId || fromProfileId === toProfileId) {
    return;
  }
  await withProfileLock(toProfileId, async () => {
    const entry = await readAccess(fromProfileId);
    const target = (await loadConfig()).profiles[toProfileId];
    const current = await readAccess(toProfileId);
    if (entry && target?.authType === "oauth" && target.oauth?.signedIn &&
        entry.loginId === target.oauth.loginId &&
        !isUsableAccess(current, target, target.baseUrl)) {
      await writeAccess(toProfileId, entry);
    }
    await writeAccess(fromProfileId, null);
  });
}

/**
 * Forgets the cached access token of a profile (e.g. when the server changes).
 */
export async function forgetAccessToken(profileId) {
  await writeAccess(profileId, null);
}
