import {
  beginWrite,
  dropAccount,
  dropSession,
  endWrite,
  readSession,
  startListRead,
  storeList,
  storeSession,
} from "./address-cache.js";
import {
  JMAP_CORE_CAPABILITY,
  JMAP_MAIL_CAPABILITY,
  STALWART_JMAP_CAPABILITY,
} from "./constants.js";
import { JmapError, fetchWithTimeout } from "./errors.js";
import { approvalError, checkServerUrl, hasHostAccess } from "./host-access.js";
import { t } from "./i18n.js";
import { loadConfig } from "./storage.js";
import { getAccessToken } from "./oauth.js";
import { normalizeBaseUrl } from "./url-utils.js";

const DEFAULT_MAX_OBJECTS_IN_GET = 500;
const QUERY_PAGE_SIZE = 500;
const MAX_MASKED_ADDRESSES = 10000;
const pendingPassword = Symbol("pendingPassword");
// Sessions discovered by this context just now, not taken from the cache.
const freshSessions = new WeakSet();

export { JmapError, hasHostAccess };

/**
 * UTF-8 safe HTTP Basic Auth encoder so German umlauts and non-ASCII characters work reliably.
 */
export function encodeBasicAuth(username, password) {
  const raw = `${username}:${password}`;
  const bytes = new TextEncoder().encode(raw);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return `Basic ${btoa(binary)}`;
}

async function assertHostAccess(baseUrl) {
  if (!(await hasHostAccess(baseUrl))) {
    const host = new URL(baseUrl).host;
    throw new JmapError(
      t(
        "errHostPermissionMissing",
        [host],
        `Tarnpost hat noch keinen Zugriff auf ${host}. Bitte in den Einstellungen „Zugriff erlauben“ klicken.`
      ),
      { code: "HOST_PERMISSION_ERROR", details: baseUrl }
    );
  }
}

async function checkApiUrl(apiUrl, baseUrl, profileId = "") {
  return checkServerUrl(apiUrl, baseUrl, profileId);
}

function apiApprovalError(baseUrl, apiOrigin) {
  return approvalError(baseUrl, apiOrigin);
}

// Logins that are only being tested never touch the shared cache.
function isSavedLogin(profile) {
  return !profile[pendingPassword] && !profile.accessId;
}

async function forgetSession(profile) {
  if (isSavedLogin(profile)) {
    await dropSession(profile);
  }
}

async function forgetAccount(profile) {
  if (isSavedLogin(profile)) {
    await dropAccount(profile.id);
  }
}

function validateAndNormalizeProfile(profile) {
  if (!profile) {
    throw new JmapError(
      t("errNoProfileSelected", [], "Kein Kontoprofil ausgewählt."),
      { code: "CONFIG_ERROR" }
    );
  }

  let baseUrl;
  try {
    baseUrl = normalizeBaseUrl(profile.baseUrl);
  } catch (err) {
    throw new JmapError(err.message, { code: "CONFIG_ERROR" });
  }

  if (profile.authType === "oauth") {
    if (!profile.oauth?.signedIn || !profile.oauth.clientId) {
      throw new JmapError(
        t(
          "errNotSignedIn",
          [],
          "Nicht angemeldet. Bitte in den Einstellungen bei deinem Server anmelden."
        ),
        { code: "CONFIG_ERROR" }
      );
    }
    // Before the first session the username is not known yet.
    const username = String(profile.username ?? "").trim() || `oauth:${profile.id}`;
    return { baseUrl, username, password: "", authType: "oauth" };
  }

  const username = String(profile.username ?? "").trim();
  const password = String(profile.password ?? "");

  if (!username || !password) {
    throw new JmapError(
      t(
        "errIncompleteCredentials",
        [],
        "Zugangsdaten unvollständig. Bitte in den Einstellungen anmelden oder ein App-Passwort hinterlegen."
      ),
      { code: "CONFIG_ERROR" }
    );
  }

  return { baseUrl, username, password, authType: "password" };
}

function authFailedMessage(authType) {
  return authType === "oauth"
    ? t(
        "errAuthFailedOAuth",
        [],
        "Die Anmeldung wurde vom Server nicht akzeptiert. Bitte in den Einstellungen neu anmelden."
      )
    : t(
        "errAuthFailedPassword",
        [],
        "Anmeldung fehlgeschlagen oder Sitzung abgelaufen. Bitte Benutzername und Passwort in den Einstellungen prüfen."
      );
}

/**
 * fetch() with the profile's credentials: HTTP Basic for passwords, a Bearer
 * token for OAuth. An OAuth token the server rejects (401) is refreshed once
 * and the request retried.
 */
async function authorizedFetch(profile, auth, url, init, networkMessage) {
  const send = (authorization) =>
    fetchWithTimeout(
      url,
      { ...init, headers: { ...init.headers, Authorization: authorization } },
      networkMessage
    );

  if (auth.authType !== "oauth") {
    if (!profile[pendingPassword]) {
      const current = (await loadConfig()).profiles[profile.id];
      if (current?.authType !== "password" || current.baseUrl !== auth.baseUrl ||
          current.username !== auth.username || current.password !== auth.password) {
        throw new JmapError(t("errLoginChanged", [], "Die Anmeldung hat sich geändert. Bitte neu laden."), { code: "AUTH_ERROR" });
      }
    }
    return send(encodeBasicAuth(auth.username, auth.password));
  }
  const accessToken = async (options) => {
    try {
      return await getAccessToken(profile, options);
    } catch (err) {
      // The refresh token was refused: the login is gone.
      if (err?.code === "AUTH_ERROR") await forgetAccount(profile);
      if (err instanceof JmapError) err.notSent = true;
      throw err;
    }
  };
  const token = await accessToken();
  const response = await send(`Bearer ${token}`);
  let anonymous = false;
  if (response.ok && init.method === "GET") {
    const data = await (response.clone?.() || response).json().catch(() => null);
    anonymous = data?.username === "" && isRecord(data.accounts) && !Object.keys(data.accounts).length;
  }
  if (response.status !== 401 && !anonymous) {
    return response;
  }
  const fresh = await accessToken({ forceRefresh: true, failedToken: token });
  return send(`Bearer ${fresh}`);
}

async function parseProblemMessage(response) {
  const contentType = (response.headers?.get?.("content-type") || "").toLowerCase();
  try {
    const text = await response.text();
    if (!text) {
      return null;
    }
    if (contentType.includes("json") || text.trim().startsWith("{")) {
      const parsed = JSON.parse(text);
      return parsed.detail || parsed.title || parsed.description || null;
    }
    return text.slice(0, 200).trim() || null;
  } catch {
    return null;
  }
}

function supports(data, id, capability) {
  const account = data.accounts?.[id];
  return Boolean(account && Object.hasOwn(account.accountCapabilities || {}, capability));
}

function resolveAccountId(data) {
  const primary = data.primaryAccounts?.[STALWART_JMAP_CAPABILITY];
  if (primary && Object.hasOwn(data.accounts || {}, primary)) return primary;
  const ids = Object.keys(data.accounts || {});
  const capable = ids.filter((id) => supports(data, id, STALWART_JMAP_CAPABILITY));
  const personal = capable.filter((id) => data.accounts[id].isPersonal);
  const primaryMail = data.primaryAccounts?.[JMAP_MAIL_CAPABILITY];
  if (personal.includes(primaryMail)) return primaryMail;
  if (personal.length === 1) return personal[0];
  if (capable.length === 1) return capable[0];
  if (ids.length) {
    throw new JmapError(
      t("errAmbiguousAccount", [], "Mehrere Konten kommen für Tarnadressen infrage, aber keines ist eindeutig zugeordnet. Bitte in Stalwart ein Hauptkonto festlegen."),
      { code: "AMBIGUOUS_ACCOUNT" }
    );
  }
  return null;
}

function resolveMailAccountId(data, accountId) {
  const primary = data.primaryAccounts?.[JMAP_MAIL_CAPABILITY];
  if (primary && Object.hasOwn(data.accounts || {}, primary)) return primary;
  if (supports(data, accountId, JMAP_MAIL_CAPABILITY)) return accountId;
  const personal = Object.keys(data.accounts || {}).filter((id) =>
    data.accounts[id]?.isPersonal && supports(data, id, JMAP_MAIL_CAPABILITY)
  );
  return personal.length === 1 ? personal[0] : null;
}

function translateMethodError(errObj) {
  const type = errObj?.type || "unknown";
  const serverDesc = errObj?.description ? ` (${errObj.description})` : "";

  switch (type) {
    case "accountNotFound":
      return t("jmapMissing", [serverDesc], "Das E-Mail-Konto wurde vom Server nicht gefunden$1.");
    case "accountReadOnly":
      return t("jmapReadOnly", [serverDesc], "Das Konto ist schreibgeschützt$1.");
    case "accountNotSupportedByMethod":
      return t("jmapUnsupported", [serverDesc], "Dieses Konto unterstützt Tarnadressen nicht$1.");
    case "forbidden":
      return t("jmapForbidden", [serverDesc], "Aktion nicht erlaubt. Bitte Berechtigungen des Kontos prüfen$1.");
    case "invalidArguments":
      return t("jmapArguments", [serverDesc], "Ungültige Anfrageparameter$1.");
    case "unknownMethod":
      return t("jmapMethod", [serverDesc], "Der Server unterstützt diese Tarnadressen-Methode nicht$1.");
    case "unknownCapability":
      return t("jmapCapability", [serverDesc], "Der Server unterstützt die benötigte Funktion urn:stalwart:jmap nicht$1.");
    case "requestTooLarge":
      return t("jmapLarge", [serverDesc], "Die Anfrage war für den Server zu groß$1.");
    case "serverFail":
      return t("jmapFail", [serverDesc], "Interner Serverfehler bei der Verarbeitung$1.");
    case "serverUnavailable":
      return t("jmapUnavailable", [serverDesc], "Der Mailserver ist vorübergehend nicht erreichbar. Bitte später erneut versuchen$1.");
    case "cannotCalculateChanges":
      return t("jmapChanges", [serverDesc], "Änderungen konnten vom Server nicht berechnet werden$1.");
    default:
      return t("jmapGeneric", [type, serverDesc], "JMAP-Fehler ($1)$2.");
  }
}

function translateSetError(errObj, actionLabel) {
  const type = errObj?.type || "unknown";
  const props =
    Array.isArray(errObj?.properties) && errObj.properties.length > 0
      ? t("jmapPropList", [errObj.properties.join(", ")], " [Felder: $1]")
      : "";
  const serverDesc = errObj?.description ? ` (${errObj.description})` : "";

  switch (type) {
    case "overQuota":
      return t("jmapQuota", [], "Kontingent erreicht: Die maximale Anzahl an Tarnadressen ist ausgeschöpft. Deaktivierte Adressen zählen weiter – lösche nicht mehr benötigte Adressen.");
    case "forbidden":
      return t("jmapSetForbidden", [props, serverDesc], "Aktion nicht erlaubt (fehlende Berechtigung oder ungültige Domain)$1$2.");
    case "invalidProperties":
      if (Array.isArray(errObj?.properties) && errObj.properties.includes("emailPrefix")) {
        return t("jmapPrefix", [serverDesc], "Das Adress-Präfix wurde vom Server abgelehnt. Erlaubt sind a–z, 0–9 und _ (höchstens 64 Zeichen, nicht mit _ beginnend)$1.");
      }
      if (Array.isArray(errObj?.properties) && errObj.properties.includes("expiresAt")) {
        return t("jmapExpiry", [serverDesc], "Das Ablaufdatum wurde vom Server abgelehnt$1.");
      }
      return t("jmapFields", [props, serverDesc], "Ungültige Eingabewerte$1$2.");
    case "notFound":
      return t("jmapNotFound", [serverDesc], "Die Tarnadresse wurde auf dem Server nicht gefunden$1.");
    case "accountReadOnly":
      return t("jmapReadOnly", [serverDesc], "Das Konto ist schreibgeschützt$1.");
    case "singleton":
      return t("jmapSingleton", [serverDesc], "Diese Aktion wird vom Server für dieses Objekt nicht unterstützt$1.");
    default:
      return t("jmapSetFailed", [actionLabel, type, props, serverDesc], "$1 fehlgeschlagen ($2)$3$4.");
  }
}

function normalizeMaskedEmail(raw, fallback = {}) {
  const merged = { ...fallback, ...raw };
  return {
    id: String(merged.id ?? ""),
    email: String(merged.email ?? ""),
    enable: merged.enable !== false,
    description:
      typeof merged.description === "string" ? merged.description : "",
    forDomain: typeof merged.forDomain === "string" ? merged.forDomain : "",
    url: typeof merged.url === "string" ? merged.url : "",
    createdAt: typeof merged.createdAt === "string" ? merged.createdAt : "",
    createdBy: typeof merged.createdBy === "string" ? merged.createdBy : "",
    expiresAt: typeof merged.expiresAt === "string" ? merged.expiresAt : "",
  };
}

function compareMaskedEmailsNewestFirst(a, b) {
  const timeA = a.createdAt ? Date.parse(a.createdAt) : NaN;
  const timeB = b.createdAt ? Date.parse(b.createdAt) : NaN;
  const validA = !Number.isNaN(timeA);
  const validB = !Number.isNaN(timeB);

  if (validA && validB && timeA !== timeB) {
    return timeB - timeA;
  }
  if (validA !== validB) {
    return validA ? -1 : 1;
  }
  return b.id.localeCompare(a.id, "en", { numeric: true });
}

/**
 * Performs JMAP session discovery via GET <baseUrl>/.well-known/jmap.
 * Treats both HTTP 401/403 and unauthenticated 200 OK responses (empty username/accounts)
 * as AUTH_ERROR, matching Stalwart v1.0.0 behavior.
 */
export async function discoverSession(profile, { forceRefresh = false } = {}) {
  const auth = validateAndNormalizeProfile(profile);
  const { baseUrl } = auth;
  await assertHostAccess(baseUrl);

  if (!forceRefresh && isSavedLogin(profile)) {
    // callJmap checks the cached apiUrl again before every use.
    const cached = await readSession(profile);
    if (cached) {
      return cached;
    }
  }

  const response = await authorizedFetch(
    profile,
    auth,
    `${baseUrl}/.well-known/jmap`,
    {
      method: "GET",
      headers: {
        Accept: "application/json",
      },
      credentials: "omit",
      cache: "no-store",
    },
    t(
      "errNetworkDefault",
      [],
      "Server nicht erreichbar. Bitte Internetverbindung und Server-URL prüfen."
    )
  );

  if (response.status === 401 || response.status === 403) {
    await forgetAccount(profile);
    throw new JmapError(authFailedMessage(auth.authType), {
      code: "AUTH_ERROR",
      status: response.status,
    });
  }

  if (!response.ok) {
    const problem = await parseProblemMessage(response);
    const suffix = problem ? `: ${problem}` : ".";
    throw new JmapError(
      t(
        "errSessionHttp",
        [response.status, suffix],
        `Serverfehler beim Abrufen der JMAP-Sitzung (HTTP ${response.status})${suffix}`
      ),
      { code: "HTTP_ERROR", status: response.status, details: problem }
    );
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw new JmapError(
      t(
        "errSessionInvalidJson",
        [],
        "Die Server-Antwort bei der Sitzungserkennung war kein gültiges JSON."
      ),
      { code: "INVALID_RESPONSE", status: response.status }
    );
  }

  if (!data || typeof data !== "object" || typeof data.apiUrl !== "string" || !data.apiUrl) {
    throw new JmapError(
      t(
        "errSessionNoApiUrl",
        [],
        "Ungültige JMAP-Sitzungsantwort: Das Feld apiUrl fehlt."
      ),
      { code: "INVALID_RESPONSE" }
    );
  }

  const apiCheck = await checkApiUrl(data.apiUrl, baseUrl, profile.id || "");
  if (apiCheck === "invalid") {
    throw new JmapError(
      t(
        "errSessionApiNotHttps",
        [],
        "Ungültige JMAP-Sitzungsantwort: Die JMAP-Adresse (apiUrl) ist keine HTTPS-Adresse."
      ),
      { code: "INVALID_RESPONSE" }
    );
  }
  if (apiCheck !== "ok") {
    throw apiApprovalError(baseUrl, apiCheck);
  }

  const accountKeys =
    data.accounts && typeof data.accounts === "object"
      ? Object.keys(data.accounts)
      : [];
  if (!data.username || accountKeys.length === 0) {
    await forgetAccount(profile);
    throw new JmapError(authFailedMessage(auth.authType), {
      code: "AUTH_ERROR",
      status: response.status,
    });
  }

  const accountId = resolveAccountId(data);
  if (!accountId) {
    throw new JmapError(
      t(
        "errNoAccountReturned",
        [],
        "Anmeldung fehlgeschlagen: Es wurde kein E-Mail-Konto zurückgegeben."
      ),
      { code: "AUTH_ERROR", status: response.status }
    );
  }

  const coreCaps = data.capabilities?.[JMAP_CORE_CAPABILITY] || {};
  const maxObjectsInGet =
    Number.isSafeInteger(coreCaps.maxObjectsInGet) && coreCaps.maxObjectsInGet > 0
      ? coreCaps.maxObjectsInGet
      : DEFAULT_MAX_OBJECTS_IN_GET;
  const maxCallsInRequest =
    typeof coreCaps.maxCallsInRequest === "number" && coreCaps.maxCallsInRequest > 0
      ? coreCaps.maxCallsInRequest
      : 16;

  const session = {
    username: data.username,
    accountId,
    accountName: data.accounts?.[accountId]?.name || data.username,
    apiUrl: data.apiUrl,
    maxObjectsInGet,
    maxCallsInRequest,
    hasStalwartCapability: true,
    mailAccountId: resolveMailAccountId(data, accountId),
    state: typeof data.state === "string" ? data.state : "",
  };

  freshSessions.add(session);
  if (isSavedLogin(profile)) {
    await storeSession(profile, session);
  }
  return session;
}

/**
 * RFC 8620: every answer names the current session state. If it moved on, the
 * cached session is dropped and discovered again before the next action.
 * Should a server name another state right after discovery, that one counts.
 */
async function checkSessionState(profile, session, state) {
  if (typeof state !== "string" || !state || !session.state || state === session.state) {
    return;
  }
  if (!freshSessions.has(session)) {
    await forgetSession(profile);
    return;
  }
  session.state = state;
  if (isSavedLogin(profile)) {
    await storeSession(profile, session);
  }
}

// The server refused the request as a whole because of outdated session data.
function isOutdatedSession(err) {
  return err instanceof JmapError &&
    ((err.code === "JMAP_METHOD_ERROR" &&
      ["accountNotFound", "unknownCapability", "requestTooLarge"].includes(err.jmapType)) ||
      (err.code === "HTTP_ERROR" && [404, 405, 410].includes(err.status)));
}

/**
 * Runs `task` with the session. A cached session that turns out to be outdated
 * is discovered again once; nothing was executed on the server in that case.
 */
async function withSession(profile, task) {
  const session = await discoverSession(profile);
  try {
    return await task(session);
  } catch (err) {
    if (freshSessions.has(session) || !isOutdatedSession(err)) {
      throw err;
    }
    return task(await discoverSession(profile, { forceRefresh: true }));
  }
}

// The request may have been executed although no usable answer arrived.
function isUnclearOutcome(err) {
  if (!(err instanceof JmapError)) return true;
  return !err.notSent && (["NETWORK_ERROR", "INVALID_RESPONSE"].includes(err.code) ||
    (err.code === "HTTP_ERROR" && err.status >= 500));
}

/** Runs one change on the server and applies it to the shared address list. */
function writeMasked(profile, task, apply) {
  return withSession(profile, async (session) => {
    const write = await beginWrite(profile);
    let result;
    try {
      result = await task(session);
    } catch (err) {
      if (isUnclearOutcome(err)) {
        err.outcomeUnknown = true;
      } else {
        await endWrite(profile, write);
      }
      throw err;
    }
    await endWrite(profile, write, (items) => apply(items, result));
    return result;
  });
}

function mergeById(items, change) {
  return items.map((item) => (item.id === change.id ? { ...item, ...change } : item));
}

/**
 * Executes a JMAP method call batch against session.apiUrl. A failed call is
 * thrown, except for the call ids in `optional`: the others were executed.
 */
async function callJmap(
  profile,
  session,
  methodCalls,
  { using = [JMAP_CORE_CAPABILITY, STALWART_JMAP_CAPABILITY], optional = [] } = {}
) {
  const auth = validateAndNormalizeProfile(profile);
  const { baseUrl } = auth;

  await assertHostAccess(baseUrl);
  const apiCheck = await checkApiUrl(session.apiUrl, baseUrl, profile.id || "");
  if (apiCheck !== "ok") {
    await forgetSession(profile);
    throw apiCheck === "invalid"
      ? new JmapError(
          t("errInvalidApiUrl", [], "Die JMAP-Adresse des Servers ist ungültig."),
          { code: "INVALID_RESPONSE" }
        )
      : apiApprovalError(baseUrl, apiCheck);
  }

  let response;
  try {
    response = await authorizedFetch(
      profile,
      auth,
      session.apiUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        credentials: "omit",
        cache: "no-store",
        body: JSON.stringify({
          using,
          methodCalls,
        }),
      },
      t(
        "errNetworkJmap",
        [],
        "Verbindung zum Mailserver fehlgeschlagen. Bitte Internetverbindung prüfen."
      )
    );
  } catch (err) {
    // The server may have moved to another address meanwhile.
    if (err?.code === "NETWORK_ERROR") await forgetSession(profile);
    throw err;
  }

  if (response.status === 401 || response.status === 403) {
    await forgetAccount(profile);
    throw new JmapError(authFailedMessage(auth.authType), {
      code: "AUTH_ERROR",
      status: response.status,
    });
  }

  if (!response.ok) {
    const problem = await parseProblemMessage(response);
    throw new JmapError(
      t("jmapHttp", [response.status, problem ? `: ${problem}` : "."], "JMAP-Anfrage fehlgeschlagen (HTTP $1)$2"),
      { code: "HTTP_ERROR", status: response.status, details: problem }
    );
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new JmapError(
      t("jmapJson", [], "Die Antwort des Mailservers war kein gültiges JSON."),
      { code: "INVALID_RESPONSE", status: response.status }
    );
  }

  if (!payload || !Array.isArray(payload.methodResponses)) {
    throw new JmapError(
      t("jmapResponses", [], "Ungültige JMAP-Antwort: methodResponses fehlt."),
      { code: "INVALID_RESPONSE" }
    );
  }

  await checkSessionState(profile, session, payload.sessionState);

  for (const entry of payload.methodResponses) {
    if (Array.isArray(entry) && entry[0] === "error" && !optional.includes(entry[2])) {
      const errObj = entry[1] || {};
      if (["accountNotFound", "unknownCapability"].includes(errObj.type)) {
        // The cached session (accountId) may be stale; rediscover next time.
        await forgetSession(profile);
      }
      throw new JmapError(translateMethodError(errObj), {
        code: "JMAP_METHOD_ERROR",
        jmapType: errObj.type || null,
        details: errObj.description || null,
      });
    }
  }

  return payload.methodResponses;
}

function invalidResult() {
  return new JmapError(
    t("jmapInvalidResult", [], "Die Serverantwort ist unvollständig oder widersprüchlich. Bitte neu laden und den Stand prüfen."),
    { code: "INVALID_RESPONSE" }
  );
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function findMethodResponse(methodResponses, expectedName, expectedCallId) {
  const match = methodResponses.find(
    (entry) =>
      Array.isArray(entry) &&
      entry[0] === expectedName &&
      entry[2] === expectedCallId
  );
  if (!match) {
    throw new JmapError(
      t("jmapResponse", [expectedName], "Unerwartete Serverantwort. $1 fehlt."),
      { code: "INVALID_RESPONSE" }
    );
  }
  const result = match[1];
  if (!isRecord(result)) throw invalidResult();
  if (expectedName.endsWith("/query") && !Array.isArray(result.ids)) throw invalidResult();
  if (expectedName.endsWith("/get") && !Array.isArray(result.list)) throw invalidResult();
  return result;
}

function requireUpdated(result, id) {
  // RFC 8620: null is a successful update with no server-side changes.
  if (!isRecord(result.updated) || !Object.hasOwn(result.updated, id) ||
      (result.updated[id] !== null && !isRecord(result.updated[id]))) {
    throw invalidResult();
  }
}

/**
 * Forces fresh session discovery to verify server connectivity, credentials, and capability.
 */
export async function testPendingPassword(profile) {
  return testConnection({ ...profile, authType: "password", [pendingPassword]: true });
}

export async function testConnection(profile) {
  let session;
  try {
    session = await discoverSession(profile, { forceRefresh: true });
    // Also read one address: a token with too narrow a scope may see the
    // session but not the masked-email API.
    const responses = await callJmap(profile, session, [
      [
        "x:MaskedEmail/query",
        { accountId: session.accountId, filter: { accountId: session.accountId }, position: 0, limit: 1 },
        "t1",
      ],
    ]);
    findMethodResponse(responses, "x:MaskedEmail/query", "t1");
  } catch (err) {
    const denied =
      err?.code === "CAPABILITY_MISSING" ||
      (err?.code === "AUTH_ERROR" && err.status === 403) ||
      (err?.code === "JMAP_METHOD_ERROR" &&
        ["forbidden", "unknownMethod", "unknownCapability", "accountNotSupportedByMethod"].includes(
          err.jmapType
        ));
    if (denied) {
      throw new JmapError(
        profile?.authType === "oauth"
          ? t("jmapDenied", [], "Angemeldet, aber der Server gibt mit dieser Anmeldung keinen Zugriff auf die Tarnadressen.")
          : t("jmapDeniedAccount", [], "Dieses Konto darf die Tarnadressen-Funktion von Stalwart nicht nutzen."),
        { code: "MASKED_EMAIL_FORBIDDEN", details: err.message }
      );
    }
    throw err;
  }
  return {
    username: session.username,
    accountId: session.accountId,
    accountName: session.accountName,
    apiUrl: session.apiUrl,
    maxObjectsInGet: session.maxObjectsInGet,
    hasStalwartCapability: session.hasStalwartCapability,
    mailAccess: Boolean(session.mailAccountId) &&
      (profile.authType !== "oauth" || profile.oauth?.scopeLevel === "settings+mail"),
  };
}

/**
 * Lists all masked email addresses for the account by batching x:MaskedEmail/query
 * and x:MaskedEmail/get with an RFC 8620 result reference (#ids) per page.
 * Accounts with <= 500 addresses complete in a single HTTP round-trip.
 */
export async function listMaskedEmails(profile, { allowIncomplete = false } = {}) {
  const read = await startListRead(profile);
  const result = await withSession(profile, (session) =>
    readMaskedPages(profile, session, true, allowIncomplete));
  // "outdated": an address changed while loading, the answer may miss that.
  const cache = result.complete ? await storeList(profile, result.items, read) : "incomplete";
  return { ...result, cache };
}

async function readMaskedPages(profile, session, retry, allowIncomplete = false) {
  const pageSize = Math.min(
    session.maxObjectsInGet || DEFAULT_MAX_OBJECTS_IN_GET,
    QUERY_PAGE_SIZE
  );
  const items = [];
  const seenIds = new Set();
  let position = 0;

  let stalled = false;
  let missing = false;
  let previousTotal;
  let previousState;
  while (position < MAX_MASKED_ADDRESSES) {
    const responses = await callJmap(profile, session, [
      [
        "x:MaskedEmail/query",
        {
          accountId: session.accountId,
          filter: { accountId: session.accountId },
          position,
          limit: pageSize,
          calculateTotal: true,
        },
        "q1",
      ],
      [
        "x:MaskedEmail/get",
        {
          accountId: session.accountId,
          "#ids": {
            resultOf: "q1",
            name: "x:MaskedEmail/query",
            path: "/ids",
          },
        },
        "g1",
      ],
    ]);

    const queryResult = findMethodResponse(responses, "x:MaskedEmail/query", "q1");
    const getResult = findMethodResponse(responses, "x:MaskedEmail/get", "g1");
    const { ids } = queryResult;
    const { list } = getResult;
    const notFound = getResult.notFound ?? [];
    if (!Array.isArray(notFound)) throw invalidResult();
    const requested = new Set(ids);
    const accounted = new Set([...list.map((row) => row?.id), ...notFound]);
    missing ||= notFound.length > 0;
    if (ids.some((id) => !accounted.has(id)) || list.some((row) => !requested.has(row?.id))) {
      throw invalidResult();
    }
    const before = items.length;

    for (const raw of list) {
      if (!raw?.id || typeof raw.email !== "string" || !raw.email) throw invalidResult();
      const item = normalizeMaskedEmail(raw);
      // Changes between two pages can shift positions; never list an address twice.
      if (!seenIds.has(item.id)) {
        seenIds.add(item.id);
        items.push(item);
      }
    }

    position += ids.length;
    const total =
      typeof queryResult.total === "number" ? queryResult.total : null;
    if ((total !== null && previousTotal !== undefined && total !== previousTotal) ||
        (queryResult.queryState != null && previousState !== undefined && queryResult.queryState !== previousState)) {
      if (retry) return readMaskedPages(profile, session, false, allowIncomplete);
      if (allowIncomplete) {
        items.sort(compareMaskedEmailsNewestFirst);
        return { items, session, complete: false };
      }
      throw invalidResult();
    }
    if (total !== null) previousTotal = total;
    if (queryResult.queryState != null) previousState = queryResult.queryState;
    // The server may return fewer ids than requested even if more exist,
    // so trust `total` when it is known; only stop early without it.
    const noProgress = ids.length > 0 && items.length === before;
    if (noProgress && stalled) throw invalidResult();
    stalled = noProgress;
    if (ids.length === 0 && total !== null && position < total) throw invalidResult();
    if (total !== null ? position >= total : ids.length === 0) {
      // Retry an unstable snapshot once. Do not silently export a partial backup.
      if (missing || (previousTotal !== undefined && previousTotal !== position) || items.length !== position || (total !== null && total !== items.length)) {
        if (retry) return readMaskedPages(profile, session, false, allowIncomplete);
        if (allowIncomplete) {
          items.sort(compareMaskedEmailsNewestFirst);
          return { items, session, complete: false };
        }
        throw invalidResult();
      }
      break;
    }
    // Never present a partial list as a complete CSV backup.
    if (position >= MAX_MASKED_ADDRESSES) {
      if (allowIncomplete) {
        items.sort(compareMaskedEmailsNewestFirst);
        return { items, session, complete: false };
      }
      throw invalidResult();
    }
  }

  items.sort(compareMaskedEmailsNewestFirst);
  return { items, session, complete: true };
}

/**
 * Creates a new masked email address via x:MaskedEmail/set.
 * The server always generates the address itself (<prefix>.<code>@<domain>).
 * The client never sets `email`; it may pass an optional `emailPrefix`
 * (a–z, 0–9, _; max. 64 characters) and an optional `expiresAt` (RFC 3339 UTC).
 *
 * Browsers silently repeat a request when the connection breaks, so one click
 * could create several addresses. Stalwart knows no `ifInState` here; instead
 * every create carries its own random mark in `createdBy`, and all but one
 * address with that mark are deleted again.
 *
 * This cleanup belongs here and nowhere else: only this call knows which
 * address the user is about to get. Loading a list must never delete a twin,
 * it may already be in use on a website. The same holds for a slow create: after
 * TWIN_CLEANUP_MS (wall and monotonic clock, whichever runs ahead) another view
 * may already show the twin, so it stays.
 *
 * If the outcome stays unknown, the error says so and carries `outcomeUnknown`,
 * so nobody creates a second address unknowingly.
 */
export async function createMaskedEmail(profile, request) {
  const mark = newCreateMark();
  const startedAt = Date.now();
  const startedMono = monotonicNow();
  let twins = [];
  let created;
  try {
    ({ created, twins } = await sendCreate(profile, request, mark));
  } catch (err) {
    if (!err?.outcomeUnknown) throw err;
    twins = await findByMark(profile, mark);
    created = twins.shift();
    if (!created) {
      err.message += ` ${t("jmapCreateUnclear", [], "Möglicherweise wurde die Tarnadresse trotzdem erstellt. Bitte prüfe vor einem neuen Versuch die Liste im Popup.")}`;
      throw err;
    }
  }
  for (const twin of twins) {
    if (twinCleanupExpired(startedAt, startedMono)) break;
    // Best effort: a twin that stays is visible in the list.
    await deleteMaskedEmail(profile, twin.id).catch(() => {});
  }
  return created;
}

function monotonicNow() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * The cleanup window ends on whichever clock runs ahead: a wall clock that
 * jumps back must not extend it, and a jump forward or a sleep must not
 * let a slow delete start inside it either.
 */
function twinCleanupExpired(startedAt, startedMono) {
  const wall = Date.now() - startedAt;
  const mono = monotonicNow() - startedMono;
  return Math.max(wall, mono) > TWIN_CLEANUP_MS;
}

/** Longer than a normal create, too short to find and copy a twin elsewhere. */
const TWIN_CLEANUP_MS = 2000;

function newCreateMark() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `Tarnpost ${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Method calls that read the newest addresses; answered by `markedItems`. */
function newestCalls(accountId, position = 0) {
  return [
    ["x:MaskedEmail/query", {
      accountId,
      filter: { accountId },
      sort: [{ property: "id", isAscending: false }],
      position,
      limit: 10,
    }, "q1"],
    ["x:MaskedEmail/get", {
      accountId,
      "#ids": { resultOf: "q1", name: "x:MaskedEmail/query", path: "/ids" },
    }, "g1"],
  ];
}

function markedItems(responses, mark) {
  const list = responses.find((entry) => entry?.[0] === "x:MaskedEmail/get" && entry[2] === "g1")?.[1]?.list;
  return (Array.isArray(list) ? list : [])
    .filter((row) => row?.id && typeof row.email === "string" && row.email && row.createdBy === mark)
    .map((row) => normalizeMaskedEmail(row));
}

/**
 * Looks whether a create without an answer reached the server. Searches the
 * newest addresses page by page (five pages of ten), so addresses created
 * meanwhile by other paths cannot push the marked one out of view.
 */
async function findByMark(profile, mark) {
  try {
    return await withSession(profile, async (session) => {
      for (let position = 0; position < 50; position += 10) {
        const responses = await callJmap(profile, session, newestCalls(session.accountId, position));
        const found = markedItems(responses, mark);
        if (found.length) return found;
        const pageIds = responses.find((entry) => entry?.[0] === "x:MaskedEmail/query" && entry[2] === "q1")?.[1]?.ids;
        if (!Array.isArray(pageIds) || pageIds.length < 10) return [];
      }
      return [];
    });
  } catch {
    return [];
  }
}

async function sendCreate(
  profile,
  { description = "", forDomain = "", url = "", emailPrefix = "", expiresAt = "" } = {},
  mark
) {
  const createObj = { enable: true, createdBy: mark };

  const cleanDescription = String(description ?? "").trim();
  const cleanForDomain = String(forDomain ?? "").trim();
  const cleanUrl = String(url ?? "").trim();
  const cleanPrefix = String(emailPrefix ?? "").trim();
  const cleanExpiresAt = String(expiresAt ?? "").trim();

  if (cleanDescription) {
    createObj.description = cleanDescription;
  }
  if (cleanForDomain) {
    createObj.forDomain = cleanForDomain;
  }
  if (cleanUrl) {
    createObj.url = cleanUrl;
  }
  if (cleanPrefix) {
    createObj.emailPrefix = cleanPrefix;
  }
  if (cleanExpiresAt) {
    createObj.expiresAt = cleanExpiresAt;
  }

  return writeMasked(profile, async (session) => {
    const responses = await callJmap(profile, session, [
      [
        "x:MaskedEmail/set",
        {
          accountId: session.accountId,
          create: {
            new1: createObj,
          },
        },
        "s1",
      ],
      ...newestCalls(session.accountId),
    ], { optional: ["q1", "g1"] });

    const setResult = findMethodResponse(responses, "x:MaskedEmail/set", "s1");
    const marked = markedItems(responses, mark);
    if (setResult.notCreated?.new1 && marked.length) {
      // Only the repetition was refused, e.g. because the quota is used up now.
      return { created: marked[0], twins: marked.slice(1) };
    }

    if (setResult.notCreated?.new1) {
      const errObj = setResult.notCreated.new1;
      throw new JmapError(translateSetError(errObj, t("jmapCreate", [], "Erstellen")), {
        code: "SET_ERROR",
        jmapType: errObj.type || null,
        details: errObj.description || null,
        properties: errObj.properties || null,
      });
    }

    const created = setResult.created?.new1;
    if (!created?.id || typeof created.email !== "string" || !created.email) {
      throw new JmapError(
        t("jmapNoAddress", [], "Der Server hat keine neue Tarnadresse zurückgegeben."),
        { code: "INVALID_RESPONSE" }
      );
    }

    // Per RFC 8620 & Stalwart's created_value(), server responses omit client-sent fields.
    const item = normalizeMaskedEmail(created, createObj);
    return { created: item, twins: marked.filter((other) => other.id !== item.id) };
  }, (items, { created }) => [created, ...items.filter((item) => item.id !== created.id)]);
}

export function isPrefixRejection(err, emailPrefix) {
  return Boolean(
    emailPrefix &&
      err instanceof JmapError &&
      err.jmapType === "invalidProperties" &&
      err.properties?.includes("emailPrefix")
  );
}

/**
 * Creates a masked address and retries exactly once without `emailPrefix`,
 * but only when the server explicitly rejected that prefix. Network errors,
 * timeouts and unclear set errors never trigger a second create.
 */
export async function createMaskedEmailWithPrefixFallback(profile, request = {}) {
  try {
    return await createMaskedEmail(profile, request);
  } catch (err) {
    if (!isPrefixRejection(err, request.emailPrefix)) {
      throw err;
    }
    return createMaskedEmail(profile, { ...request, emailPrefix: "" });
  }
}

/**
 * Updates mutable metadata (`description`, `forDomain`, `url`) on an existing masked email.
 * Empty strings are sent as `null` to clear optional fields on Stalwart.
 */
export async function updateMaskedEmail(profile, id, fields = {}) {
  const targetId = String(id);
  const patch = {};
  const result = { id: targetId };

  for (const key of ["description", "forDomain", "url"]) {
    if (fields[key] !== undefined) {
      const cleaned = String(fields[key] ?? "").trim();
      patch[key] = cleaned || null;
      result[key] = cleaned;
    }
  }

  if (Object.keys(patch).length === 0) {
    return result;
  }

  return writeMasked(profile, async (session) => {
    const responses = await callJmap(profile, session, [
      [
        "x:MaskedEmail/set",
        {
          accountId: session.accountId,
          update: {
            [targetId]: patch,
          },
        },
        "u1",
      ],
    ]);

    const setResult = findMethodResponse(responses, "x:MaskedEmail/set", "u1");
    if (setResult.notUpdated?.[targetId]) {
      const errObj = setResult.notUpdated[targetId];
      throw new JmapError(translateSetError(errObj, t("jmapUpdate", [], "Aktualisieren")), {
        code: "SET_ERROR",
        jmapType: errObj.type || null,
        details: errObj.description || null,
        properties: errObj.properties || null,
      });
    }

    requireUpdated(setResult, targetId);
    return result;
  }, mergeById);
}

/**
 * Enables or disables an existing masked email address via boolean `enable`.
 */
export async function setMaskedEmailEnabled(profile, id, enable) {
  const targetId = String(id);
  const nextEnable = Boolean(enable);

  return writeMasked(profile, async (session) => {
    const responses = await callJmap(profile, session, [
      [
        "x:MaskedEmail/set",
        {
          accountId: session.accountId,
          update: {
            [targetId]: {
              enable: nextEnable,
            },
          },
        },
        "u1",
      ],
    ]);

    const setResult = findMethodResponse(responses, "x:MaskedEmail/set", "u1");
    if (setResult.notUpdated?.[targetId]) {
      const errObj = setResult.notUpdated[targetId];
      throw new JmapError(translateSetError(errObj, t("jmapUpdate", [], "Aktualisieren")), {
        code: "SET_ERROR",
        jmapType: errObj.type || null,
        details: errObj.description || null,
      });
    }

    requireUpdated(setResult, targetId);
    return { id: targetId, enable: nextEnable };
  }, mergeById);
}

/**
 * Permanently deletes a masked email address via x:MaskedEmail/set destroy.
 * Unlike creating, deleting twice does no harm: after a lost answer it is sent
 * once more, and an address the server no longer knows counts as deleted.
 */
export async function deleteMaskedEmail(profile, id) {
  try {
    return await sendDelete(profile, id);
  } catch (err) {
    if (!err?.outcomeUnknown) throw err;
    return sendDelete(profile, id);
  }
}

function sendDelete(profile, id) {
  const targetId = String(id);

  return writeMasked(profile, async (session) => {
    const responses = await callJmap(profile, session, [
      [
        "x:MaskedEmail/set",
        {
          accountId: session.accountId,
          destroy: [targetId],
        },
        "d1",
      ],
    ]);

    const setResult = findMethodResponse(responses, "x:MaskedEmail/set", "d1");
    if (setResult.notDestroyed?.[targetId]) {
      const errObj = setResult.notDestroyed[targetId];
      if (errObj.type === "notFound") return { id: targetId };
      throw new JmapError(translateSetError(errObj, t("jmapDelete", [], "Löschen")), {
        code: "SET_ERROR",
        jmapType: errObj.type || null,
        details: errObj.description || null,
      });
    }

    if (!Array.isArray(setResult.destroyed) || !setResult.destroyed.includes(targetId)) {
      throw invalidResult();
    }
    return { id: targetId };
  }, (items, { id }) => items.filter((item) => item.id !== id));
}

/* ------------------------------------------------------------------------
 * Leak check (read-only): who sent mail to which address?
 * Reads ONLY sender, recipients and date of recent e-mails – never subject,
 * body or attachments – and never changes anything in the mailbox.
 * --------------------------------------------------------------------- */

const LEAK_HEADER_PROPERTIES = [
  "header:Delivered-To:asAddresses:all",
  "header:X-Original-To:asAddresses:all",
];

function toAddressList(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const result = [];
  for (const entry of value.flat(2)) {
    const email = typeof entry?.email === "string" ? entry.email.trim() : "";
    if (email) {
      result.push({
        name: typeof entry.name === "string" ? entry.name.trim() : "",
        email: email.toLowerCase(),
      });
    }
  }
  return result;
}

/**
 * Lists sender/recipient metadata of the newest e-mails received in the last
 * `sinceDays` days (at most `maxEmails`), newest first.
 */
export async function listRecentMailMetadata(
  profile,
  { sinceDays = 90, maxEmails = 2000, nowMs = Date.now() } = {}
) {
  if (profile?.authType === "oauth" && profile.oauth?.scopeLevel !== "settings+mail") {
    throw new JmapError(
      t("errMailScopeMissing", [], "Für den Leak-Check ist zusätzlicher E-Mail-Zugriff nötig."),
      { code: "MAIL_SCOPE_MISSING" }
    );
  }
  return withSession(profile, (session) =>
    readMailMetadata(profile, session, { sinceDays, maxEmails, nowMs }));
}

async function readMailMetadata(profile, session, { sinceDays, maxEmails, nowMs }) {
  if (!session.mailAccountId) {
    throw new JmapError(
      t(
        "errMailCapabilityMissing",
        [],
        "Dieses Konto bietet keinen Lesezugriff auf das Postfach per JMAP (urn:ietf:params:jmap:mail). Der Leak-Check ist damit nicht möglich."
      ),
      { code: "CAPABILITY_MISSING" }
    );
  }

  const using = [JMAP_CORE_CAPABILITY, JMAP_MAIL_CAPABILITY];
  const after = new Date(nowMs - sinceDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
  const pageSize = Math.min(
    session.maxObjectsInGet || DEFAULT_MAX_OBJECTS_IN_GET,
    QUERY_PAGE_SIZE
  );
  let properties = ["from", "to", "cc", "receivedAt", ...LEAK_HEADER_PROPERTIES];

  const emails = [];
  const seenIds = new Set();
  let position = 0;
  let total = null;

  let stalled = false;
  while (emails.length < maxEmails) {
    const limit = Math.min(pageSize, maxEmails - emails.length);
    const calls = [
      [
        "Email/query",
        {
          accountId: session.mailAccountId,
          filter: { after },
          sort: [{ property: "receivedAt", isAscending: false }],
          position,
          limit,
          calculateTotal: true,
        },
        "q1",
      ],
      [
        "Email/get",
        {
          accountId: session.mailAccountId,
          "#ids": { resultOf: "q1", name: "Email/query", path: "/ids" },
          properties,
        },
        "g1",
      ],
    ];

    let responses;
    try {
      responses = await callJmap(profile, session, calls, { using });
    } catch (err) {
      // Some servers reject the extra header properties: retry without them.
      if (
        err instanceof JmapError &&
        err.jmapType === "invalidArguments" &&
        properties.length > 4
      ) {
        properties = ["from", "to", "cc", "receivedAt"];
        continue;
      }
      throw err;
    }

    const queryResult = findMethodResponse(responses, "Email/query", "q1");
    const getResult = findMethodResponse(responses, "Email/get", "g1");
    const { ids } = queryResult;
    const before = emails.length;
    if (typeof queryResult.total === "number") {
      total = queryResult.total;
    }

    for (const raw of getResult.list) {
      if (emails.length >= maxEmails) break;
      const id = String(raw?.id ?? "");
      if (!id || seenIds.has(id)) {
        continue;
      }
      seenIds.add(id);
      emails.push({
        from: toAddressList(raw.from),
        recipients: [
          ...toAddressList(raw.to),
          ...toAddressList(raw.cc),
          ...LEAK_HEADER_PROPERTIES.flatMap((key) => toAddressList(raw[key])),
        ],
        receivedAt: typeof raw.receivedAt === "string" ? raw.receivedAt : "",
      });
    }

    const noProgress = ids.length > 0 && emails.length === before;
    if (noProgress && stalled) throw invalidResult();
    stalled = noProgress;
    position += ids.length;
    if (position > maxEmails * 2) throw invalidResult();
    if (ids.length === 0 && total !== null && position < total) throw invalidResult();
    if (total !== null ? position >= total : ids.length < limit) {
      break;
    }
  }

  return {
    emails,
    total: total ?? emails.length,
    truncated: total !== null ? total > emails.length : position >= maxEmails,
    sinceDays,
  };
}
