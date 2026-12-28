import {
  readList,
  readSession,
  startListRead,
  storeList,
} from "../src/lib/address-cache.js";
import {
  buildMaskedEmailsCsv,
  escapeCsvCell,
  makeExportFilename,
} from "../src/lib/export-csv.js";
import { analyzeLeaks, isExpectedSender, leakVerdict } from "../src/lib/leak-check.js";
import { insertFromPopup } from "../src/popup/insert.js";
import { extractSiteMetadata, derivePrefixFromHostname, formatDateDe, getSiteKey, tryGetServerOrigin } from "../src/lib/url-utils.js";
import { t } from "../src/lib/i18n.js";
import {
  encodeBasicAuth,
  testPendingPassword,
  createMaskedEmail,
  createMaskedEmailWithPrefixFallback,
  deleteMaskedEmail,
  listMaskedEmails,
  listRecentMailMetadata,
  setMaskedEmailEnabled,
  testConnection,
  updateMaskedEmail,
} from "../src/lib/jmap.js";
import { checkServerUrl } from "../src/lib/host-access.js";
import {
  fetchServerMetadata,
  removeAccount,
  getAccessToken,
  moveAccessToken,
  revokeOAuth,
  SCOPE_MAIL,
  SCOPE_SETTINGS,
  signInWithOAuth,
} from "../src/lib/oauth.js";
import {
  buildCandidateOrigins,
  discoverServerForEmail,
  extractEmailDomain,
  probeServerOrigin,
} from "../src/lib/server-discovery.js";
import {
  AUTH_BLOCK_KEY,
  getAuthKey,
  addProfile,
  cleanupClosedForms,
  trackPendingOrigins,
  finishPendingOrigins,
  leakApprovals,
  watchAccounts,
  cleanupApiOriginApprovalsForProfile,
  findDuplicateProfile,
  getProfilesList,
  isProfileConfigured,
  loadConfig,
  loadSettings,
  replaceProfileLogin,
  saveProfile,
  saveSettings,
  recordApiOriginApproval,
  removeProfile,
  transferApiOriginApprovals,
  setActiveProfileId,
} from "../src/lib/storage.js";
import { createTestEnv } from "./mock-env.js";

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`${message} (erwartet: ${String(expected)}, erhalten: ${String(actual)})`);
  }
}

async function assertRejectsCode(fn, expectedCode, message) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert(caught !== null, `${message} – erwarteter Fehler ${expectedCode}, aber kein Fehler geworfen`);
  assertEqual(caught.code, expectedCode, message);
  return caught;
}

function createFastTimerOverride() {
  const realSetTimeout = globalThis.setTimeout;
  const patched = (fn, ms, ...args) => {
    // Speed up RFC 8628 polling intervals (incl. slow_down +5s) while keeping 15s request timeouts intact.
    if (typeof ms === "number" && ms >= 1000 && ms <= 10000) {
      return realSetTimeout(fn, 1, ...args);
    }
    return realSetTimeout(fn, ms, ...args);
  };
  globalThis.setTimeout = patched;
  return () => {
    globalThis.setTimeout = realSetTimeout;
  };
}

// Puts a list into the shared cache, as an earlier popup or lookup would.
async function seedList(profileId, items) {
  const profile = (await loadConfig()).profiles[profileId];
  assertEqual(await storeList(profile, items, await startListRead(profile)), "stored", "Cache gefüllt");
}

async function withTestAccount(run) {
  const baseUrl = "https://mail.example.com";
  const env = createTestEnv({ grantedOrigins: [baseUrl] });
  env.install();
  const restore = createFastTimerOverride();
  const previous = globalThis.fetch;
  try {
    const id = "acc_review";
    const oauth = await signInWithOAuth({ id, baseUrl }, { scopeLevel: "settings+mail" });
    const { profile } = await addProfile({
      id, baseUrl, username: env.server.username, authType: "oauth", oauth,
    });
    const respond = (makeResponses) => {
      globalThis.fetch = async (url, init) => {
        if (!url.endsWith("/jmap/api")) return previous(url, init);
        const methodResponses = await makeResponses(JSON.parse(init.body).methodCalls);
        return { ok: true, status: 200, json: async () => ({ methodResponses }) };
      };
    };
    await run({ profile, env, respond });
  } finally {
    globalThis.fetch = previous;
    restore();
  }
}

// Module imports are cached. Rebind the recorded listeners to each fresh
// browser mock and reset the worker's settings before its first test message.
const handlers = {};
let workerChrome;
let worker;
function workerEvent(name) {
  return { addListener(fn) { handlers[name] = fn; } };
}

async function workerMessage(message, sender) {
  if (workerChrome !== chrome) {
    workerChrome = chrome;
    chrome.tabs = {
      onRemoved: workerEvent("removed"), onActivated: workerEvent("activated"),
      onUpdated: workerEvent("updated"), query: async () => [],
    };
    chrome.runtime.onInstalled = workerEvent("installed");
    chrome.runtime.onStartup = workerEvent("startup");
    chrome.runtime.onConnect = workerEvent("connect");
    chrome.contextMenus = { onClicked: workerEvent("clicked"), update() {} };
    chrome.commands = { onCommand: workerEvent("command") };
    chrome.runtime.onMessage = workerEvent("message");
    if (!handlers.message) {
      const storage = chrome.storage.onChanged;
      chrome.storage.onChanged = workerEvent("storage");
      try {
        worker = await import("../src/background/service-worker.js");
      } finally {
        chrome.storage.onChanged = storage;
      }
    }
    chrome.storage.onChanged.addListener(handlers.storage);
    handlers.storage({}, "local");
  }
  return new Promise((resolve, reject) => {
    if (!handlers.message(message, { id: chrome.runtime.id, url: chrome.runtime.getURL("src/popup/popup.html"), ...sender }, resolve)) {
      reject(new Error("Service Worker hat die Nachricht abgelehnt"));
    }
  });
}

// Exercise the actual serialized functions, with a minimal isolated-world
// double in CLI runs. The browser suite below also uses real HTML elements.
class TestEmailField {
  constructor() {
    this.tagName = "INPUT";
    this.isConnected = true;
    this.type = "email";
    this.value = "";
    this.events = [];
  }
  get value() { return this.text; }
  set value(value) { this.text = value; }
  getAttribute(key) { return key === "type" ? this.type : null; }
  getBoundingClientRect() { return { width: 200, height: 36 }; }
  dispatchEvent(event) { this.events.push(event.type); }
}

function mockInjection(page, origin) {
  const box = () => ({
    style: {}, setAttribute() {}, appendChild() {}, attachShadow: box, remove() {},
  });
  page.createElement = box;
  page.body = box();
  const world = {
    document: page, window: { HTMLInputElement: TestEmailField }, location: { origin },
    HTMLInputElement: TestEmailField, navigator: { clipboard: { async writeText() {} } },
    Event: class { constructor(type) { this.type = type; } },
    requestAnimationFrame: (fn) => fn(), setTimeout: (fn) => fn(),
  };
  return (func) => Function(...Object.keys(world), "return (" + func.toString() + ")")(...Object.values(world));
}

const TESTS = [
  {
    name: "Standardkonto bevorzugt angemeldete Profile nach Hinzufügen und Entfernen",
    async run() {
      const env = createTestEnv();
      env.install();
      const baseUrl = "https://mail.example.com";
      await addProfile({ baseUrl, username: "off", password: "" });
      const a = await addProfile({ baseUrl, username: "a", password: "example" });
      assertEqual(a.config.activeProfileId, a.profile.id, "Neues Konto aktiv");
      const b = await addProfile({ baseUrl, username: "b", password: "example" });
      assertEqual((await removeProfile(a.profile.id)).activeProfileId, b.profile.id, "Nächstes Konto aktiv");
    },
  },
  {
    name: "JMAP erkennt verschobene Seiten und kurze Seiten ohne Gesamtzahl",
    run: () => withTestAccount(async ({ profile, respond }) => {
      let pass = 0;
      respond(([[, { position }]]) => {
        if (!position) pass++;
        const ids = pass === 1 ? (position ? ["c"] : ["a"]) : ["b", "c"].slice(position, position + 1);
        return [
          ["x:MaskedEmail/query", { ids, ...(pass === 1 ? { total: position ? 2 : 3 } : {}) }, "q1"],
          ["x:MaskedEmail/get", { list: ids.map(id => ({ id, email: id + "@example.com" })) }, "g1"],
        ];
      });
      const result = await listMaskedEmails(profile);
      assertEqual(result.items.map(x => x.id).sort().join(), "b,c", "Aktueller Stand");
      assertEqual(pass, 2, "Neuer Versuch");
    }),
  },
  {
    name: "Anonyme 200-Sitzung erneuert OAuth genau einmal",
    run: () => withTestAccount(async ({ profile, env }) => {
      env.server.validAccessTokens.clear();
      await testConnection(profile);
      assertEqual(env.counters.tokenRefresh, 1, "Ein Refresh");
    }),
  },
  {
    name: "OIDC-Antwort ohne zusätzliche angeforderte Rechte",
    run: () => withTestAccount(async ({ env, profile }) => {
      env.server.grantedScope = SCOPE_SETTINGS + " openid email";
      await signInWithOAuth({ id: "oidc", baseUrl: profile.baseUrl });
      assert(!env.requests.some(r => r.body.includes("openid")), "Kein zusätzlicher Scope angefordert");
    }),
  },
  {
    name: "CSV-Trennzeichen, mehrstufige Mandanten, mehrere Absender und Punkt-Hosts",
    async run() {
      assert(escapeCsvCell("Text;=1+1;").includes(";'="), "Semikolon");
      assert(escapeCsvCell("Text\t +1").includes("\t' +"), "Tab");
      assertEqual(tryGetServerOrigin("https://.."), "", "Punkt-Host");
      for (const suffix of ["wd3.myworkdayjobs.com", "up.railway.app", "eu.org"]) {
        assert(getSiteKey("one." + suffix) !== getSiteKey("two." + suffix), "Mandant");
      }
      const email = "test@example.com";
      const r = analyzeLeaks([{ email, forDomain: "example.com" }], [{
        recipients: [{ email }], from: [{ email }, { email: "other@example.org" }],
      }]);
      assertEqual(r.suspicious.length, 1, "Zweiter Absender");
      assertEqual(r.suspicious[0].mailCount, 1, "Eine Mail");
    },
  },
  {
    name: "Verschobene Adresslisten erneut laden, unvollständiges CSV verhindern",
    run: () => withTestAccount(async ({ profile, respond }) => {
      let count = 0;
      const reply = (missing) => [
        ["x:MaskedEmail/query", { ids: ["a"], total: 1 }, "q1"],
        ["x:MaskedEmail/get", missing ? { list: [], notFound: ["a"] } :
          { list: [{ id: "a", email: "alias@example.com" }] }, "g1"],
      ];
      respond(() => reply(count++ === 0));
      assertEqual((await listMaskedEmails(profile)).items.length, 1, "Wiederholt");
      respond(() => reply(true));
      await assertRejectsCode(() => listMaskedEmails(profile), "INVALID_RESPONSE", "Dauerhafte Lücke");
    }),
  },
  {
    name: "Aktive Tabs in zwei Fenstern aktualisieren, inaktive Tabs überspringen",
    run: () => withTestAccount(async () => {
      await workerMessage({ type: "tarnpost:refreshBadge" }, {});
      const tabs = [];
      chrome.tabs.query = async (filter) => filter.currentWindow ? [{ id: 1 }] : [{ id: 1 }, { id: 2 }];
      chrome.action = {
        setBadgeText({ tabId }) { tabs.push(tabId); return Promise.resolve(); },
        setTitle() { return Promise.reject(new Error("Tab geschlossen")); },
      };
      await workerMessage({ type: "tarnpost:refreshBadge" }, {});
      handlers.updated(3, { status: "complete" }, { id: 3, active: false });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assertEqual(tabs.sort().join(), "1,2", "Nur aktive Tabs");
    }),
  },
  {
    name: "Serversuche beendet eine hängende Probe per AbortSignal",
    async run() {
      const previous = globalThis.fetch;
      try {
        globalThis.fetch = (_, { signal }) => new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("Abbruch")));
        });
        const result = await probeServerOrigin("https://mail.example.com", { timeoutMs: 5 });
        assert(!result.found, "Zeitlimit");
      } finally {
        globalThis.fetch = previous;
      }
    },
  },
  {
    name: "Kontospezifische Freigaben, parallele Ergänzungen und Löschbereinigung",
    run: () => withTestAccount(async ({ profile }) => {
      const address = "alias@example.com";
      await chrome.storage.local.set({ tarnpostLeakAllow: { [address]: ["example.org"] } });
      const second = (await addProfile({ baseUrl: profile.baseUrl, username: "test", password: "test" })).profile;
      await Promise.all(["example.net", "beispiel.de"].map((site) =>
        leakApprovals(profile, { address, site, approved: true })));
      assertEqual((await leakApprovals(profile))[address].length, 3, "Legacy und beide Änderungen");
      assert(!(await leakApprovals(second))[address], "Kein Übertrag");
      await removeAccount(profile.id);
      assert(!JSON.stringify(await chrome.storage.local.get("tarnpostLeakAllow")).includes(address), "Entfernt");
      await assertRejectsCode(() => leakApprovals(profile, { address, site: "example.net", approved: true }),
        "AUTH_ERROR", "Alte Ansicht");
    }),
  },
  {
    name: "Leak-Check vertraut weder ähnlichen Marken noch leeren Absendern",
    async run() {
      assert(!isExpectedSender("example-shop.net", "example.com"), "Teilstring");
      assert(!isExpectedSender("example.net", "example.com"), "Gleicher Name");
      assert(!isExpectedSender("", "example.com", [""]), "Unbekannt");
      const email = "test@example.org";
      const result = analyzeLeaks([{ email, forDomain: "example.com" }],
        [{ recipients: [{ email }], from: [] }], { ownSites: [""] });
      assertEqual(result.suspicious.length, 1, "Unbekannter Absender sichtbar");
    },
  },
  {
    name: "Persönliches Konto vor Freigabe bei fehlender primärer Zuordnung",
    run: () => withTestAccount(async ({ env, profile }) => {
      const caps = { "urn:stalwart:jmap": {} };
      env.server.accounts = {
        team: { isPersonal: false, accountCapabilities: caps },
        mine: { isPersonal: true, accountCapabilities: { ...caps, "urn:ietf:params:jmap:mail": {} } },
      };
      env.server.primaryAccounts = { "urn:stalwart:jmap": "absent" };
      const result = await testConnection(profile);
      assertEqual(result.accountId, "mine", "Eigenes Konto");
      assert(result.mailAccess, "Mail im persönlichen Konto");
    }),
  },
  {
    name: "Offene Einrichtung vor Bereinigung schützen und verwaiste Hosts freigeben",
    async run() {
      const base = "https://mail.example.com";
      const api = "https://api.example.com";
      const env = createTestEnv({ grantedOrigins: [base, api] });
      env.install();
      await trackPendingOrigins("left", [base]);
      await recordApiOriginApproval("left", api);
      await trackPendingOrigins("right", [base]);
      await navigator.locks.request("tarnpost-form-right", async () => {
        await cleanupClosedForms();
        assertEqual(env.getGrantedOrigins().join(), base, "Aktive Einrichtung bleibt");
        assertEqual((await loadSettings()).approvedApiOrigins.length, 0, "Verwaiste Freigabe entfernt");
      });
      await finishPendingOrigins("right");
      assertEqual(env.getGrantedOrigins().length, 0, "Alle Hosts aufgeräumt");
    },
  },
  {
    name: "Kontobenachrichtigungen ignorieren reine Refresh-Rotation",
    run: () => withTestAccount(async ({ profile }) => {
      let count = 0;
      watchAccounts(() => count++);
      await getAccessToken(profile, { forceRefresh: true });
      assertEqual(count, 0, "Kein Neuaufbau bei Rotation");
      await saveProfile(profile.id, { label: "Neu" });
      assertEqual(count, 1, "Geänderte Karte");
    }),
  },
  {
    name: "URL-Normalisierung, Präfixe und getrennte Mandanten",
    async run() {
      assertEqual(tryGetServerOrigin("https://user:pw@mail.example.com"), "", "Zugangsdaten");
      assertEqual(tryGetServerOrigin("https://MAIL.EXAMPLE.COM:443/"), "https://mail.example.com", "Origin");
      assertEqual(derivePrefixFromHostname("shop.example.com"), "example", "Präfix");
      for (const suffix of ["me.uk", "gouv.fr", "atlassian.net", "wordpress.com", "id.au", "s3.eu-west-1.amazonaws.com"]) {
        assert(getSiteKey("one." + suffix) !== getSiteKey("two." + suffix), "Mandanten " + suffix);
      }
      assertEqual(getSiteKey("www.example.com"), "example.com", "Unterdomain");
      if (typeof document !== "undefined") {
        assertEqual(extractEmailDomain("test@bücher.example.com"), "xn--bcher-kva.example.com", "IDN");
      }
    },
  },
  {
    name: "Regionale Datumsanzeige und OAuth-Hinweis nur bei geeignetem Server",
    async run() {
      const base = "https://mail.example.com";
      const env = createTestEnv({ grantedOrigins: [base], server: { scopesSupported: ["openid"] } });
      env.install();
      chrome.i18n = { getUILanguage: () => "en-GB" };
      assert(formatDateDe("2026-03-19T12:00:00Z").startsWith("19"), "Britisches Datum");
      const result = await probeServerOrigin(base);
      assert(result.found && !result.hasOAuth, "Fehlender settings-Scope");
    },
  },
  {
    name: "HTTP Basic mit UTF-8 und Sperre veralteter App-Passwörter",
    async run() {
      const baseUrl = "https://mail.example.com";
      const env = createTestEnv({ grantedOrigins: [baseUrl] });
      env.install();
      env.server.basic = "Basic dMOkc3Q6cMOkc3M=";
      assertEqual(encodeBasicAuth("täst", "päss"), env.server.basic, "UTF-8");
      const candidate = { id: "pw_test", baseUrl, username: "täst", password: "päss" };
      await testPendingPassword(candidate);
      const { profile } = await addProfile(candidate);
      await listMaskedEmails(profile);
      const calls = env.counters.jmapApi;
      await saveProfile(profile.id, { password: "neu" });
      await assertRejectsCode(() => listMaskedEmails(profile), "AUTH_ERROR", "Altes Passwort");
      assertEqual(env.counters.jmapApi, calls, "Auch mit Cache kein Aufruf");
      const sessions = env.counters.jmapSession;
      await saveProfile(profile.id, { authType: "oauth" });
      await assertRejectsCode(() => listMaskedEmails(profile), "AUTH_ERROR", "Wechsel");
      await removeAccount(profile.id);
      await assertRejectsCode(() => listMaskedEmails(profile), "AUTH_ERROR", "Entfernung");
      assertEqual(env.counters.jmapSession, sessions, "Keine weiteren Anfragen");
    },
  },
  {
    name: "Veraltete OAuth-Rechte werden vor Cache und Refresh zurückgewiesen",
    run: () => withTestAccount(async ({ env, profile }) => {
      for (const scopeLevel of ["full", "mail"]) {
        await saveProfile(profile.id, { oauth: { ...profile.oauth, scopeLevel } });
        await assertRejectsCode(() => getAccessToken(profile), "AUTH_ERROR", "Altes Profil");
      }
      assertEqual(env.counters.tokenRefresh, 0, "Kein Refresh");
    }),
  },
  {
    name: "Unzulässige Rotation wird widerrufen und erfordert Neuanmeldung",
    run: () => withTestAccount(async ({ env, profile }) => {
      env.server.rotateRefreshTokens = true;
      env.server.validRefreshTokens.get(profile.oauth.refreshToken).scope += " extra";
      await assertRejectsCode(() => getAccessToken(profile, { forceRefresh: true }), "AUTH_ERROR", "Rotation");
      assertEqual(env.server.validRefreshTokens.size, 0, "Rotiere und widerrufe");
      assert(!(await loadConfig()).profiles[profile.id].oauth.signedIn, "Abgemeldet");
    }),
  },
  {
    name: "OAuth-Mail-Opt-in ohne gewährten Mailzugriff wird widerrufen",
    run: () => withTestAccount(async ({ env, profile }) => {
      env.server.grantedScope = SCOPE_SETTINGS;
      await assertRejectsCode(() => signInWithOAuth({ id: "pending", baseUrl: profile.baseUrl },
        { scopeLevel: "settings+mail" }), "AUTH_ERROR", "Unvollständige Rechte");
      assertEqual(env.counters.revoke, 1, "Neue Sitzung widerrufen");
      assert(env.server.validRefreshTokens.has(profile.oauth.refreshToken), "Alte Sitzung unberührt");
    }),
  },
  {
    name: "Kontolöschung aus altem Tab trifft den aktuellen Login, verspätete Übernahme bleibt gesperrt",
    run: () => withTestAccount(async ({ env, profile }) => {
      const next = await signInWithOAuth({ ...profile, accessId: "tmp" });
      await replaceProfileLogin(profile.id, { oauth: next });
      await revokeOAuth(profile, { keepAccessToken: true });
      const fresh = await getAccessToken({ ...profile, oauth: next });
      await moveAccessToken("tmp", profile.id);
      assertEqual(await getAccessToken({ ...profile, oauth: next }), fresh, "Frischeres Token behalten");
      await removeAccount(profile.id);
      assertEqual(env.server.validRefreshTokens.size, 0, "Aktuellen Login widerrufen");
      assert(!(await chrome.storage.session.get("tarnpostOAuthAccess")).tarnpostOAuthAccess[profile.id], "Cache leer");
    }),
  },
  {
    name: "1.101 Tarnadressen bei Serverlimit 50 vollständig abrufen",
    run: () => withTestAccount(async ({ env, profile }) => {
      env.server.pageSize = 50;
      env.server.maskedEmails = Array.from({ length: 1101 }, (_, i) =>
        ({ id: String(i), email: "addr" + i + "@example.com" }));
      assertEqual((await listMaskedEmails(profile)).items.length, 1101, "Alle Seiten");
      assertEqual(env.counters.jmapApi, 23, "Anzahl Seiten");
    }),
  },
  {
    name: "Einzelne verschwundene Mail blockiert die folgende Seite nicht",
    run: () => withTestAccount(async ({ profile, respond }) => {
      respond(([[, { position }]]) => [
        ["Email/query", { ids: [String(position)], total: 2 }, "q1"],
        ["Email/get", position ? { list: [{ id: "1" }] } : { list: [], notFound: ["0"] }, "g1"],
      ]);
      const answer = globalThis.fetch;
      let using = [];
      globalThis.fetch = (url, init) => {
        if (url.endsWith("/jmap/api")) using = JSON.parse(init.body).using;
        return answer(url, init);
      };
      assertEqual((await listRecentMailMetadata(profile)).emails.length, 1, "Verbliebene Mail");
      assertEqual(using.join(), "urn:ietf:params:jmap:core,urn:ietf:params:jmap:mail", "Mail-Berechtigung angefordert");
    }),
  },
  {
    name: "Abbruch in einem Tab erhält die Freigabe einer parallelen Einrichtung",
    async run() {
      const env = createTestEnv();
      env.install();
      const shared = "https://api.example.com";
      await recordApiOriginApproval("pending1", shared);
      await recordApiOriginApproval("pending2", shared);
      await recordApiOriginApproval("pending1", "https://temp.example.org");
      const result = await cleanupApiOriginApprovalsForProfile("pending1");
      assertEqual(result.revokableOrigins.join(","), "https://temp.example.org", "Nur eigene Rechte zurückgeben");
      assert(result.settings.approvedApiOriginsByProfile.pending2.includes(shared), "Zweiter Tab behält Zugriff");
      const last = await cleanupApiOriginApprovalsForProfile("pending2");
      assertEqual(last.revokableOrigins.join(","), shared, "Letzte Freigabe aufräumen");
    },
  },
  {
    name: "Feldvorschläge: Lookup liefert Adressen nur bei aktivierter Option",
    run: () => withTestAccount(async ({ env, profile }) => {
      env.grantOrigin("https://*/*");
      await saveSettings({ fieldSuggestions: true });
      const url = "https://shop.example.org";
      const sender = { tab: { url }, url, frameId: 0 };
      const prefs = await workerMessage({ type: "tarnpost:prefs" }, sender);
      assert(prefs.ok && !prefs.ignored, "Website ist zugelassen");
      const lookup = await workerMessage({ type: "tarnpost:lookup" }, sender);
      assert(lookup.ok && lookup.matches.length === 1, "Lookup mit einem Treffer");
      await saveSettings({ fieldSuggestions: false });
      const off = await workerMessage({ type: "tarnpost:lookup" }, sender);
      assert(off.disabled, "Deaktivierte Vorschlaege liefern nichts");
    }),
  },
  {
    name: "Parallele Erstellung aus zwei Tabs erzeugt nur eine Adresse",
    run: () => withTestAccount(async ({ env, profile, respond }) => {
      await workerMessage({ type: "tarnpost:refreshBadge" }, {});
      let sets = 0;
      respond(() => {
        sets++;
        return [["x:MaskedEmail/set", { created: { new1: { id: "n1", email: "shop.x@beispiel.de" } } }, "s1"]];
      });
      const url = "https://shop.example.org/signup";
      const meta = extractSiteMetadata(url);
      const [a, b] = await Promise.all([worker.createForSite(profile, meta), worker.createForSite(profile, meta)]);
      assertEqual(a.email, b.email, "Gleiches Ergebnis fuer beide Aufrufer");
      assertEqual(sets, 1, "Nur eine Server-Erstellung");
      const c = await worker.createForSite(profile, meta);
      assert(c.email, "Naechste Erstellung danach wieder moeglich");
      assertEqual(sets, 2, "Sequenzielle Erstellung nicht blockiert");
    }),
  },
  {
    name: "Zwischenspeicher: feste Obergrenze für Anfragen je Aktion",
    run: () => withTestAccount(async ({ env, profile }) => {
      await workerMessage({ type: "tarnpost:refreshBadge" }, {});
      const cost = async (label, limit, action) => {
        const before = env.counters.jmapSession + env.counters.jmapApi;
        const result = await action();
        assertEqual(env.counters.jmapSession + env.counters.jmapApi - before, limit, `Anfragen: ${label}`);
        return result;
      };
      const lookup = () => worker.getCachedItems(profile);
      const meta = extractSiteMetadata("https://shop.example.org/signup");
      // Discovery needs two requests because of the redirect.
      await cost("erste Nutzung", 3, () => Promise.all([lookup(), lookup()]));
      await cost("erneute Nutzung", 0, lookup);
      await cost("Popup öffnen", 1, () => listMaskedEmails(profile));
      const created = await cost("Erstellen", 1, () => worker.createForSite(profile, meta));
      assertEqual((await cost("nach dem Erstellen", 0, lookup))[0].email, created.email, "Neue Adresse bekannt");
      await cost("Deaktivieren", 1, () => setMaskedEmailEnabled(profile, created.id, false));
      await cost("Bearbeiten", 1, () => updateMaskedEmail(profile, created.id, { description: "neu" }));
      const [changed] = await cost("nach dem Ändern", 0, lookup);
      assert(changed.enable === false && changed.description === "neu" && changed.email === created.email, "Änderungen bekannt");
      await cost("Löschen", 1, () => deleteMaskedEmail(profile, created.id));
      assertEqual((await cost("nach dem Löschen", 0, lookup)).length, 1, "Gelöschte Adresse weg");
      // Rejected changes leave the list alone and cost nothing extra.
      const fetchNow = globalThis.fetch;
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ methodResponses: [
        ["x:MaskedEmail/set", { notUpdated: { me1: { type: "forbidden" } } }, "u1"]] }) });
      await assertRejectsCode(() => setMaskedEmailEnabled(profile, "me1", false), "SET_ERROR", "Abgelehnt");
      globalThis.fetch = fetchNow;
      assertEqual((await cost("nach Ablehnung", 0, lookup))[0].enable, true, "Unverändert");
    }),
  },
  {
    name: "Zwischenspeicher: nach zehn Minuten fragt der Hintergrund neu, das Popup kennt die alte Liste",
    run: () => withTestAccount(async ({ env, profile }) => {
      await workerMessage({ type: "tarnpost:refreshBadge" }, {});
      await worker.getCachedItems(profile);
      const now = Date.now;
      try {
        Date.now = () => now() + 11 * 60 * 1000;
        const known = await readList(profile);
        assert(known.items.length === 1 && !known.fresh, "Liste bekannt, aber abgelaufen");
        const before = env.counters.jmapApi;
        await worker.getCachedItems(profile);
        assertEqual(env.counters.jmapApi - before, 1, "Eine neue Abfrage");
        assert((await readList(profile)).fresh, "Wieder aktuell");
      } finally {
        Date.now = now;
      }
    }),
  },
  {
    name: "Zwischenspeicher: langsame alte Antwort überschreibt keine Änderung",
    run: () => withTestAccount(async ({ env, profile }) => {
      await workerMessage({ type: "tarnpost:refreshBadge" }, {});
      await listMaskedEmails(profile);
      const fetchNow = globalThis.fetch;
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const hold = async (url, init) => {
        const response = await fetchNow(url, init);
        globalThis.fetch = fetchNow;
        await gate;
        return response;
      };
      globalThis.fetch = hold;
      const slow = listMaskedEmails(profile);
      while (globalThis.fetch === hold) await new Promise((resolve) => setTimeout(resolve, 1));
      await deleteMaskedEmail(profile, "me1");
      release();
      const answer = await slow;
      assertEqual(answer.items.length, 1, "Antwort ist von vor dem Löschen");
      assertEqual(answer.cache, "outdated", "Als überholt erkannt");
      assertEqual((await readList(profile)).items.length, 0, "Gelöschte Adresse kehrt nicht zurück");
      assertEqual((await worker.getCachedItems(profile)).length, 0, "Hintergrund kennt den neuen Stand");
    }),
  },
  {
    name: "Zwischenspeicher: ungewisses Schreibergebnis macht die Liste ungültig",
    run: () => withTestAccount(async ({ env, profile }) => {
      await workerMessage({ type: "tarnpost:refreshBadge" }, {});
      await worker.getCachedItems(profile);
      const fetchNow = globalThis.fetch;
      // The server performs the change, but its answer gets lost.
      globalThis.fetch = async (url, init) => {
        await fetchNow(url, init);
        throw new TypeError("Verbindung getrennt");
      };
      await assertRejectsCode(() => setMaskedEmailEnabled(profile, "me1", false), "NETWORK_ERROR", "Antwort verloren");
      globalThis.fetch = fetchNow;
      assert(!(await readList(profile)).fresh, "Liste gilt nicht mehr als aktuell");
      assertEqual((await worker.getCachedItems(profile))[0].enable, false, "Stand vom Server geholt");
    }),
  },
  {
    name: "Zwischenspeicher: gilt nur für genau eine Anmeldung und enthält keine Zugangsdaten",
    run: () => withTestAccount(async ({ env, profile }) => {
      await workerMessage({ type: "tarnpost:refreshBadge" }, {});
      const settled = () => new Promise((resolve) => setTimeout(resolve, 10));
      const keys = async () => Object.keys(await chrome.storage.session.get(null))
        .filter((key) => /^tarnpost(List|Session):/.test(key));
      await listMaskedEmails(profile);
      assert(await readList(profile) && await readSession(profile), "Gespeichert");
      for (const other of [
        { id: "acc_other" }, { baseUrl: "https://b.example.com" }, { username: "b@beispiel.de" },
        { oauth: { ...profile.oauth, loginId: "anders" } },
      ]) {
        assert(!(await readList({ ...profile, ...other })) && !(await readSession({ ...profile, ...other })),
          `Nicht für ${Object.keys(other)[0]}`);
      }
      const stored = await chrome.storage.session.get(null);
      const token = stored.tarnpostOAuthAccess[profile.id].token;
      for (const key of await keys()) {
        const raw = JSON.stringify(stored[key]);
        assert(!raw.includes(token) && !raw.includes(profile.oauth.refreshToken), "Kein Token im Zwischenspeicher");
      }
      await saveProfile(profile.id, { label: "Neuer Name" });
      await settled();
      assertEqual((await keys()).length, 2, "Umbenennen behält die Liste");

      const { profile: second } = await addProfile({ id: "acc_pw", baseUrl: profile.baseUrl, username: "täst", password: "päss" });
      env.server.basic = "Basic dMOkc3Q6cMOkc3M=";
      await listMaskedEmails(second);
      assertEqual((await keys()).length, 4, "Beide Konten");
      assert(!JSON.stringify(await chrome.storage.session.get(null)).includes("päss"), "Kein Passwort");
      const read = await startListRead(second);
      await saveProfile(second.id, { password: "neu" });
      await settled();
      assertEqual((await keys()).join().includes("acc_pw"), false, "Neues Passwort verwirft die Einträge");
      assertEqual(await storeList(second, [], read), "changed", "Alte Anmeldung speichert nichts mehr");
      await removeAccount(profile.id);
      await settled();
      assertEqual((await keys()).length, 0, "Entferntes Konto hinterlässt nichts");
    }),
  },
  {
    name: "Zwischenspeicher: abgelehnte Anmeldung löscht Liste und Sitzung",
    run: () => withTestAccount(async ({ env, profile }) => {
      await listMaskedEmails(profile);
      env.server.validAccessTokens.clear();
      env.server.validRefreshTokens.clear();
      await assertRejectsCode(() => listMaskedEmails(profile), "AUTH_ERROR", "Abgelehnt");
      assert(!(await readList(profile)) && !(await readSession(profile)), "Nichts übrig");
    }),
  },
  {
    name: "Zwischenspeicher: geänderter Sitzungsstand wird genau einmal neu ermittelt",
    run: () => withTestAccount(async ({ env, profile }) => {
      await listMaskedEmails(profile);
      env.server.sessionState = "s2";
      const sessions = env.counters.jmapSession;
      await listMaskedEmails(profile);
      assertEqual(await readSession(profile), null, "Alte Sitzung verworfen");
      await listMaskedEmails(profile);
      await listMaskedEmails(profile);
      assertEqual(env.counters.jmapSession - sessions, 2, "Einmal neu ermittelt");
      assertEqual((await readSession(profile)).state, "s2", "Neuer Stand");

      // The account behind the cached session is gone: discover and repeat once.
      const fetchNow = globalThis.fetch;
      let refused = 0;
      globalThis.fetch = async (url, init) => {
        if (!url.endsWith("/jmap/api") || refused++) return fetchNow(url, init);
        return { ok: true, status: 200, json: async () => ({ methodResponses: [["error", { type: "accountNotFound" }, "u1"]] }) };
      };
      await setMaskedEmailEnabled(profile, "me1", false);
      assertEqual(refused, 2, "Genau eine Wiederholung");
      globalThis.fetch = async (url, init) => url.endsWith("/jmap/api")
        ? { ok: true, status: 200, json: async () => ({ methodResponses: [["error", { type: "accountNotFound" }, "u1"]] }) }
        : fetchNow(url, init);
      await assertRejectsCode(() => listMaskedEmails(profile), "JMAP_METHOD_ERROR", "Keine Endlosschleife");
    }),
  },
  {
    name: "Zwischenspeicher: entzogene Freigaben wirken sofort",
    run: () => withTestAccount(async ({ env, profile }) => {
      const api = "https://api.example.org";
      env.server.apiOrigin = api;
      env.grantOrigin(api);
      await recordApiOriginApproval(profile.id, api);
      await listMaskedEmails(profile);
      assertEqual((await readSession(profile)).apiUrl, `${api}/jmap/api`, "Fremder JMAP-Host gespeichert");
      const requests = env.requests.length;
      await chrome.permissions.remove({ origins: [`${api}/*`] });
      await assertRejectsCode(() => listMaskedEmails(profile), "API_HOST_APPROVAL", "Freigabe entzogen");
      assertEqual(env.requests.length, requests, "Keine Anfrage gesendet");
    }),
  },
  {
    name: "Zwischenspeicher: unvollständige Listen und voller Speicher schaden nicht",
    run: () => withTestAccount(async ({ env, profile, respond }) => {
      respond(() => [
        ["x:MaskedEmail/query", { ids: ["a"], total: 1 }, "q1"],
        ["x:MaskedEmail/get", { list: [], notFound: ["a"] }, "g1"],
      ]);
      const partial = await listMaskedEmails(profile, { allowIncomplete: true });
      assertEqual(partial.cache, "incomplete", "Nicht gespeichert");
      assertEqual(await readList(profile), null, "Keine Liste");
      respond(() => [
        ["x:MaskedEmail/query", { ids: ["a"], total: 1 }, "q1"],
        ["x:MaskedEmail/get", { list: [{ id: "a", email: "alias@example.com" }] }, "g1"],
      ]);
      await listMaskedEmails(profile);
      const area = chrome.storage.session;
      const { set } = area;
      area.set = async (items) => {
        if (Object.keys(items)[0].startsWith("tarnpostList:")) throw new Error("QUOTA_BYTES");
        return set.call(area, items);
      };
      const result = await listMaskedEmails(profile);
      assertEqual(result.cache, "failed", "Speichern fehlgeschlagen");
      assertEqual(result.items.length, 1, "Liste trotzdem geliefert");
      assertEqual(await readList(profile), null, "Alte Kopie entfernt");
      area.set = set;
    }),
  },
  {
    name: "Webseiten erhalten nie eine Adressliste",
    run: () => withTestAccount(async ({ env, profile }) => {
      await workerMessage({ type: "tarnpost:refreshBadge" }, {});
      env.grantOrigin("https://*/*");
      await saveSettings({ fieldSuggestions: true });
      await worker.getCachedItems(profile);
      const url = "https://shop.example.org";
      const answer = await workerMessage(
        { type: "tarnpost:cachedItems", profileId: profile.id },
        { tab: { url }, url, frameId: 0 }
      );
      assert(!answer.ok && !answer.items, "Unbekannte Anfrage");
    }),
  },
  {
    name: "Einstellungen: alte Pausen- und Site-Listen ohne Wirkung, Zähler migriert",
    async run() {
      const env = createTestEnv();
      env.install();
      await chrome.storage.local.set({ tarnpostSettings: { siteCounter: true, paused: true, blockedSites: ["example.com"], allowedSites: [], loginFieldsMode: "panel" } });
      const settings = await loadSettings();
      assert(settings.fieldSuggestions, "Früherer Zähler-Opt-in wird Feldvorschläge");
      assert(!("paused" in settings) && !("blockedSites" in settings), "Pausen-Listen werden nicht mehr geladen");
      assert(!("loginFieldsMode" in settings), "Wirkungslose Anmelde-Einstellung ist weg");
    },
  },
  {
    name: "Popup-Einfügen überschreibt keine fremden Eingaben",
    async run() {
      const origin = "https://news.example.org";
      const field = new TestEmailField();
      const page = { activeElement: field, hasFocus: () => true };
      const scope = mockInjection(page, origin);
      const insert = scope(insertFromPopup);
      assert(insert(origin, "popup@example.net"), "Popup fügt in leeres Feld ein");
      assertEqual(field.value, "popup@example.net", "Adresse eingetragen");
      assert(!insert(origin, "other@example.org"), "Kein Überschreiben");
      assertEqual(field.value, "popup@example.net", "Fremder Wert bleibt");
      field.value = "";
      assert(!insert("https://other.example.com", "other@example.org"), "Keine andere Origin");
    },
  },
  {
    name: "Erfolgreicher Verbindungstest im Einstellungen-Tab entsperrt nur das geprüfte Konto",
    run: () => withTestAccount(async ({ profile }) => {
      const key = profile.baseUrl + "\0" + profile.username;
      const other = profile.baseUrl + "\0other@example.com";
      await chrome.storage.session.set({ tarnpostAuthBlocked: [key, other] });
      const message = { type: "tarnpost:authOk", profileId: profile.id };
      await workerMessage(message, { tab: {}, url: "https://example.com" });
      assertEqual((await chrome.storage.session.get("tarnpostAuthBlocked")).tarnpostAuthBlocked.length,
        2, "Webseite darf keine Sperre lösen");
      await workerMessage(message, { tab: {}, url: chrome.runtime.getURL("src/options/options.html") });
      const blocked = (await chrome.storage.session.get("tarnpostAuthBlocked")).tarnpostAuthBlocked;
      assertEqual(blocked.length, 1, "Genau ein Konto bleibt gesperrt");
      assertEqual(blocked[0], other, "Fremde Sperre unverändert");
    }),
  },
  {
    name: "Neue OAuth-Anmeldung funktioniert vor dem Speichern und erzwungene Erneuerung rotiert",
    run: () => withTestAccount(async ({ profile, env }) => {
      const pending = { id: "new", accessId: "new", baseUrl: profile.baseUrl, authType: "oauth" };
      pending.oauth = await signInWithOAuth(pending);
      const result = await testConnection(pending);
      assertEqual(result.username, env.server.username, "Konto vor dem Speichern geprüft");
      assertEqual(result.mailAccess, false, "Kein Leak-Check ohne Opt-in");
      const previousToken = profile.oauth.refreshToken;
      await getAccessToken(profile, { forceRefresh: true });
      assertEqual(env.counters.tokenRefresh, 1, "Explizite Erneuerung");
      const { previousProfile } = await replaceProfileLogin(profile.id, { oauth: pending.oauth });
      assert(previousProfile.oauth.refreshToken !== previousToken, "Aktueller Token für Widerruf");
      await revokeOAuth(previousProfile, { keepAccessToken: true });
      assert(env.server.validRefreshTokens.has(pending.oauth.refreshToken), "Neue Anmeldung bleibt aktiv");
    }),
  },
  {
    name: "Konkurrierende Kontoänderung kann kein doppeltes Profil speichern",
    run: () => withTestAccount(async ({ profile }) => {
      const username = "other@example.com";
      await addProfile({ username, baseUrl: profile.baseUrl, password: "example" });
      await assertRejectsCode(() => replaceProfileLogin(profile.id, { username }),
        "DUPLICATE_ACCOUNT", "Doppelte Anmeldung");
      assertEqual((await loadConfig()).profiles[profile.id].username, profile.username, "Profil unverändert");
    }),
  },
  {
    name: "JMAP verlangt eine Bestätigung für genau die geänderte oder gelöschte ID",
    run: () => withTestAccount(async ({ profile, respond }) => {
      const reply = (result) => respond(([[name, , callId]]) => [[name, result, callId]]);
      reply({ updated: { other: null }, destroyed: ["other"] });
      await assertRejectsCode(() => setMaskedEmailEnabled(profile, "me1", false), "INVALID_RESPONSE", "Status");
      await assertRejectsCode(() => updateMaskedEmail(profile, "me1", { description: "Test" }), "INVALID_RESPONSE", "Metadaten");
      await assertRejectsCode(() => deleteMaskedEmail(profile, "me1"), "INVALID_RESPONSE", "Löschen");
      reply({ created: { new1: { email: "alias@example.com" } } });
      await assertRejectsCode(() => createMaskedEmail(profile), "INVALID_RESPONSE", "Erstellung ohne ID");
      reply({ notUpdated: { me1: { type: "forbidden" } } });
      await assertRejectsCode(() => setMaskedEmailEnabled(profile, "me1", false), "SET_ERROR", "Serverfehler erhalten");
      reply({ updated: { me1: null } });
      assertEqual((await setMaskedEmailEnabled(profile, "me1", false)).enable, false, "Null ist gültig");
      reply({ updated: { me1: {} } });
      await updateMaskedEmail(profile, "me1", { description: "Test" });
      reply({ destroyed: ["me1"] });
      await deleteMaskedEmail(profile, "me1");
    }),
  },
  {
    name: "Leere oder unvollständige JMAP-Antworten gelten nicht als erfolgreiche Abfrage",
    run: () => withTestAccount(async ({ profile, respond }) => {
      respond(() => []);
      await assertRejectsCode(() => testConnection(profile), "INVALID_RESPONSE", "Fehlende Testantwort");
      respond((calls) => calls.map(([name, , id]) => [name, { ids: ["me1"] }, id]));
      await assertRejectsCode(() => listMaskedEmails(profile), "INVALID_RESPONSE", "Fehlende Liste");
      await assertRejectsCode(() => listRecentMailMetadata(profile), "INVALID_RESPONSE", "Fehlende Headerliste");
    }),
  },
  {
    name: "Leak-Check bricht bei endlos wiederholten Seiten ab",
    run: () => withTestAccount(async ({ profile, respond }) => {
      let pages = 0;
      respond(() => {
        pages += 1;
        const ids = pages < 4 ? ["m1"] : [];
        return [
          ["Email/query", { ids, total: 9999 }, "q1"],
          ["Email/get", { list: ids.map((id) => ({ id })) }, "g1"],
        ];
      });
      await assertRejectsCode(() => listRecentMailMetadata(profile), "INVALID_RESPONSE", "Keine Endlosschleife");
      assertEqual(pages, 3, "Zweite Wiederholung erkennen");
    }),
  },
  {
    name: "Alte OAuth-Ansichten verwenden nach Entfernen oder Anmeldewechsel keine Tokens mehr",
    run: () => withTestAccount(async ({ profile, env }) => {
      await saveProfile(profile.id, { oauth: { ...profile.oauth, loginId: "other" } });
      await assertRejectsCode(() => getAccessToken(profile), "AUTH_ERROR", "Altes Cache-Token");
      await removeProfile(profile.id);
      await assertRejectsCode(() => getAccessToken(profile, { forceRefresh: true }), "AUTH_ERROR", "Entferntes Konto");
      assertEqual(env.counters.tokenRefresh, 0, "Kein Zugriff nach Entfernung");
    }),
  },
  {
    name: "Entfernung widerruft auch nach Rotation den aktuellen Refresh-Token",
    run: () => withTestAccount(async ({ profile, env }) => {
      const oldView = (await loadConfig()).profiles[profile.id];
      await getAccessToken(profile, { forceRefresh: true, failedToken: await getAccessToken(profile) });
      assertEqual(env.counters.tokenRefresh, 1, "Rotation ausgelöst");
      await revokeOAuth(oldView);
      assertEqual(env.server.validRefreshTokens.size, 0, "Rotierter Token noch aktiv");
    }),
  },
  {
    name: "Leak-Check ohne OAuth-Opt-in stoppt vor jedem Netzwerkzugriff",
    async run() {
      const env = createTestEnv();
      env.install();
      await assertRejectsCode(() => listRecentMailMetadata({
        authType: "oauth", oauth: { scopeLevel: "settings" },
      }), "MAIL_SCOPE_MISSING", "Opt-in erforderlich");
      assertEqual(env.requests.length, 0, "Kein Request");
    },
  },
  {
    name: "Erneute Anmeldung überschreibt vor der Prüfung kein aktives Token",
    async run() {
      const env = createTestEnv({ grantedOrigins: ["https://mail.example.com"] });
      env.install();
      const restore = createFastTimerOverride();
      try {
        const baseUrl = "https://mail.example.com";
        const id = "acc_active";
        const oauth = await signInWithOAuth({ id, baseUrl });
        const { profile } = await addProfile({ id, baseUrl, username: "alice", authType: "oauth", oauth });
        const active = await getAccessToken(profile);
        const pending = { ...profile, accessId: "acc_pending" };
        pending.oauth = await signInWithOAuth(pending);
        assertEqual(await getAccessToken(profile), active, "Aktive Sitzung unverändert");
        await revokeOAuth(pending);
        assertEqual(await getAccessToken(profile), active, "Abbruch erhält aktive Sitzung");
      } finally {
        restore();
      }
    },
  },
  {
    name: "Discovery ignoriert HTTP, 401, HTML und ungültige JMAP-Sitzungen",
    async run() {
      const previous = globalThis.fetch;
      const origin = "https://mail.example.com";
      try {
        for (const response of [
          { status: 401, ok: false },
          { ok: true, json: async () => { throw new SyntaxError(); } },
          { ok: true, json: async () => ({
            apiUrl: origin, capabilities: { "urn:ietf:params:jmap:core": {} },
          }) },
          { ok: true, json: async () => ({
            apiUrl: "http://example.com", accounts: {}, capabilities: { "urn:ietf:params:jmap:core": {} },
          }) },
        ]) {
          globalThis.fetch = async () => response;
          assert(!(await probeServerOrigin(origin)).found, "Falscher Treffer");
        }
        let count = 0;
        globalThis.fetch = async () => { count += 1; };
        await probeServerOrigin("http://mail.example.com");
        assertEqual(count, 0, "Kein HTTP-Aufruf");
      } finally {
        globalThis.fetch = previous;
      }
    },
  },
  {
    name: "Discovery verlangt ein JMAP-Core-Objekt vor der OAuth-Prüfung",
    async run() {
      const previous = globalThis.fetch;
      const origin = "https://mail.example.com";
      try {
        for (const capabilities of [
          undefined, null, [], {}, { "urn:stalwart:jmap": {} },
          ...[null, false, true, [], "yes", 42].map((core) => ({ "urn:ietf:params:jmap:core": core })),
        ]) {
          let calls = 0;
          globalThis.fetch = async () => {
            calls += 1;
            return { ok: true, json: async () => ({ apiUrl: origin, accounts: {}, capabilities }) };
          };
          assert(!(await probeServerOrigin(origin)).found, "Ungültiges Core-Objekt akzeptiert");
          assertEqual(calls, 1, "Kein OAuth-Aufruf ohne gültiges JMAP-Core-Objekt");
        }
      } finally {
        globalThis.fetch = previous;
      }
    },
  },
  {
    name: "Discovery überspringt einen Scheintreffer und akzeptiert leere Konten mit JMAP Core",
    async run() {
      const previous = globalThis.fetch;
      const calls = [];
      try {
        globalThis.fetch = async (url) => {
          calls.push(url);
          if (url.endsWith("/oauth-authorization-server")) return { ok: false };
          const origin = new URL(url).origin;
          return { ok: true, json: async () => ({
            apiUrl: origin + "/jmap/", accounts: {}, username: "",
            capabilities: origin === "https://example.com"
              ? { "urn:ietf:params:jmap:core": { maxObjectsInGet: 500 } }
              : {},
          }) };
        };
        const { match } = await discoverServerForEmail("alice@example.com");
        assertEqual(match?.origin, "https://example.com", "Zweiter Kandidat muss gewinnen");
        assertEqual(calls.join(","), [
          "https://mail.example.com/.well-known/jmap",
          "https://example.com/.well-known/jmap",
          "https://example.com/.well-known/oauth-authorization-server",
        ].join(","), "Nur gültigen Treffer auf OAuth prüfen");
      } finally {
        globalThis.fetch = previous;
      }
    },
  },
  {
    name: "Discovery folgt keiner fremden Location und prüft nur lokale Stalwart-Pfade",
    async run() {
      const origin = "https://mail.example.com";
      const previous = globalThis.fetch;
      const calls = [];
      try {
        globalThis.fetch = async (url, init) => {
          calls.push([url, init]);
          if (calls.length === 1) return { type: "opaqueredirect", status: 0 };
          if (calls.length === 2) return { ok: true, json: async () => ({
            accounts: {}, apiUrl: origin + "/jmap/",
            capabilities: { "urn:ietf:params:jmap:core": {} },
          }) };
          return { ok: true, json: async () => ({
            device_authorization_endpoint: origin, token_endpoint: "http://example.org",
          }) };
        };
        const match = await probeServerOrigin(origin);
        assert(match.found && !match.hasOAuth, "JMAP erkannt, unsicheres OAuth ignoriert");
        assertEqual(calls.length, 3, "Drei lokale Aufrufe");
        assertEqual(calls[1][0], origin + "/jmap/session", "Stalwart-Pfad");
        calls.forEach(([url, init], i) => {
          assert(url.startsWith(origin + "/"), "Nur eigener Host");
          assertEqual(init.redirect, i ? "error" : "manual", "Keine Weiterleitung");
          assertEqual(init.cache, "no-store", "Kein Cache");
          assertEqual(init.credentials, "omit", "Keine Cookies");
        });
      } finally {
        globalThis.fetch = previous;
      }
    },
  },
  {
    name: "Parallele Konten und Freigaben bleiben erhalten",
    async run() {
      const env = createTestEnv();
      env.install();
      await Promise.all(["a", "b"].map((id) => addProfile({
        id, username: id, password: "example", baseUrl: "https://mail.example.com",
      })));
      assertEqual(getProfilesList(await loadConfig()).length, 2, "Beide Konten");
      await Promise.all(["a", "b"].map((id) =>
        recordApiOriginApproval(id, "https://" + id + ".example.com")));
      assertEqual((await loadSettings()).approvedApiOrigins.length, 2, "Beide Freigaben");
    },
  },
  {
    name: "CSV mit Leerraum und nicht rekursive i18n-Ersetzung",
    async run() {
      for (const prefix of ["  =", " +", "\u00a0@", "  -", "  \t", "\n"]) {
        assert(escapeCsvCell(prefix + "1").replace(/^"/, "").startsWith("'"), "Formelschutz");
      }
      assertEqual(t("missing", ["$2", "$&", ""], "$1$2$3"), "$2$&", "Literale Ersetzung");
    },
  },
  {
    name: "Legacy-2-Slot-Migration behält konfigurierte & abgemeldete Konten mit baseUrl",
    async run() {
      const env = createTestEnv();
      env.install();
      await chrome.storage.local.set({
        stalwartMaskedEmailConfig: {
          activeProfileId: "profile1",
          profiles: {
            profile1: {
              label: "Privat",
              baseUrl: "https://mail.example.com",
              username: "alice@beispiel.de",
              password: "",
              authType: "oauth",
              oauth: {
                signedIn: false,
                clientId: "",
                scopeLevel: "settings",
              },
            },
            profile2: {
              label: "Arbeit",
              baseUrl: "https://mail.example.org",
              username: "work@beispiel.org",
              password: "app-password",
              authType: "password",
            },
            profile3: {
              label: "Leer",
              baseUrl: "",
              username: "",
              password: "",
              authType: "password",
            },
          },
        },
      });
      const cfg = await loadConfig();
      const list = getProfilesList(cfg);
      assertEqual(list.length, 2, "Leerer Slot muss entfernt, abgemeldeter mit baseUrl behalten werden");
      assertEqual(cfg.profiles.profile1.baseUrl, "https://mail.example.com", "baseUrl von profile1 erhalten");
      assertEqual(isProfileConfigured(cfg.profiles.profile1), false, "profile1 ist abgemeldet");
      assertEqual(isProfileConfigured(cfg.profiles.profile2), true, "profile2 ist konfiguriert");
      assertEqual(cfg.activeProfileId, "profile1", "Vorhandenes activeProfileId erhalten");
    },
  },
  {
    name: "N-Konten-Format & Duplikat-Schutz (reject, replaceDuplicate, 2 Nutzer auf 1 Server)",
    async run() {
      const env = createTestEnv();
      env.install();
      const first = await addProfile({
        baseUrl: "https://mail.example.com",
        username: "alice@beispiel.de",
        password: "pw1",
        authType: "password",
      });
      assertEqual(getProfilesList(first.config).length, 1, "Erstes Konto angelegt");

      await assertRejectsCode(
        () =>
          addProfile({
            baseUrl: "https://MAIL.EXAMPLE.COM/",
            username: "ALICE@beispiel.de",
            password: "pw2",
            authType: "password",
          }),
        "DUPLICATE_ACCOUNT",
        "Duplikat muss abgelehnt werden"
      );

      const secondUser = await addProfile({
        baseUrl: "https://mail.example.com",
        username: "bob@beispiel.de",
        password: "pw-bob",
        authType: "password",
      });
      assertEqual(getProfilesList(secondUser.config).length, 2, "Zweiter Nutzer auf gleichem Server erlaubt");

      const dup = findDuplicateProfile(secondUser.config, "https://mail.example.com", "alice@beispiel.de");
      assert(dup && dup.id === first.profile.id, "findDuplicateProfile liefert erstes Profil");

      const replaced = await addProfile(
        {
          baseUrl: "https://mail.example.com",
          username: "alice@beispiel.de",
          password: "pw-new",
          authType: "password",
        },
        { replaceDuplicate: true }
      );
      assertEqual(replaced.replacedExisting, true, "replaceDuplicate muss true melden");
      assertEqual(replaced.profile.id, first.profile.id, "Bestehende Profil-ID bleibt erhalten");
      assertEqual(replaced.profile.password, "pw-new", "Passwort aktualisiert");
      assertEqual(getProfilesList(replaced.config).length, 2, "Keine doppelten Einträge entstanden");
    },
  },
  {
    name: "OAuth Device Flow mit vorab registriertem Client „tarnpost“ (nur settings)",
    async run() {
      const env = createTestEnv({ grantedOrigins: ["https://mail.example.com"] });
      env.install();
      const restoreTimers = createFastTimerOverride();
      try {
        const oauth = await signInWithOAuth(
          { id: "acc_1", baseUrl: "https://mail.example.com", oauth: null },
          { scopeLevel: "settings" }
        );
        assertEqual(oauth.clientId, "tarnpost", "Pre-registered Client-ID");
        assertEqual(oauth.clientKind, "preregistered", "clientKind=preregistered");
        assertEqual(oauth.scopeLevel, "settings", "scopeLevel=settings");
        assertEqual(env.counters.register, 0, "Kein /auth/register nötig");
        assert(oauth.scope.includes(SCOPE_SETTINGS), "settings-Scope enthalten");
        assert(!oauth.scope.includes(SCOPE_MAIL), "mail-Scope darf nicht enthalten sein");
        assert(!oauth.scope.includes("full"), "full-Scope verboten");
      } finally {
        restoreTimers();
      }
    },
  },
  {
    name: "OAuth Device Flow mit Opt-in Leak-Check (settings+mail, kein full/security)",
    async run() {
      const env = createTestEnv({ grantedOrigins: ["https://mail.example.com"] });
      env.install();
      const restoreTimers = createFastTimerOverride();
      try {
        const oauth = await signInWithOAuth(
          { id: "acc_1", baseUrl: "https://mail.example.com", oauth: null },
          { scopeLevel: "settings+mail" }
        );
        assertEqual(oauth.scopeLevel, "settings+mail", "scopeLevel=settings+mail");
        assert(oauth.scope.includes(SCOPE_SETTINGS), "settings-Scope enthalten");
        assert(oauth.scope.includes(SCOPE_MAIL), "mail-Scope enthalten");
        assert(!oauth.scope.includes("full"), "full-Scope verboten");
        assert(!oauth.scope.includes("security"), "security-Scope verboten");
      } finally {
        restoreTimers();
      }
    },
  },
  {
    name: "OAuth Rückfall auf RFC 7591 + Wiederverwendung + kein Fallback bei invalid_scope",
    async run() {
      const env = createTestEnv({
        grantedOrigins: ["https://mail.example.com"],
        server: { allowPreregistered: false },
      });
      env.install();
      const restoreTimers = createFastTimerOverride();
      try {
        const first = await signInWithOAuth(
          { id: "acc_1", baseUrl: "https://mail.example.com", oauth: null },
          { scopeLevel: "settings" }
        );
        assert(!first.registeredScope.includes(SCOPE_MAIL), "Keine Mail-Registrierung ohne Opt-in");
        assertEqual(first.clientKind, "dynamic", "Fallback auf dynamic");
        assert(first.clientId.startsWith("swc1."), "Dynamische Client-ID beginnt mit swc1.");
        assertEqual(env.counters.register, 1, "Genau 1 Registrierung");

        const second = await signInWithOAuth(
          { id: "acc_1", baseUrl: "https://mail.example.com", oauth: first },
          { scopeLevel: "settings" }
        );
        assertEqual(second.clientId, first.clientId, "Dynamischer Client wird wiederverwendet");
        assertEqual(env.counters.register, 1, "Keine zweite Registrierung");

        env.server.preregisteredDeviceError = "invalid_scope";
        await assertRejectsCode(
          () =>
            signInWithOAuth(
              { id: "acc_1", baseUrl: "https://mail.example.com", oauth: null },
              { scopeLevel: "settings" }
            ),
          "HTTP_ERROR",
          "invalid_scope darf keinen stillen Fallback auslösen"
        );
        assertEqual(env.counters.register, 1, "Nach invalid_scope keine dynamische Registrierung");
      } finally {
        restoreTimers();
      }
    },
  },
  {
    name: "OAuth Polling-Sonderfälle (pending, slow_down, access_denied, expired_token, Abbruch)",
    async run() {
      const env = createTestEnv({ grantedOrigins: ["https://mail.example.com"] });
      env.install();
      const restoreTimers = createFastTimerOverride();
      try {
        env.server.deviceResponses = ["authorization_pending", "slow_down"];
        const okOAuth = await signInWithOAuth(
          { id: "acc_p", baseUrl: "https://mail.example.com", oauth: null },
          { scopeLevel: "settings" }
        );
        assert(okOAuth.signedIn, "Erfolg nach pending + slow_down");
        assertEqual(env.counters.tokenDevice, 3, "3 Token-Polls erwartet");

        env.server.deviceResponses = ["access_denied"];
        await assertRejectsCode(
          () =>
            signInWithOAuth(
              { id: "acc_p", baseUrl: "https://mail.example.com", oauth: null },
              { scopeLevel: "settings" }
            ),
          "OAUTH_CANCELLED",
          "access_denied → OAUTH_CANCELLED"
        );

        env.server.deviceResponses = ["expired_token"];
        await assertRejectsCode(
          () =>
            signInWithOAuth(
              { id: "acc_p", baseUrl: "https://mail.example.com", oauth: null },
              { scopeLevel: "settings" }
            ),
          "OAUTH_CANCELLED",
          "expired_token → OAUTH_CANCELLED"
        );

        env.server.deviceResponses = ["authorization_pending", "authorization_pending"];
        const controller = new AbortController();
        const polls = env.counters.tokenDevice;
        await assertRejectsCode(
          () =>
            signInWithOAuth(
              { id: "acc_p", baseUrl: "https://mail.example.com", oauth: null },
              {
                scopeLevel: "settings",
                signal: controller.signal,
                onCode: () => controller.abort(),
              }
            ),
          "OAUTH_CANCELLED",
          "AbortController → OAUTH_CANCELLED"
        );
        assertEqual(env.counters.tokenDevice, polls, "Kein Poll nach Abbruch");
      } finally {
        restoreTimers();
      }
    },
  },
  {
    name: "OAuth: geschlossenes Fenster führt zu genau einer letzten Prüfung",
    async run() {
      const baseUrl = "https://mail.example.com";
      const env = createTestEnv({ grantedOrigins: [baseUrl] });
      env.install();
      const restoreTimers = createFastTimerOverride();
      const signIn = (options) => signInWithOAuth({ id: "acc_w", baseUrl, oauth: null }, options);
      try {
        // Confirmed, then closed before the next poll.
        assert((await signIn({ isWindowClosed: () => true })).signedIn, "Bestätigung geht nicht verloren");
        assertEqual(env.counters.tokenDevice, 1, "Eine Token-Anfrage");
        // Closed without confirmation.
        for (const answer of ["authorization_pending", "slow_down"]) {
          env.server.deviceResponses = [answer, answer, answer];
          const before = env.counters.tokenDevice;
          await assertRejectsCode(() => signIn({ isWindowClosed: () => true }), "OAUTH_CANCELLED", "Ohne Bestätigung abgebrochen");
          assertEqual(env.counters.tokenDevice - before, 1, "Genau eine letzte Prüfung");
        }
      } finally {
        restoreTimers();
      }
    },
  },
  {
    name: "OAuth: kurzer Netz- oder Serverausfall beendet die Anmeldung nicht",
    async run() {
      const baseUrl = "https://mail.example.com";
      const env = createTestEnv({ grantedOrigins: [baseUrl] });
      env.install();
      const restoreTimers = createFastTimerOverride();
      const fetchNow = globalThis.fetch;
      const waits = [];
      const setNow = globalThis.setTimeout;
      globalThis.setTimeout = (fn, ms, ...args) => {
        // Polling starts at 1000 here; 15000 is the request timeout.
        if (ms >= 5000 && ms !== 15000) waits.push(ms);
        return setNow(fn, Math.min(ms, 1), ...args);
      };
      const signIn = (options) => signInWithOAuth({ id: "acc_n", baseUrl, oauth: null }, options);
      try {
        const broken = ["netz", 503, "netz"];
        globalThis.fetch = async (url, init) => {
          if (!String(url).endsWith("/auth/token") || !broken.length) return fetchNow(url, init);
          const kind = broken.shift();
          if (kind === "netz") throw new TypeError("Verbindung getrennt");
          return { ok: false, status: kind, json: async () => { throw new Error("HTML"); }, text: async () => "" };
        };
        assert((await signIn()).signedIn, "Anmeldung gelingt nach drei Ausfällen");
        assertEqual(broken.length, 0, "Alle Ausfälle durchlaufen");
        assertEqual(waits.join(), "6000,11000,16000", "Abstand wächst");
        // The last check after closing the window does not go on forever.
        globalThis.fetch = async (url, init) => {
          if (String(url).endsWith("/auth/token")) throw new TypeError("Verbindung getrennt");
          return fetchNow(url, init);
        };
        await assertRejectsCode(() => signIn({ isWindowClosed: () => true }), "NETWORK_ERROR", "Letzte Prüfung scheitert");
      } finally {
        globalThis.fetch = fetchNow;
        globalThis.setTimeout = setNow;
        restoreTimers();
      }
    },
  },
  {
    name: "Erstellen: nur ein ungewisses Ergebnis weist auf eine mögliche Adresse hin",
    run: () => withTestAccount(async ({ env, profile, respond }) => {
      const fetchNow = globalThis.fetch;
      const attempt = async (code) => assertRejectsCode(() => createMaskedEmail(profile, {}), code, "Erstellen scheitert");
      const hint = "Möglicherweise wurde die Tarnadresse trotzdem erstellt.";
      globalThis.fetch = async (url, init) => {
        const response = await fetchNow(url, init);
        if (url.endsWith("/jmap/api")) throw new TypeError("Verbindung getrennt");
        return response;
      };
      const lost = await attempt("NETWORK_ERROR");
      assert(lost.outcomeUnknown && lost.message.includes(hint), "Hinweis bei verlorener Antwort");
      assertEqual(env.server.maskedEmails.length, 2, "Adresse ist wirklich entstanden");
      respond(() => [["x:MaskedEmail/set", { notCreated: { new1: { type: "overQuota" } } }, "s1"]]);
      const refused = await attempt("SET_ERROR");
      assert(!refused.outcomeUnknown && !refused.message.includes(hint), "Klare Ablehnung ohne Hinweis");
      // Offline while the login is renewed: the create request was never sent.
      const access = (await chrome.storage.session.get("tarnpostOAuthAccess")).tarnpostOAuthAccess;
      access[profile.id].expiresAt = 1;
      await chrome.storage.session.set({ tarnpostOAuthAccess: access });
      globalThis.fetch = async () => { throw new TypeError("offline"); };
      const unsent = await attempt("NETWORK_ERROR");
      assert(!unsent.outcomeUnknown && !unsent.message.includes(hint), "Nicht gesendet, kein Hinweis");
    }),
  },
  {
    name: "Erstellen: vom Browser wiederholte Anfragen hinterlassen genau eine Adresse",
    run: () => withTestAccount(async ({ env, profile }) => {
      const fetchNow = globalThis.fetch;
      const request = { description: "Shop", forDomain: "https://shop.example.org" };
      const isCreate = (url, init) => url.endsWith("/jmap/api") && init.body.includes('"create"');
      const stored = () => env.server.maskedEmails;
      let creates = 0;
      // The browser repeats the request; `lose` drops the last answer as well.
      const repeat = (times, { lose = false, change = (data) => data } = {}) => {
        creates = 0;
        globalThis.fetch = async (url, init) => {
          if (!isCreate(url, init)) return fetchNow(url, init);
          creates++;
          let response;
          for (let i = 0; i < times; i++) response = await fetchNow(url, init);
          if (lose) throw new TypeError("Verbindung getrennt");
          const data = change(await response.json());
          return { ok: true, status: 200, json: async () => data };
        };
      };
      // Same details, created deliberately: must never be mistaken for a twin.
      const own = await createMaskedEmail(profile, request);
      const start = stored().length;
      const check = async (label) => {
        const created = await createMaskedEmail(profile, request);
        assertEqual(stored().length, start + 1, `${label}: genau eine neue Adresse`);
        assert(stored().some((m) => m.id === created.id && m.email === created.email), `${label}: gemeldete Adresse existiert`);
        assert(stored().some((m) => m.id === own.id), `${label}: gleichartige eigene Adresse bleibt`);
        assertEqual(creates, 1, `${label}: Tarnpost sendet nur einmal`);
        await deleteMaskedEmail(profile, created.id);
      };
      repeat(1);
      await check("Ohne Wiederholung");
      repeat(2);
      await check("Eine Wiederholung");
      repeat(3, { lose: true });
      await check("Drei Ausführungen ohne Antwort");
      // The first run used up the quota, so only the repetition is refused.
      repeat(1, { change: (data) => {
        data.methodResponses[0][1] = { notCreated: { new1: { type: "overQuota" } } };
        return data;
      } });
      await check("Wiederholung abgelehnt");
      // Reading the newest addresses fails: the create itself still counts.
      repeat(1, { change: (data) => {
        data.methodResponses[1] = ["error", { type: "requestTooLarge" }, "q1"];
        data.methodResponses[2] = ["error", { type: "invalidResultReference" }, "g1"];
        return data;
      } });
      await check("Mitlesen scheitert");
      const marks = env.requests.map((entry) => /Tarnpost [0-9a-f]{16}/.exec(entry.body || "")?.[0]).filter(Boolean);
      assertEqual(new Set(marks).size, 6, "Jeder Klick hat ein eigenes Kennzeichen");
    }),
  },
  {
    name: "Liste laden löscht nie eine Adresse, auch keine mit gleichem Kennzeichen",
    run: () => withTestAccount(async ({ env, profile }) => {
      const mark = "Tarnpost 0123456789abcdef";
      const second = "2026-12-22T08:59:49Z";
      const twins = {
        // Real Stalwart ids: digits sort after letters, "...9k3qa" is newer.
        "Zwillinge aus derselben Sekunde": [
          { id: "jurqjac9k3qa", email: "neu@beispiel.de", enable: true, createdBy: mark, createdAt: second },
          { id: "jurqjactk3aa", email: "alt@beispiel.de", enable: true, createdBy: mark, createdAt: second },
        ],
        "Nutzer verwendet die ältere und hat die neuere deaktiviert": [
          { id: "b2", email: "b@beispiel.de", enable: false, createdBy: mark, createdAt: "2026-12-22T08:59:50Z" },
          { id: "a1", email: "a@beispiel.de", enable: true, createdBy: mark, createdAt: second },
        ],
      };
      for (const [name, rows] of Object.entries(twins)) {
        env.server.maskedEmails = rows.map((row) => ({ ...row }));
        const { items } = await listMaskedEmails(profile);
        assertEqual(env.server.maskedEmails.length, 2, name);
        assertEqual(items.length, 2, `${name}: beide sichtbar`);
      }
    }),
  },
  {
    name: "Erstellen: verspäteter Zwilling kostet nicht die ausgehändigte Adresse",
    run: () => withTestAccount(async ({ env, profile }) => {
      const created = await createMaskedEmail(profile, { description: "Shop" });
      const row = env.server.maskedEmails.find((m) => m.id === created.id);
      row.createdAt = "2026-12-22T08:59:49Z";
      // The first, stuck request is executed only after the user got the address.
      env.server.maskedEmails.unshift({
        ...row, id: "zz9", email: "spaet@beispiel.de", createdAt: "2026-12-22T08:59:51Z",
      });
      await listMaskedEmails(profile);
      assert(env.server.maskedEmails.some((m) => m.id === created.id), "Ausgehändigte Adresse bleibt");
    }),
  },
  {
    name: "Erstellen: verlorene Antwort wird auch hinter elf neueren Adressen gefunden",
    run: () => withTestAccount(async ({ env, profile }) => {
      const fetchNow = globalThis.fetch;
      let dropped = false;
      globalThis.fetch = async (url, init) => {
        const response = await fetchNow(url, init);
        if (!dropped && url.endsWith("/jmap/api") && init.body.includes('"create"')) {
          dropped = true;
          // Eleven newer addresses appear before Tarnpost searches by mark.
          for (let i = 0; i < 11; i++) {
            env.server.maskedEmails.unshift({ id: `zw${i}`, email: `zw${i}@beispiel.de`, enable: true });
          }
          throw new TypeError("Verbindung getrennt");
        }
        return response;
      };
      const created = await createMaskedEmail(profile, { description: "Shop" });
      assert(created?.email, "Erstellte Adresse wird trotz neuerer Einträge gefunden");
      assert(env.server.maskedEmails.some((m) => m.id === created.id), "Gemeldete Adresse existiert");
    }),
  },
  {
    name: "Erstellen: langsamer Vorgang löscht keinen schon sichtbaren Zwilling",
    run: () => withTestAccount(async ({ env, profile }) => {
      const fetchNow = globalThis.fetch;
      const now = Date.now;
      try {
        // The browser repeats the request; the answer comes late or never.
        for (const [name, lost, delay, expected] of [
          ["späte Antwort", false, 10000, 2],
          ["Zeitüberschreitung", true, 15000, 2],
          ["schnelle Antwort", false, 300, 1],
          ["schneller Abriss", true, 300, 1],
        ]) {
          let late = 0;
          Date.now = () => now() + late;
          const before = env.server.maskedEmails.length;
          globalThis.fetch = async (url, init) => {
            if (!url.endsWith("/jmap/api") || !init.body.includes('"create"')) return fetchNow(url, init);
            await fetchNow(url, init);
            const response = await fetchNow(url, init);
            late = delay;
            if (lost) throw new TypeError("Verbindung getrennt");
            return response;
          };
          const created = await createMaskedEmail(profile, { description: "Shop" });
          assertEqual(env.server.maskedEmails.length - before, expected, name);
          assert(env.server.maskedEmails.some((m) => m.id === created.id), `${name}: gemeldete Adresse existiert`);
        }
      } finally {
        Date.now = now;
        globalThis.fetch = fetchNow;
      }
    }),
  },
  {
    name: "Erstellen: Uhrsprung rückwärts verlängert die Aufräumfrist nicht",
    run: () => withTestAccount(async ({ env, profile }) => {
      const fetchNow = globalThis.fetch;
      const now = Date.now;
      const perf = globalThis.performance;
      const perfNow = perf?.now?.bind(perf);
      try {
        // The browser repeats the request; while it runs, the wall clock
        // jumps back an hour, but 10 s really pass (monotonic clock).
        let jumped = false;
        globalThis.fetch = async (url, init) => {
          if (!url.endsWith("/jmap/api") || !init.body.includes('"create"')) return fetchNow(url, init);
          await fetchNow(url, init);
          const response = await fetchNow(url, init);
          if (!jumped) {
            jumped = true;
            const wall = now();
            Date.now = () => wall - 3600000;
            if (perf) perf.now = () => perfNow() + 10000;
          }
          return response;
        };
        const before = env.server.maskedEmails.length;
        const created = await createMaskedEmail(profile, { description: "Shop" });
        assertEqual(env.server.maskedEmails.length - before, 2, "Beide Zwillinge bleiben trotz Uhrsprung stehen");
        assert(env.server.maskedEmails.some((m) => m.id === created.id), "Gemeldete Adresse existiert");
      } finally {
        Date.now = now;
        if (perf && perfNow) perf.now = perfNow;
        globalThis.fetch = fetchNow;
      }
    }),
  },
  {
    name: "Feldvorschläge: abgelehnte Anmeldung führt direkt zu „Neu anmelden“",
    run: () => withTestAccount(async ({ env, profile }) => {
      env.grantOrigin("https://*/*");
      await saveSettings({ fieldSuggestions: true });
      const url = "https://shop.example.org";
      const sender = { tab: { url }, url, frameId: 0 };
      await workerMessage({ type: "tarnpost:prefs" }, sender);
      const opened = [];
      chrome.tabs.create = async (tab) => { opened.push(tab.url); };
      let plain = 0;
      chrome.runtime.openOptionsPage = () => { plain++; };
      await chrome.storage.session.set({ [AUTH_BLOCK_KEY]: [getAuthKey(profile)] });
      const refused = await workerMessage({ type: "tarnpost:lookup" }, sender);
      assert(!refused.ok && refused.needsOptions && refused.needsLogin, "Panel erfährt von der abgelehnten Anmeldung");
      await workerMessage({ type: "tarnpost:openOptions", relogin: true }, sender);
      assertEqual(opened.length, 1, "Ein Tab geöffnet");
      assert(opened[0].endsWith(`src/options/options.html?account=${profile.id}&action=relogin`), "Ziel ist die Neuanmeldung");
      await workerMessage({ type: "tarnpost:openOptions" }, sender);
      assertEqual(`${opened.length}/${plain}`, "1/1", "Sonst öffnen sich die normalen Einstellungen");
    }),
  },
  {
    name: "Feldvorschläge: Neuanmeldung öffnet das Konto aus der Fehlermeldung, nicht das inzwischen aktive",
    run: () => withTestAccount(async ({ env, profile }) => {
      env.grantOrigin("https://*/*");
      await saveSettings({ fieldSuggestions: true });
      const { profile: other } = await addProfile({
        baseUrl: profile.baseUrl, username: "bob@beispiel.de",
        authType: "password", password: "synthetisch",
      });
      const url = "https://shop.example.org";
      const sender = { tab: { url }, url, frameId: 0 };
      await chrome.storage.session.set({ [AUTH_BLOCK_KEY]: [getAuthKey(profile)] });
      const refused = await workerMessage({ type: "tarnpost:lookup" }, sender);
      assert(!refused.ok && refused.needsLogin, "Panel erfährt von der abgelehnten Anmeldung");
      assertEqual(refused.profileId, profile.id, "Fehlermeldung nennt das Konto, zu dem sie gehört");
      // The user switches the active account while the panel is still open.
      await setActiveProfileId(other.id);
      const opened = [];
      chrome.tabs.create = async (tab) => { opened.push(tab.url); };
      await workerMessage(
        { type: "tarnpost:openOptions", relogin: true, profileId: refused.profileId },
        sender
      );
      assertEqual(opened.length, 1, "Ein Tab geöffnet");
      assert(
        opened[0].endsWith(`src/options/options.html?account=${profile.id}&action=relogin`),
        "Neuanmeldung gilt dem Konto aus der Fehlermeldung, nicht dem inzwischen aktiven"
      );
    }),
  },
  {
    name: "OAuth: letzte Prüfung nach Fenster-Schließen ohne Wartezeit",
    async run() {
      const baseUrl = "https://mail.example.com";
      const env = createTestEnv({ grantedOrigins: [baseUrl] });
      env.install();
      const waits = [];
      const setNow = globalThis.setTimeout;
      globalThis.setTimeout = (fn, ms, ...args) => {
        if (ms >= 1000 && ms !== 15000) waits.push(ms);
        return setNow(fn, Math.min(ms, 1), ...args);
      };
      try {
        const oauth = await signInWithOAuth(
          { id: "acc_fast", baseUrl, oauth: null },
          { isWindowClosed: () => true }
        );
        assert(oauth.signedIn, "Bestätigung wird übernommen");
        assertEqual(waits.length, 0, "Kein Poll-Intervall vor der letzten Prüfung");
        assertEqual(env.counters.tokenDevice, 1, "Genau eine Token-Anfrage");
      } finally {
        globalThis.setTimeout = setNow;
      }
    },
  },
  {
    name: "Löschen: wiederholte oder verlorene Anfragen melden keinen falschen Fehler",
    run: () => withTestAccount(async ({ env, profile, respond }) => {
      const fetchNow = globalThis.fetch;
      const ids = () => env.server.maskedEmails.map((m) => m.id).join();
      const isDelete = (url, init) => url.endsWith("/jmap/api") && init.body.includes('"destroy"');
      const fill = () => { env.server.maskedEmails = ["a", "b"].map((id) => ({ id, email: `${id}@beispiel.de`, enable: true })); };
      let sent = 0;
      // The answer gets lost after `lost` deletions that did happen.
      const lose = (lost) => {
        fill();
        sent = 0;
        globalThis.fetch = async (url, init) => {
          const response = await fetchNow(url, init);
          if (isDelete(url, init) && ++sent <= lost) throw new TypeError("Verbindung getrennt");
          return response;
        };
      };
      lose(1);
      await deleteMaskedEmail(profile, "a");
      assertEqual(`${ids()}/${sent}`, "b/2", "Nach verlorener Antwort einmal wiederholt");
      lose(9);
      await assertRejectsCode(() => deleteMaskedEmail(profile, "a"), "NETWORK_ERROR", "Dauerhaft getrennt");
      assertEqual(sent, 2, "Höchstens eine Wiederholung");
      const refuse = (type) => respond(() => [["x:MaskedEmail/set", { notDestroyed: { a: { type } } }, "d1"]]);
      refuse("notFound");
      assertEqual((await deleteMaskedEmail(profile, "a")).id, "a", "Schon gelöscht gilt als gelöscht");
      refuse("forbidden");
      await assertRejectsCode(() => deleteMaskedEmail(profile, "a"), "SET_ERROR", "Echte Ablehnung bleibt ein Fehler");
    }),
  },
  {
    name: "Leak-Check gibt nur nach echter Prüfung Entwarnung",
    run() {
      const item = { email: "shop@beispiel.de", forDomain: "https://shop.example.org", enable: true };
      const mail = (from, to) => ({ from: [{ name: "", email: from }], recipients: [{ email: to }], receivedAt: "2026-12-01T10:00:00Z" });
      const verdict = (items, mails, truncated = false) => leakVerdict(analyzeLeaks(items, mails), truncated);
      const good = mail("info@shop.example.org", item.email);
      assertEqual(verdict([item], []), "unknown", "Keine Mails");
      assertEqual(verdict([item], [mail("a@b.example", "ich@beispiel.de")]), "unknown", "Keine Mail an Tarnadressen");
      assertEqual(verdict([{ ...item, forDomain: "" }], [good]), "unknown", "Nur Adressen ohne Website");
      assertEqual(verdict([item], [good]), "clear", "Vollständig geprüft");
      assertEqual(verdict([item], [good], true), "partial", "Abgeschnitten");
      assertEqual(verdict([item], [mail("x@fremd.example", item.email)], true), "suspicious", "Auffällig");
    },
  },
  {
    name: "Token-Erneuerung mit Rotation & parallelen Aufrufen (exakt 1 Refresh dank Lock)",
    async run() {
      const env = createTestEnv({ grantedOrigins: ["https://mail.example.com"] });
      env.install();
      env.server.refreshDelayMs = 20;
      const restoreTimers = createFastTimerOverride();
      try {
        const oauth = await signInWithOAuth(
          { id: "acc_lock", baseUrl: "https://mail.example.com", oauth: null },
          { scopeLevel: "settings" }
        );
        const { profile } = await addProfile({
          id: "acc_lock",
          baseUrl: "https://mail.example.com",
          username: "alice@beispiel.de",
          authType: "oauth",
          oauth,
        });
        const oldRefresh = profile.oauth.refreshToken;
        // Expire cached access token
        await chrome.storage.session.set({
          tarnpostOAuthAccess: {
            acc_lock: {
              token: "at_expired",
              expiresAt: Date.now() - 1000,
              baseUrl: "https://mail.example.com",
              clientId: profile.oauth.clientId,
            },
          },
        });

        const [t1, t2, t3] = await Promise.all([
          getAccessToken(profile),
          getAccessToken(profile),
          getAccessToken(profile),
        ]);
        assertEqual(t1, t2, "Alle parallelen Aufrufe erhalten denselben neuen Token");
        assertEqual(t2, t3, "Alle parallelen Aufrufe erhalten denselben neuen Token");
        assertEqual(env.counters.tokenRefresh, 1, "Exakt 1 Refresh-Request trotz 3 paralleler Aufrufe");

        const reloaded = (await loadConfig()).profiles.acc_lock;
        assert(
          reloaded.oauth.refreshToken !== oldRefresh,
          "Rotierter Refresh-Token muss persistiert sein"
        );
      } finally {
        restoreTimers();
      }
    },
  },
  {
    name: "401 bei JMAP löst einmaligen Token-Refresh + Retry aus; invalid_grant löscht Session-Token",
    async run() {
      const env = createTestEnv({ grantedOrigins: ["https://mail.example.com"] });
      env.install();
      const restoreTimers = createFastTimerOverride();
      try {
        const oauth = await signInWithOAuth(
          { id: "acc_401", baseUrl: "https://mail.example.com", oauth: null },
          { scopeLevel: "settings" }
        );
        const { profile } = await addProfile({
          id: "acc_401",
          baseUrl: "https://mail.example.com",
          username: "alice@beispiel.de",
          authType: "oauth",
          oauth,
        });
        const firstAccess = await getAccessToken(profile);
        env.server.rejectAccessTokenOnce = firstAccess;

        const list = await listMaskedEmails(profile);
        assertEqual(list.items.length, 1, "Retry nach 401 muss Tarnadressen liefern");
        assertEqual(env.counters.tokenRefresh, 1, "Genau 1 erzwungener Refresh nach 401");

        // Now simulate invalid_grant on forced refresh of the currently cached token
        const refreshedAccess = await getAccessToken(profile);
        env.server.nextRefreshError = "invalid_grant";
        await assertRejectsCode(
          () =>
            getAccessToken(profile, {
              forceRefresh: true,
              failedToken: refreshedAccess,
            }),
          "AUTH_ERROR",
          "invalid_grant → AUTH_ERROR"
        );
        const sessionData = await chrome.storage.session.get("tarnpostOAuthAccess");
        assert(
          !sessionData?.tarnpostOAuthAccess?.acc_401,
          "Access-Token muss nach invalid_grant aus session entfernt werden"
        );
      } finally {
        restoreTimers();
      }
    },
  },
  {
    name: "Server entzieht Freigabe (invalid_grant): abgemeldet statt scheinbar angemeldet",
    async run() {
      const env = createTestEnv({ grantedOrigins: ["https://mail.example.com"] });
      env.install();
      const restoreTimers = createFastTimerOverride();
      try {
        const baseUrl = "https://mail.example.com";
        const oauth = await signInWithOAuth({ id: "acc_revoked", baseUrl, oauth: null }, { scopeLevel: "settings+mail" });
        const { profile } = await addProfile({
          id: "acc_revoked", label: "Mein Konto", baseUrl, username: "alice@beispiel.de", authType: "oauth", oauth,
        });
        const token = await getAccessToken(profile);
        env.server.validRefreshTokens.clear();
        await assertRejectsCode(() => getAccessToken(profile, { forceRefresh: true, failedToken: token }), "AUTH_ERROR", "Freigabe entzogen");
        const saved = (await loadConfig()).profiles.acc_revoked;
        assertEqual(saved.oauth.signedIn, false, "signedIn muss false sein");
        assertEqual(saved.oauth.refreshToken, "", "Totes Refresh-Token muss weg sein");
        assertEqual(saved.label, "Mein Konto", "Kontoname bleibt");
        await assertRejectsCode(() => getAccessToken(saved), "AUTH_ERROR", "Weiterer Versuch");
        assertEqual(env.counters.tokenRefresh, 1, "Kein weiterer Refresh an den Server");
      } finally {
        restoreTimers();
      }
    },
  },
  {
    name: "Zweit-Domain-Freigabe pro Konto, Widerruf & Bereinigung beim Entfernen",
    async run() {
      const env = createTestEnv({
        grantedOrigins: ["https://mail1.example.com", "https://mail2.example.com"],
        server: {
          authOrigin: "https://auth.example.org",
          apiOrigin: "https://api.example.org",
        },
      });
      env.install();
      const restoreTimers = createFastTimerOverride();
      try {
        const { profile: p1 } = await addProfile({
          id: "acc_a",
          baseUrl: "https://mail1.example.com",
          username: "a@beispiel.de",
          password: "pw",
          authType: "password",
        });
        const { profile: p2 } = await addProfile({
          id: "acc_b",
          baseUrl: "https://mail2.example.com",
          username: "b@beispiel.de",
          password: "pw",
          authType: "password",
        });

        await assertRejectsCode(
          () => signInWithOAuth(p1, { scopeLevel: "settings" }),
          "API_HOST_APPROVAL",
          "Fremder OAuth-Host erfordert explizite Freigabe"
        );

        // Approve auth.example.org for both accounts
        env.grantOrigin("https://auth.example.org");
        await recordApiOriginApproval(p1.id, "https://auth.example.org");
        await recordApiOriginApproval(p2.id, "https://auth.example.org");
        // Approve api.example.org ONLY for p1
        env.grantOrigin("https://api.example.org");
        await recordApiOriginApproval(p1.id, "https://api.example.org");

        const oauthA = await signInWithOAuth(p1, { scopeLevel: "settings" });
        await revokeOAuth({ ...p1, authType: "oauth", oauth: oauthA });
        assertEqual(env.counters.revoke, 1, "Widerruf an freigegebenen Endpoint gesendet");

        // Remove p1: auth.example.org stays (needed by p2), api.example.org is cleaned up
        await removeProfile(p1.id);
        const cleanupA = await cleanupApiOriginApprovalsForProfile(p1.id);
        assert(
          cleanupA.settings.approvedApiOrigins.includes("https://auth.example.org"),
          "Geteilter Origin muss für Konto B erhalten bleiben"
        );
        assert(
          !cleanupA.settings.approvedApiOrigins.includes("https://api.example.org"),
          "Nur von Konto A genutzter Origin muss entfernt werden"
        );
        assert(
          cleanupA.revokableOrigins.includes("https://api.example.org"),
          "api.example.org muss als entfernbar gemeldet werden"
        );

        // Remove p2: all approvals cleaned up
        await removeProfile(p2.id);
        const cleanupB = await cleanupApiOriginApprovalsForProfile(p2.id);
        assertEqual(cleanupB.settings.approvedApiOrigins.length, 0, "Keine Rest-Freigaben mehr");
        assert(
          cleanupB.revokableOrigins.includes("https://auth.example.org"),
          "auth.example.org muss nach Entfernen des letzten Kontos entfernbar sein"
        );
      } finally {
        restoreTimers();
      }
    },
  },
  {
    name: "moveAccessToken & transferApiOriginApprovals bei Duplikat-Aktualisierung",
    async run() {
      const env = createTestEnv({ grantedOrigins: ["https://mail.example.com", "https://api.example.org"] });
      env.install();
      await addProfile({ id: "acc_existing", baseUrl: "https://mail.example.com", authType: "oauth",
        username: "test", oauth: { signedIn: true, clientId: "tarnpost", loginId: "new" } });
      await chrome.storage.session.set({
        tarnpostOAuthAccess: {
          acc_temp: {
            loginId: "new",
            token: "at_temp",
            expiresAt: Date.now() + 60000,
            baseUrl: "https://mail.example.com",
            clientId: "tarnpost",
          },
        },
      });
      await recordApiOriginApproval("acc_temp", "https://api.example.org");

      await moveAccessToken("acc_temp", "acc_existing");
      await transferApiOriginApprovals("acc_temp", "acc_existing");

      const sess = await chrome.storage.session.get("tarnpostOAuthAccess");
      assert(!sess.tarnpostOAuthAccess.acc_temp, "Temporärer Session-Token entfernt");
      assertEqual(sess.tarnpostOAuthAccess.acc_existing.token, "at_temp", "Session-Token übertragen");

      const settings = await loadSettings();
      assert(!settings.approvedApiOriginsByProfile.acc_temp, "Temporäre Freigabe entfernt");
      assert(
        settings.approvedApiOriginsByProfile.acc_existing?.includes("https://api.example.org"),
        "Freigabe an bestehendes Profil übertragen"
      );
    },
  },
  {
    name: "Server-Erkennung (extractEmailDomain, buildCandidateOrigins, discoverServerForEmail)",
    async run() {
      assertEqual(extractEmailDomain("alice@beispiel.de"), "beispiel.de", "Normale Domain");
      assertEqual(extractEmailDomain("ALICE@Mail.Beispiel.DE"), "mail.beispiel.de", "Kleinschreibung");
      assertEqual(extractEmailDomain("ungueltig"), null, "Ohne @ abgelehnt");
      assertEqual(extractEmailDomain("a@b@c.de"), null, "Mehrfach-@ abgelehnt");
      assertEqual(extractEmailDomain("a@localhost"), null, "Domain ohne Punkt abgelehnt");

      const c1 = buildCandidateOrigins("beispiel.de");
      assertEqual(c1.join(","), "https://mail.beispiel.de,https://beispiel.de,https://jmap.beispiel.de", "Standard-Kandidaten");
      const c2 = buildCandidateOrigins("mail.beispiel.de");
      assertEqual(c2.join(","), "https://mail.beispiel.de,https://beispiel.de", "mail-Domain plus Hauptdomain");
      const c3 = buildCandidateOrigins("jmap.beispiel.de");
      assertEqual(c3.join(","), "https://jmap.beispiel.de,https://beispiel.de", "jmap-Domain plus Hauptdomain");

      const foundMail = await discoverServerForEmail("alice@beispiel.de", {
        probeFn: async (origin) =>
          origin === "https://mail.beispiel.de"
            ? { found: true, origin, hasOAuth: true }
            : { found: false, origin },
      });
      assertEqual(foundMail.match?.origin, "https://mail.beispiel.de", "Treffer auf mail.<domain>");
      assertEqual(foundMail.match?.hasOAuth, true, "OAuth-Erkennung übernommen");

      const foundApex = await discoverServerForEmail("alice@beispiel.de", {
        probeFn: async (origin) =>
          origin === "https://beispiel.de"
            ? { found: true, origin, hasOAuth: false }
            : { found: false, origin },
      });
      assertEqual(foundApex.match?.origin, "https://beispiel.de", "Fallback auf <domain>");
      assertEqual(foundApex.match?.hasOAuth, false, "Kein OAuth erkannt");

      const foundNone = await discoverServerForEmail("alice@beispiel.de", {
        probeFn: async (origin) => ({ found: false, origin }),
      });
      assertEqual(foundNone.match, null, "Kein Treffer → null");
    },
  },
  {
    name: "CSV-Export (Formel-Injection-Schutz, UTF-8-BOM, Status, Dateiname)",
    async run() {
      const env = createTestEnv();
      env.install();
      assertEqual(escapeCsvCell("=SUM(A1:A2)"), "'=SUM(A1:A2)", "= neutralisiert");
      assertEqual(escapeCsvCell("+cmd|'/c calc'"), "'+cmd|'/c calc'", "+ neutralisiert");
      assertEqual(escapeCsvCell("-1+2"), "'-1+2", "- neutralisiert");
      assertEqual(escapeCsvCell("@mention"), "'@mention", "@ neutralisiert");
      assertEqual(escapeCsvCell('Shop, "Neu"'), '"Shop, ""Neu"""', "Komma & Quotes escaped");

      const nowMs = Date.parse("2026-12-20T12:00:00Z");
      const csv = buildMaskedEmailsCsv(
        [
          {
            email: "a@beispiel.de",
            enable: true,
            forDomain: "https://shop.example.org",
            url: "https://shop.example.org",
            description: "=evil()",
            createdAt: "2026-12-01T10:00:00Z",
            expiresAt: "",
            createdBy: "Tarnpost",
          },
          {
            email: "b@beispiel.de",
            enable: false,
            forDomain: "",
            url: "",
            description: "Alt",
            createdAt: "2026-11-01T10:00:00Z",
            expiresAt: "",
            createdBy: "Tarnpost",
          },
          {
            email: "c@beispiel.de",
            enable: true,
            forDomain: "https://temp.example.org",
            url: "",
            description: "Ablauf",
            createdAt: "2026-10-01T10:00:00Z",
            expiresAt: "2026-12-10T00:00:00Z",
            createdBy: "Tarnpost",
          },
        ],
        { nowMs }
      );
      assert(csv.startsWith("\uFEFF"), "UTF-8-BOM vorhanden");
      const lines = csv.slice(1).trim().split("\r\n");
      assertEqual(lines.length, 4, "Header + 3 Datenzeilen");
      assert(lines[1].includes("Aktiv"), "Status Aktiv");
      assert(lines[1].includes("'=evil()"), "Formel-Injection im Export entschärft");
      assert(lines[2].includes("Deaktiviert"), "Status Deaktiviert");
      assert(lines[3].includes("Abgelaufen"), "Status Abgelaufen");

      const filename = makeExportFilename(
        { label: "Privat & Büro" },
        new Date("2026-12-20T12:00:00Z")
      );
      assertEqual(filename, "tarnpost-export-privat-buero-2026-12-20.csv", "Sauberer ASCII-Dateiname");
    },
  },
  {
    name: "i18n-Hilfsfunktion t() Fallback & Platzhalter",
    async run() {
      const env = createTestEnv();
      env.install();
      assertEqual(
        t("testMissingKey", ["mail.example.com", "2"], "Host $1 ($2)"),
        "Host mail.example.com (2)",
        "Platzhalter-Ersetzung im Fallback"
      );
    },
  },
  {
    name: "Praefix-Fallback nur bei eindeutiger Praefix-Ablehnung",
    run: () => withTestAccount(async ({ profile, respond }) => {
      let calls = 0;
      respond((callsIn) => {
        calls++;
        const create = callsIn[0][1].create.new1;
        if (create.emailPrefix) {
          return [["x:MaskedEmail/set", { notCreated: { new1: { type: "invalidProperties", properties: ["emailPrefix"] } } }, "s1"]];
        }
        return [["x:MaskedEmail/set", { created: { new1: { id: "n1", email: "x@beispiel.de" } } }, "s1"]];
      }),
      assertEqual((await createMaskedEmailWithPrefixFallback(profile, { emailPrefix: "shop" })).email, "x@beispiel.de", "Ohne Praefix erstellt");
      assertEqual(calls, 2, "Genau ein zweiter Versuch");
      calls = 0;
      respond(() => { calls++; return [["x:MaskedEmail/set", { notCreated: { new1: { type: "overQuota" } } }, "s1"]]; });
      await assertRejectsCode(() => createMaskedEmailWithPrefixFallback(profile, { emailPrefix: "shop" }), "SET_ERROR", "Kein Fallback bei overQuota");
      assertEqual(calls, 1, "Kein zweiter Versuch bei unklarem Fehler");
    }),
  },
  {
    name: "Legacy-Hostfreigabe bleibt trotz Profilfreigabe eines anderen Kontos gueltig",
    async run() {
      const base = "https://mail.example.com";
      const api = "https://api.example.com";
      const env = createTestEnv({ grantedOrigins: [base, api] });
      env.install();
      await saveSettings({ approvedApiOrigins: [api], approvedApiOriginsByProfile: {} });
      await recordApiOriginApproval("anderes-profil", api);
      assertEqual(await checkServerUrl(api + "/jmap/", base, "alt-profil"), "ok", "Bestehende globale Freigabe bleibt gueltig");
    },
  },
  {
    name: "Mehrdeutige JMAP-Konten melden eigene Ursache",
    run: () => withTestAccount(async ({ env, profile }) => {
      const caps = { "urn:stalwart:jmap": {}, "urn:ietf:params:jmap:mail": {} };
      env.server.accounts = {
        a: { isPersonal: true, accountCapabilities: caps },
        b: { isPersonal: true, accountCapabilities: caps },
      };
      env.server.primaryAccounts = {};
      await assertRejectsCode(() => testConnection(profile), "AMBIGUOUS_ACCOUNT", "Eigener Fehlercode");
    }),
  },
  {
    name: "OAuth-Metadaten folgt nur Same-Origin-Weiterleitung",
    async run() {
      const base = "https://mail.example.com";
      const env = createTestEnv({ grantedOrigins: [base] });
      env.install();
      const previous = globalThis.fetch;
      try {
        let step = 0;
        globalThis.fetch = async () => {
          step++;
          if (step === 1) {
            return { ok: false, status: 307, type: "basic", headers: { get: (n) => n.toLowerCase() === "location" ? base + "/.well-known/oauth-authorization-server/" : null }, json: async () => ({}) };
          }
          return { ok: true, status: 200, type: "basic", headers: { get: () => null }, json: async () => ({ device_authorization_endpoint: base + "/auth/device", token_endpoint: base + "/auth/token" }) };
        };
        assertEqual((await fetchServerMetadata(base)).tokenEndpoint, base + "/auth/token", "Same-Origin-Weiterleitung angenommen");
        globalThis.fetch = async () => ({ ok: false, status: 307, type: "basic", headers: { get: (n) => n.toLowerCase() === "location" ? "https://evil.example.com/meta" : null }, json: async () => ({}) });
        await assertRejectsCode(() => fetchServerMetadata(base), "INVALID_RESPONSE", "Fremde Weiterleitung abgelehnt");
      } finally {
        globalThis.fetch = previous;
      }
    },
  },
  {
    name: "Instabile Pagination darf als unvollstaendig gekennzeichnet werden",
    run: () => withTestAccount(async ({ profile, respond }) => {
      let n = 0;
      respond((callsIn) => {
        n++;
        const position = callsIn[0][1].position;
        const ids = position ? ["b"] : ["a"];
        return [
          ["x:MaskedEmail/query", { ids, total: 100 + n }, "q1"],
          ["x:MaskedEmail/get", { list: ids.map((id) => ({ id, email: id + "@example.com" })) }, "g1"],
        ];
      });
      await assertRejectsCode(() => listMaskedEmails(profile), "INVALID_RESPONSE", "Standard bleibt streng");
      const partial = await listMaskedEmails(profile, { allowIncomplete: true });
      assertEqual(partial.complete, false, "Unvollstaendig gekennzeichnet");
      assertEqual(partial.items.length, 2, "Vorhandene Eintraege fuer Anzeige");
    }),
  },
  {
    name: "CSV-Schutz fuer Pipe und Prozent am Zellenanfang",
    async run() {
      const env = createTestEnv();
      env.install();
      assert(escapeCsvCell("|1+1").startsWith("'"), "Pipe entschärft");
      assert(escapeCsvCell("%1+1").startsWith("'"), "Prozent entschärft");
      assert(escapeCsvCell("Text;|1").includes(";|") === false || escapeCsvCell("Text;|1").includes(";'|"), "Pipe nach Semikolon entschärft");
    },
  },
];

if (typeof document !== "undefined") {
  TESTS.push({
    name: "Serversuche behält nur bereits genutzte Hostrechte",
    async run() {
      const { buildAddAccountCard } = await import("../src/options/add-account-form.js");
      for (const existing of [false, true]) {
        const env = createTestEnv();
        env.install();
        const baseUrl = "https://mail.example.com";
        if (existing) await addProfile({ baseUrl, username: "test", password: "example" });
        const card = buildAddAccountCard({ canCancel: true });
        document.body.appendChild(card);
        try {
          const field = card.querySelector("#add-discoverEmail");
          field.value = "name@example.com";
          field.nextElementSibling.click();
          for (let i = 0; i < 50 && field.nextElementSibling.disabled; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          assertEqual(card.querySelector("#add-baseUrl").value, baseUrl, "Erkannter Server");
          assertEqual(env.getGrantedOrigins().join(), existing ? baseUrl : "", "Unbenutzte Rechte zurückgegeben");
        } finally {
          card.remove();
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    },
  });
  TESTS.push({
    name: "Feldklassifizierung DE/EN: Empfaenger aus, Registrierung an",
    async run() {
      const env = createTestEnv();
      env.install();
      const classify = { isEmailField(input) {
        input.focus();
        return insertFromPopup(location.origin, "test@example.org");
      } };
      const host = document.createElement("div");
      document.body.appendChild(host);
      const field = (html) => {
        host.innerHTML = "";
        host.innerHTML = html;
        return host.querySelector("input");
      };
      try {
        assertEqual(classify.isEmailField(field('<label>Empfänger <input type="email" name="recipient"></label>')), false, "DE Empfaenger type=email aus");
        assertEqual(classify.isEmailField(field('<label>An: <input type="email" name="an"></label>')), false, "DE An aus");
        assertEqual(classify.isEmailField(field('<label>To <input type="email" name="to-field"></label>')), false, "EN To aus");
        assertEqual(classify.isEmailField(field('<input type="email" name="cc" aria-label="CC">')), false, "CC aus");
        assertEqual(classify.isEmailField(field('<input type="email" name="bcc" aria-label="BCC">')), false, "BCC aus");
        assertEqual(classify.isEmailField(field('<label>Suche <input type="email" name="q"></label>')), false, "Suche aus");
        assertEqual(classify.isEmailField(field('<label>E-Mail-Adresse des Freundes <input type="email" name="friend"></label>')), false, "Fremde Kontaktadresse aus");
        assertEqual(classify.isEmailField(field('<label>E-Mail-Adresse <input type="email" name="email"></label>')), true, "DE Registrierung an");
        assertEqual(classify.isEmailField(field('<label>Your email address <input type="email" name="email"></label>')), true, "EN Registrierung an");
        assertEqual(classify.isEmailField(field('<label>Sign up to our newsletter <input type="text" name="email" placeholder="Email"></label>')), true, "EN Newsletter mit to-Satz an");
        assertEqual(classify.isEmailField(field('<label>Anmeldung: E-Mail <input type="text" name="email"></label>')), true, "DE Anmeldung an");
      } finally {
        host.remove();
      }
    },
  });
  TESTS.push({
    name: "Popup: kein Export und kein Ueberschreiben waehrend Cache-Aktualisierung",
    async run() {
      const baseUrl = "https://mail.example.com";
      const env = createTestEnv({ grantedOrigins: [baseUrl] });
      env.install();
      const { signInWithOAuth } = await import("../src/lib/oauth.js");
      const oauth = await signInWithOAuth({ id: "popuprace", baseUrl }, { scopeLevel: "settings" });
      await addProfile({ id: "popuprace", baseUrl, username: env.server.username, authType: "oauth", oauth });
      const liveItem = { id: "old1", email: "alt@example.com", forDomain: "https://shop.example.org", url: "", description: "Alt", enable: true, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null };
      env.server.maskedEmails = [liveItem];
      const stale = [{ ...liveItem }];
      const fakeFetch = globalThis.fetch;
      window.__popupChrome = chrome;
      await seedList("popuprace", stale);
      window.__popupFetch = async (url, init) => {
        let calls = null;
        try { calls = JSON.parse(init?.body || "{}").methodCalls; } catch { calls = null; }
        if (String(url).endsWith("/jmap/api") && calls?.some((c) => c[0] === "x:MaskedEmail/set")) {
          const patch = calls.find((c) => c[0] === "x:MaskedEmail/set")[1].update?.old1;
          if (patch && typeof patch.enable === "boolean") liveItem.enable = patch.enable;
          return { ok: true, status: 200, json: async () => ({ methodResponses: [["x:MaskedEmail/set", { updated: { old1: {} } }, "u1"]] }) };
        }
        if (String(url).endsWith("/jmap/api")) {
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        return fakeFetch(url, init);
      };
      const popupUrl = new URL("../src/popup/popup.html", location.href).href;
      const html = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", popupUrl);
        xhr.onload = () => resolve(xhr.responseText);
        xhr.onerror = () => reject(new Error("popup.html nicht ladbar"));
        xhr.send();
      });
      const origin = new URL(popupUrl).origin;
      const doc = html.replace(
        '<script type="module" src="popup.js"></script>',
        "<script>window.chrome = parent.__popupChrome; window.fetch = parent.__popupFetch;</" + "script>" +
        `<script type="module" src="${origin}/src/popup/popup.js"></` + "script>"
      );
      const iframe = document.createElement("iframe");
      iframe.srcdoc = doc;
      document.body.appendChild(iframe);
      const waitFor = async (fn, label) => {
        for (let i = 0; i < 100; i++) {
          if (fn()) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("Timeout: " + label);
      };
      try {
        const idoc = () => iframe.contentDocument;
        await waitFor(() => idoc()?.querySelector("#listContainer li"), "Cache-Anzeige erscheint");
        assertEqual(idoc().querySelector("#exportBtn").disabled, true, "Export waehrend Aktualisierung gesperrt");
        const buttons = () => [...idoc().querySelectorAll("#listContainer button")];
        const toggle = buttons().find((b) => b.textContent.trim() === "Deaktivieren");
        assert(toggle, "Deaktivieren-Knopf vorhanden");
        toggle.click();
        await waitFor(
          () => buttons().some((b) => b.textContent.trim() === "Aktivieren"),
          "Deaktivierung sichtbar"
        );
        // The delayed live answer (pre-toggle snapshot) arrives afterwards.
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert(
          buttons().some((b) => b.textContent.trim() === "Aktivieren"),
          "Live-Antwort darf Deaktivierung nicht rueckgaengig machen"
        );
        // After the write, a batched reload restores a consistent state:
        // the updating marker and the export block must not stick forever.
        await waitFor(
          () => idoc().querySelector("#exportBtn").disabled === false,
          "Export nach automatischer Aktualisierung wieder frei"
        );
      } finally {
        iframe.remove();
        delete window.__popupChrome;
        delete window.__popupFetch;
      }
    },
  });
  TESTS.push({
    name: "Popup: Live-Antwort waehrend laufender Deaktivierung verwirft sie nicht",
    async run() {
      const baseUrl = "https://mail.example.com";
      const env = createTestEnv({ grantedOrigins: [baseUrl] });
      env.install();
      const { signInWithOAuth } = await import("../src/lib/oauth.js");
      const oauth = await signInWithOAuth({ id: "popuprace2", baseUrl }, { scopeLevel: "settings" });
      await addProfile({ id: "popuprace2", baseUrl, username: env.server.username, authType: "oauth", oauth });
      const liveItem = { id: "old1", email: "alt@example.com", forDomain: "https://shop.example.org", url: "", description: "Alt", enable: true, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null };
      env.server.maskedEmails = [liveItem];
      const fakeFetch = globalThis.fetch;
      window.__popupChrome = chrome;
      await seedList("popuprace2", [{ ...liveItem }]);
      window.__popupFetch = async (url, init) => {
        let calls = null;
        try { calls = JSON.parse(init?.body || "{}").methodCalls; } catch { calls = null; }
        if (String(url).endsWith("/jmap/api") && calls?.some((c) => c[0] === "x:MaskedEmail/set")) {
          await new Promise((resolve) => setTimeout(resolve, 260));
          const patch = calls.find((c) => c[0] === "x:MaskedEmail/set")[1].update?.old1;
          if (patch && typeof patch.enable === "boolean") liveItem.enable = patch.enable;
          return { ok: true, status: 200, json: async () => ({ methodResponses: [["x:MaskedEmail/set", { updated: { old1: {} } }, "u1"]] }) };
        }
        if (String(url).endsWith("/jmap/api")) {
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        return fakeFetch(url, init);
      };
      const popupUrl = new URL("../src/popup/popup.html", location.href).href;
      const html = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", popupUrl);
        xhr.onload = () => resolve(xhr.responseText);
        xhr.onerror = () => reject(new Error("popup.html nicht ladbar"));
        xhr.send();
      });
      const origin = new URL(popupUrl).origin;
      const doc = html.replace(
        '<script type="module" src="popup.js"></script>',
        "<script>window.chrome = parent.__popupChrome; window.fetch = parent.__popupFetch;</" + "script>" +
        `<script type="module" src="${origin}/src/popup/popup.js"></` + "script>"
      );
      const iframe = document.createElement("iframe");
      iframe.srcdoc = doc;
      document.body.appendChild(iframe);
      const waitFor = async (fn, label, rounds = 200) => {
        for (let i = 0; i < rounds; i++) {
          if (fn()) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("Timeout: " + label);
      };
      try {
        const idoc = () => iframe.contentDocument;
        const buttons = () => [...idoc().querySelectorAll("#listContainer button")];
        await waitFor(() => idoc()?.querySelector("#listContainer li"), "Cache-Anzeige erscheint");
        const toggle = buttons().find((b) => b.textContent.trim() === "Deaktivieren");
        assert(toggle, "Deaktivieren-Knopf vorhanden");
        toggle.click();
        // The live list (120 ms) replaces the items while the write (260 ms)
        // is still running; the completed write must land on the current entry.
        await waitFor(
          () => buttons().some((b) => b.textContent.trim() === "Aktivieren"),
          "Deaktivierung bleibt nach Live-Antwort waehrend des Schreibens sichtbar"
        );
        await waitFor(
          () => idoc().querySelector("#exportBtn").disabled === false,
          "Export nach automatischer Aktualisierung wieder frei"
        );
      } finally {
        iframe.remove();
        delete window.__popupChrome;
        delete window.__popupFetch;
      }
    },
  });
  TESTS.push({
    name: "Popup: stilles Nachladen erhaelt Bearbeitung und laedt nicht doppelt",
    async run() {
      const baseUrl = "https://mail.example.com";
      const env = createTestEnv({ grantedOrigins: [baseUrl] });
      env.install();
      const { signInWithOAuth } = await import("../src/lib/oauth.js");
      const oauth = await signInWithOAuth({ id: "popuprace3", baseUrl }, { scopeLevel: "settings" });
      await addProfile({ id: "popuprace3", baseUrl, username: env.server.username, authType: "oauth", oauth });
      const liveItem = { id: "old1", email: "alt@example.com", forDomain: "https://shop.example.org", url: "", description: "Alt", enable: true, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null };
      env.server.maskedEmails = [liveItem];
      const fakeFetch = globalThis.fetch;
      window.__popupChrome = chrome;
      await seedList("popuprace3", [{ ...liveItem }]);
      let listCalls = 0;
      window.__popupFetch = async (url, init) => {
        let calls = null;
        try { calls = JSON.parse(init?.body || "{}").methodCalls; } catch { calls = null; }
        if (String(url).endsWith("/jmap/api") && calls?.some((c) => c[0] === "x:MaskedEmail/set")) {
          const patch = calls.find((c) => c[0] === "x:MaskedEmail/set")[1].update?.old1;
          if (patch && typeof patch.enable === "boolean") liveItem.enable = patch.enable;
          return { ok: true, status: 200, json: async () => ({ methodResponses: [["x:MaskedEmail/set", { updated: { old1: {} } }, "u1"]] }) };
        }
        if (String(url).endsWith("/jmap/api")) {
          listCalls++;
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        return fakeFetch(url, init);
      };
      const popupUrl = new URL("../src/popup/popup.html", location.href).href;
      const html = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", popupUrl);
        xhr.onload = () => resolve(xhr.responseText);
        xhr.onerror = () => reject(new Error("popup.html nicht ladbar"));
        xhr.send();
      });
      const origin = new URL(popupUrl).origin;
      const doc = html.replace(
        '<script type="module" src="popup.js"></script>',
        "<script>window.chrome = parent.__popupChrome; window.fetch = parent.__popupFetch;</" + "script>" +
        `<script type="module" src="${origin}/src/popup/popup.js"></` + "script>"
      );
      const iframe = document.createElement("iframe");
      iframe.srcdoc = doc;
      document.body.appendChild(iframe);
      const waitFor = async (fn, label, rounds = 200) => {
        for (let i = 0; i < rounds; i++) {
          if (fn()) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("Timeout: " + label);
      };
      try {
        const idoc = () => iframe.contentDocument;
        const buttons = () => [...idoc().querySelectorAll("#listContainer button")];
        await waitFor(() => idoc()?.querySelector("#listContainer li"), "Cache-Anzeige erscheint");
        const toggle1 = buttons().find((b) => b.textContent.trim() === "Deaktivieren");
        assert(toggle1, "Deaktivieren-Knopf vorhanden");
        toggle1.click();
        await waitFor(() => buttons().some((b) => b.textContent.trim() === "Aktivieren"), "Erste Deaktivierung sichtbar");
        // Manual refresh inside the 300 ms window must not double the load.
        const beforeRefresh = listCalls;
        idoc().querySelector("#refreshBtn").click();
        await new Promise((resolve) => setTimeout(resolve, 900));
        assertEqual(listCalls - beforeRefresh, 1, "Nur ein Ladevorgang trotz manuellem Aktualisieren im Fenster");
        // Second write schedules the silent reload; start editing right away.
        const toggle2 = buttons().find((b) => b.textContent.trim() === "Aktivieren");
        assert(toggle2, "Aktivieren-Knopf vorhanden");
        toggle2.click();
        await waitFor(() => buttons().some((b) => b.textContent.trim() === "Deaktivieren"), "Erneute Aktivierung sichtbar");
        const editBtn = buttons().find((b) => b.textContent.trim() === "Bearbeiten");
        assert(editBtn, "Bearbeiten-Knopf vorhanden");
        editBtn.click();
        const descInput = idoc().querySelector(".edit-panel input");
        assert(descInput, "Bearbeitungsfeld vorhanden");
        descInput.value = "Nicht verlieren";
        await new Promise((resolve) => setTimeout(resolve, 800));
        const stillThere = idoc().querySelector(".edit-panel input");
        assert(stillThere, "Bearbeitungsformular bleibt offen");
        assertEqual(stillThere.value, "Nicht verlieren", "Ungespeicherte Eingabe bleibt erhalten");
        assert(idoc().querySelector("#listContainer li"), "Liste bleibt sichtbar");
      } finally {
        iframe.remove();
        delete window.__popupChrome;
        delete window.__popupFetch;
      }
    },
  });
  TESTS.push({
    name: "Popup: Bearbeitung beim ersten Live-Update nach Cache-Anzeige bleibt erhalten",
    async run() {
      const baseUrl = "https://mail.example.com";
      const env = createTestEnv({ grantedOrigins: [baseUrl] });
      env.install();
      const { signInWithOAuth } = await import("../src/lib/oauth.js");
      const oauth = await signInWithOAuth({ id: "popuprace4", baseUrl }, { scopeLevel: "settings" });
      await addProfile({ id: "popuprace4", baseUrl, username: env.server.username, authType: "oauth", oauth });
      const liveItem = { id: "old1", email: "alt@example.com", forDomain: "https://shop.example.org", url: "", description: "Alt", enable: true, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null };
      env.server.maskedEmails = [liveItem];
      const fakeFetch = globalThis.fetch;
      window.__popupChrome = chrome;
      await seedList("popuprace4", [{ ...liveItem }]);
      window.__popupFetch = async (url, init) => {
        if (String(url).endsWith("/jmap/api")) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        return fakeFetch(url, init);
      };
      const popupUrl = new URL("../src/popup/popup.html", location.href).href;
      const html = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", popupUrl);
        xhr.onload = () => resolve(xhr.responseText);
        xhr.onerror = () => reject(new Error("popup.html nicht ladbar"));
        xhr.send();
      });
      const origin = new URL(popupUrl).origin;
      const doc = html.replace(
        '<script type="module" src="popup.js"></script>',
        "<script>window.chrome = parent.__popupChrome; window.fetch = parent.__popupFetch;</" + "script>" +
        `<script type="module" src="${origin}/src/popup/popup.js"></` + "script>"
      );
      const iframe = document.createElement("iframe");
      iframe.srcdoc = doc;
      document.body.appendChild(iframe);
      const waitFor = async (fn, label, rounds = 200) => {
        for (let i = 0; i < rounds; i++) {
          if (fn()) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("Timeout: " + label);
      };
      try {
        const idoc = () => iframe.contentDocument;
        const buttons = () => [...idoc().querySelectorAll("#listContainer button")];
        await waitFor(() => idoc()?.querySelector("#listContainer li"), "Cache-Anzeige erscheint");
        const editBtn = buttons().find((b) => b.textContent.trim() === "Bearbeiten");
        assert(editBtn, "Bearbeiten-Knopf vorhanden");
        editBtn.click();
        const descInput = idoc().querySelector(".edit-panel input");
        assert(descInput, "Bearbeitungsfeld vorhanden");
        descInput.value = "Nicht verlieren";
        // The first live answer arrives now and must not discard the input.
        await new Promise((resolve) => setTimeout(resolve, 700));
        const stillThere = idoc().querySelector(".edit-panel input");
        assert(stillThere, "Bearbeitungsformular bleibt offen");
        assertEqual(stillThere.value, "Nicht verlieren", "Eingabe beim Erstladen bleibt erhalten");
      } finally {
        iframe.remove();
        delete window.__popupChrome;
        delete window.__popupFetch;
      }
    },
  });
  TESTS.push({
    name: "Popup: stilles Nachladen erhaelt Scrollposition des Listen-Containers",
    async run() {
      const baseUrl = "https://mail.example.com";
      const env = createTestEnv({ grantedOrigins: [baseUrl] });
      env.install();
      const { signInWithOAuth } = await import("../src/lib/oauth.js");
      const oauth = await signInWithOAuth({ id: "popuprace5", baseUrl }, { scopeLevel: "settings" });
      await addProfile({ id: "popuprace5", baseUrl, username: env.server.username, authType: "oauth", oauth });
      const items = Array.from({ length: 30 }, (_, i) => ({
        id: "id" + i, email: "user" + i + "@example.com",
        forDomain: "https://shop.example.org", url: "", description: "Eintrag " + i,
        enable: true, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null,
      }));
      env.server.maskedEmails = items.map((item) => ({ ...item }));
      const fakeFetch = globalThis.fetch;
      window.__popupChrome = chrome;
      await seedList("popuprace5", items.map((item) => ({ ...item })));
      let listCalls = 0;
      window.__popupFetch = async (url, init) => {
        let calls = null;
        try { calls = JSON.parse(init?.body || "{}").methodCalls; } catch { calls = null; }
        if (String(url).endsWith("/jmap/api") && calls?.some((c) => c[0] === "x:MaskedEmail/set")) {
          const patch = calls.find((c) => c[0] === "x:MaskedEmail/set")[1].update?.id0;
          if (patch && typeof patch.enable === "boolean") env.server.maskedEmails[0].enable = patch.enable;
          return { ok: true, status: 200, json: async () => ({ methodResponses: [["x:MaskedEmail/set", { updated: { id0: {} } }, "u1"]] }) };
        }
        if (String(url).endsWith("/jmap/api")) {
          listCalls++;
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        return fakeFetch(url, init);
      };
      const popupUrl = new URL("../src/popup/popup.html", location.href).href;
      const html = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", popupUrl);
        xhr.onload = () => resolve(xhr.responseText);
        xhr.onerror = () => reject(new Error("popup.html nicht ladbar"));
        xhr.send();
      });
      const origin = new URL(popupUrl).origin;
      const doc = html
        .replace('<link rel="stylesheet" href="popup.css" />', `<link rel="stylesheet" href="${origin}/src/popup/popup.css" />`)
        .replace(
          '<script type="module" src="popup.js"></script>',
          "<script>window.chrome = parent.__popupChrome; window.fetch = parent.__popupFetch;</" + "script>" +
          `<script type="module" src="${origin}/src/popup/popup.js"></` + "script>"
        );
      const iframe = document.createElement("iframe");
      iframe.style.height = "600px";
      iframe.srcdoc = doc;
      document.body.appendChild(iframe);
      const waitFor = async (fn, label, rounds = 250) => {
        for (let i = 0; i < rounds; i++) {
          if (fn()) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("Timeout: " + label);
      };
      try {
        const idoc = () => iframe.contentDocument;
        const buttons = () => [...idoc().querySelectorAll("#listContainer button")];
        await waitFor(() => idoc()?.querySelectorAll("#listContainer li").length >= 30, "Cache-Liste erscheint");
        const container = () => idoc().querySelector("#listContainer");
        // Write once so the silent reload gets scheduled, then scroll down.
        const toggle = buttons().find((b) => b.textContent.trim() === "Deaktivieren");
        assert(toggle, "Deaktivieren-Knopf vorhanden");
        toggle.click();
        await waitFor(() => buttons().some((b) => b.textContent.trim() === "Aktivieren"), "Deaktivierung sichtbar");
        const view = iframe.contentWindow;
        assertEqual(container().scrollHeight, container().clientHeight, "Kein zweiter Scrollbereich");
        view.scrollTo(0, 150);
        assert(view.scrollY > 0, "Popup ist scrollbar und gescrollt");
        const wanted = view.scrollY;
        const loadsBefore = listCalls;
        // Silent reload runs 300 ms after the write and replaces the list:
        // wait until its list request really happened before measuring.
        await waitFor(() => listCalls > loadsBefore, "Stilles Nachladen gelaufen");
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert(view.scrollY >= wanted - 30, `Scrollposition erhalten (vorher ${wanted}, nachher ${view.scrollY})`);
      } finally {
        iframe.remove();
        delete window.__popupChrome;
        delete window.__popupFetch;
      }
    },
  });
  // Loads the real popup against the simulated server. `control.fail` makes
  // every JMAP call answer with 503; `cached` is the shared list cache.
  const withTestPopup = async ({ id, items, cached = null, tabUrl = "", fail = false, secondAccount = false }, run) => {
    const baseUrl = "https://mail.example.com";
    const env = createTestEnv({ grantedOrigins: [baseUrl] });
    env.install();
    const { signInWithOAuth } = await import("../src/lib/oauth.js");
    const oauth = await signInWithOAuth({ id, baseUrl }, { scopeLevel: "settings" });
    await addProfile({ id, baseUrl, username: env.server.username, authType: "oauth", oauth });
    if (secondAccount) {
      await addProfile({ id: id + "b", baseUrl, username: "zweites@example.com", password: "example" });
      await setActiveProfileId(id);
    }
    env.server.maskedEmails = items;
    const control = { fail };
    const fakeFetch = globalThis.fetch;
    // The fake storage reports changes before the write resolves, which the
    // popup would mistake for a foreign change and reload; browsers do not.
    window.__popupChrome = {
      ...chrome,
      storage: { ...chrome.storage, onChanged: { addListener() {}, removeListener() {} } },
    };
    window.__popupChrome.tabs = { ...chrome.tabs, query: async () => (tabUrl ? [{ id: 1, url: tabUrl }] : []) };
    if (cached) await seedList(id, cached);
    window.__popupFetch = async (url, init) =>
      control.intercept ? control.intercept(String(url), init, fakeFetch) : control.fail && String(url).endsWith("/jmap/api")
        ? { ok: false, status: 503, json: async () => ({}), text: async () => "" }
        : fakeFetch(url, init);
    const popupUrl = new URL("../src/popup/popup.html", location.href).href;
    const html = await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("GET", popupUrl);
      xhr.onload = () => resolve(xhr.responseText);
      xhr.onerror = () => reject(new Error("popup.html nicht ladbar"));
      xhr.send();
    });
    const iframe = document.createElement("iframe");
    iframe.srcdoc = html.replace(
      '<script type="module" src="popup.js"></script>',
      "<script>window.chrome = parent.__popupChrome; window.fetch = parent.__popupFetch;</" + "script>" +
      `<script type="module" src="${new URL("popup.js", popupUrl).href}"></` + "script>"
    );
    document.body.appendChild(iframe);
    const waitFor = async (fn, label) => {
      for (let i = 0; i < 200; i++) {
        if (fn()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("Timeout: " + label);
    };
    const $ = (selector) => iframe.contentDocument?.querySelector(selector);
    try {
      await run({ $, waitFor, control, rows: () => [...iframe.contentDocument.querySelectorAll("#siteList li, #listContainer li")] });
    } finally {
      iframe.remove();
      delete window.__popupChrome;
      delete window.__popupFetch;
    }
  };
  const popupItem = (id, site, extra = {}) => ({
    id, email: id + "@example.com", forDomain: site, url: "", description: id,
    enable: true, createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null, ...extra,
  });
  const visible = (el) => Boolean(el) && !el.classList.contains("hidden");
  TESTS.push({
    name: "Popup: Serverfehler behält die bekannte Liste und sperrt nur den Export",
    async run() {
      const items = [popupItem("a1", "https://shop.example.org"), popupItem("b2", "https://news.example.org")];
      await withTestPopup({ id: "popupfail1", items, cached: items.map((i) => ({ ...i })), fail: true },
        async ({ $, waitFor, control, rows }) => {
          await waitFor(() => visible($("#errorBanner")), "Fehlermeldung nach Cache-Anzeige");
          assertEqual(rows().length, 2, "Zwischengespeicherte Liste bleibt sichtbar");
          assert(!visible($("#emptyState")), "Kein Leertext");
          assertEqual($("#listCount").textContent, "2 · nicht aktuell", "Liste ist als veraltet markiert");
          assert($("#exportBtn").disabled, "Export gesperrt");
          assert(!$("#refreshBtn").disabled, "Aktualisieren möglich");
          control.fail = false;
          $("#refreshBtn").click();
          await waitFor(() => $("#listCount").textContent === "2", "Liste wieder aktuell");
          assert(!$("#exportBtn").disabled && !visible($("#errorBanner")), "Export frei, Fehler weg");
        });
    },
  });
  TESTS.push({
    name: "Popup: fehlgeschlagenes Aktualisieren behält die Liste auch ohne Hintergrund-Cache",
    async run() {
      const items = [popupItem("a1", "https://shop.example.org")];
      await withTestPopup({ id: "popupfail2", items }, async ({ $, waitFor, control, rows }) => {
        await waitFor(() => $("#listCount")?.textContent === "1" && rows().length === 1, "Liste geladen");
        control.fail = true;
        for (let round = 0; round < 2; round++) {
          $("#refreshBtn").click();
          await waitFor(() => visible($("#errorBanner")), "Fehlermeldung");
          assertEqual(rows().length, 1, "Liste bleibt nach Fehler " + (round + 1));
          assertEqual($("#listCount").textContent, "1 · nicht aktuell", "Als veraltet markiert");
        }
      });
    },
  });
  TESTS.push({
    name: "Popup: Kontowechsel bei Serverfehler vermischt keine Listen und behält die bekannte",
    async run() {
      const items = [popupItem("a1", "https://shop.example.org")];
      await withTestPopup({ id: "popupfail4", items, secondAccount: true }, async ({ $, waitFor, control, rows }) => {
        const select = (id) => {
          $("#profileSelect").value = id;
          $("#profileSelect").dispatchEvent(new Event("change"));
        };
        await waitFor(() => $("#listCount")?.textContent === "1" && rows().length === 1, "Liste geladen");
        control.fail = true;
        select("popupfail4b");
        await waitFor(() => $("#listCount").textContent === "–", "Zweites Konto ohne bekannte Liste");
        assertEqual(rows().length, 0, "Keine Adressen des ersten Kontos");
        select("popupfail4");
        await waitFor(() => $("#listCount").textContent === "1 · nicht aktuell", "Bekannte Liste kehrt zurück");
        assertEqual(rows().length, 1, "Adresse sichtbar");
      });
    },
  });
  const setButton = (rows, label) =>
    rows().flatMap((row) => [...row.querySelectorAll("button")]).find((b) => b.textContent.trim() === label);
  TESTS.push({
    name: "Popup: verlorene Antwort beim Erstellen findet die Adresse oder weist darauf hin",
    async run() {
      const items = [popupItem("a1", "https://shop.example.org")];
      await withTestPopup({ id: "popuplost", items }, async ({ $, waitFor, control, rows }) => {
        await waitFor(() => $("#listCount")?.textContent === "1", "Liste geladen");
        let offline = false;
        let lists = 0;
        let brokenLists = 0;
        control.intercept = async (url, init, next) => {
          const isSet = String(init?.body).includes("MaskedEmail/set");
          if (url.endsWith("/jmap/api") && !isSet && ++lists <= brokenLists) throw new TypeError("offline");
          const response = await next(url, init);
          if (isSet) throw new TypeError("Verbindung getrennt");
          return response;
        };
        // The lookup right after the failure finds the address.
        $("#createForm").requestSubmit();
        await waitFor(() => visible($("#createdResult")), "Entstandene Adresse wird übernommen");
        assertEqual(`${rows().length}/${lists}`, "2/1", "Eine neue Adresse, eine Nachfrage");
        assert(!visible($("#errorBanner")), "Kein Fehler");
        // The lookup fails too, the reload shortly after succeeds.
        lists = 0;
        brokenLists = 1;
        $("#createForm").requestSubmit();
        await waitFor(() => rows().length === 3, "Entstandene Adresse erscheint");
        assertEqual(lists, 2, "Genau ein Nachladen");
        assert($("#errorText").textContent.includes("trotzdem erstellt"), "Hinweis bleibt sichtbar");
        assert(!$("#createBtn").disabled && !visible($("#createdResult")), "Keine falsche Erfolgsmeldung");
        // The server stays away: the hint must survive the failed reload.
        control.intercept = async (url, init, next) => {
          if (!url.endsWith("/jmap/api") && !offline) return next(url, init);
          offline = true;
          throw new TypeError("offline");
        };
        $("#createForm").requestSubmit();
        await waitFor(() => $("#listCount").textContent.includes("nicht aktuell"), "Nachladen gescheitert");
        assert($("#errorText").textContent.includes("trotzdem erstellt"), "Hinweis übersteht das Nachladen");
        assertEqual(rows().length, 3, "Liste bleibt");
      });
    },
  });
  TESTS.push({
    name: "Popup: Eingaben beim Bearbeiten überstehen einen Speicherfehler",
    async run() {
      const items = [popupItem("a1", "https://shop.example.org"), popupItem("b2", "https://news.example.org")];
      await withTestPopup({ id: "popupdraft", items }, async ({ $, waitFor, control, rows }) => {
        await waitFor(() => $("#listCount")?.textContent === "2", "Liste geladen");
        setButton(rows, "Bearbeiten").click();
        const inputs = () => [...$(".edit-panel").querySelectorAll("input")];
        const type = (input, value) => {
          input.value = value;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        };
        type(inputs()[0], "Neuer Text");
        type(inputs()[1], "https://neu.example.org");
        control.fail = true;
        $(".edit-panel").requestSubmit();
        assertEqual(inputs()[0].value, "Neuer Text", "Eingabe während des Speicherns sichtbar");
        await waitFor(() => visible($("#errorBanner")) && !inputs()[0].disabled, "Speichern gescheitert");
        assertEqual(inputs().map((i) => i.value).join(), "Neuer Text,https://neu.example.org", "Eingaben erhalten");
        // Closing discards the draft; another entry never inherits it.
        setButton(rows, "Schließen").click();
        setButton(rows, "Bearbeiten").click();
        assert(inputs()[0].value !== "Neuer Text", "Verworfener Entwurf kehrt nicht zurück");
        type(inputs()[0], "Zweiter Text");
        control.fail = false;
        $(".edit-panel").requestSubmit();
        await waitFor(() => !$(".edit-panel"), "Gespeichert");
        assert(rows().some((row) => row.textContent.includes("Zweiter Text")), "Neuer Text in der Liste");
      });
    },
  });
  TESTS.push({
    name: "Popup: Kontowechsel sperrt nichts, solange der neue Server nicht antwortet",
    async run() {
      const items = [popupItem("a1", "https://shop.example.org")];
      await withTestPopup({ id: "popuphang", items, secondAccount: true }, async ({ $, waitFor, control, rows }) => {
        await waitFor(() => $("#listCount")?.textContent === "1", "Liste geladen");
        const select = (id) => {
          $("#profileSelect").value = id;
          $("#profileSelect").dispatchEvent(new Event("change"));
        };
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        control.intercept = async (url, init, next) => {
          if (!String(init?.headers?.Authorization).startsWith("Basic")) return next(url, init);
          await gate;
          throw new TypeError("Verbindung getrennt");
        };
        const body = $("body");
        select("popuphangb");
        await waitFor(() => visible($("#loadingState")), "Zweites Konto lädt");
        await waitFor(() => !body.inert, "Popup bleibt bedienbar");
        assert(!$("#profileSelect").disabled, "Rückweg offen");
        select("popuphang");
        await waitFor(() => $("#listCount").textContent === "1", "Erstes Konto wieder da");
        release();
        await new Promise((resolve) => setTimeout(resolve, 60));
        assertEqual(rows().length, 1, "Späte Antwort ändert nichts");
        assert(!visible($("#errorBanner")), "Kein Fehler des verlassenen Kontos");
      });
    },
  });
  TESTS.push({
    name: "Popup: Adresse der Website steht oben, das Formular bleibt eingeklappt",
    async run() {
      const items = [
        popupItem("fremd", "https://news.example.net"),
        popupItem("eigen", "https://www.shop.example.org", { description: "shop.example.org" }),
      ];
      await withTestPopup({ id: "popupsite", items, tabUrl: "https://www.shop.example.org/konto" },
        async ({ $, waitFor, rows }) => {
          await waitFor(() => rows().length === 2, "Liste geladen");
          const above = () => [...$("#siteList").querySelectorAll("li")].map((li) => li.querySelector(".item-email").textContent.split("@")[0]).join();
          const below = () => [...$("#listContainer").querySelectorAll("li")].map((li) => li.querySelector(".item-email").textContent.split("@")[0]).join();
          assertEqual(`${above()}|${below()}`, "eigen|fremd", "Aufteilung ohne Doppelte");
          assert($("#siteList").compareDocumentPosition($("#createForm")) & 4, "Steht über dem Formular");
          assert(!visible($("#createForm")) && visible($("#createToggleBtn")), "Formular eingeklappt");
          assertEqual($("#siteList .item-meta").textContent.split("shop.example.org").length - 1, 1, "Website nur einmal genannt");
          $("#createToggleBtn").click();
          assert(visible($("#createForm")), "Formular lässt sich öffnen");
          assertEqual($("#createToggleBtn").getAttribute("aria-expanded"), "true", "Zustand für Screenreader");
          assert(!visible($("#siteDuplicateHint")), "Kein Hinweis auf die sichtbare Adresse");
          // The search leaves the top alone and does not repeat its entries.
          const search = (text) => {
            $("#searchInput").value = text;
            $("#searchInput").dispatchEvent(new Event("input"));
          };
          search("shop");
          await waitFor(() => $("#listCount").textContent === "1/2", "Suche angewendet");
          assertEqual(`${above()}|${below()}`, "eigen|", "Treffer steht schon oben");
          assert($("#emptyState").textContent.includes("weiteren"), "Hinweis passt dazu");
          search("");
          await waitFor(() => $("#listCount").textContent === "2", "Suche geleert");
          // Without a usable address the form opens by itself.
          $("#createToggleBtn").click();
          setButton(rows, "Deaktivieren").click();
          await waitFor(() => visible($("#createForm")), "Formular offen ohne nutzbare Adresse");
          assertEqual(above(), "eigen", "Deaktivierte Adresse bleibt an ihrem Platz");
        });
    },
  });
  TESTS.push({
    name: "Popup: neue Adresse steht einmal ganz oben, mit Bestätigung",
    async run() {
      const items = [popupItem("alt", "https://news.example.net")];
      await withTestPopup({ id: "popupnew", items, tabUrl: "https://shop.example.org/" },
        async ({ $, waitFor, rows }) => {
          await waitFor(() => rows().length === 1, "Liste geladen");
          assert(visible($("#createForm")) && !visible($("#createToggleBtn")), "Neue Website: Formular offen");
          $("#createForm").requestSubmit();
          await waitFor(() => visible($("#createdResult")), "Bestätigung");
          assertEqual(rows().length, 2, "Neue Adresse nur einmal");
          assert(rows()[0].textContent.includes("shop."), "Neue Adresse zuerst");
          assert(!visible($("#createForm")), "Formular danach eingeklappt");
          assert(!visible($("#siteDuplicateHint")), "Kein Hinweis auf die eigene neue Adresse");
          // Another website: the new address still comes first.
          $("#createDomain").value = "news.example.net";
          $("#createDomain").dispatchEvent(new Event("input"));
          assert(visible($("#siteDuplicateHint")), "Hinweis für eine andere Website");
          $("#createForm").requestSubmit();
          await waitFor(() => rows().length === 3 && visible($("#createdResult")), "Zweite Adresse");
          assert(rows()[0].textContent.includes("news."), "Auch für eine andere Website zuerst");
          setButton(rows, "Löschen").click();
          setButton(rows, "Ja, löschen").click();
          await waitFor(() => rows().length === 2, "Gelöscht");
          assert(!visible($("#createdResult")), "Bestätigung verschwindet mit der Adresse");
        });
    },
  });
  TESTS.push({
    name: "Popup: Serverfehler ohne bekannte Liste behauptet kein leeres Konto",
    async run() {
      await withTestPopup({ id: "popupfail3", items: [], fail: true }, async ({ $, waitFor, control }) => {
        await waitFor(() => visible($("#errorBanner")), "Fehlermeldung");
        assert(visible($("#emptyState")), "Hinweis sichtbar");
        assert($("#emptyState").textContent.includes("konnte nicht geladen werden"), "Hinweis nennt den Ladefehler");
        assertEqual($("#listCount").textContent, "–", "Keine erfundene Null");
        control.fail = false;
        $("#refreshBtn").click();
        await waitFor(() => $("#emptyState").textContent.startsWith("Noch keine"), "Leeres Konto erst nach Erfolg");
      });
    },
  });
  TESTS.push({
    name: "Popup: Einfügen erscheint nur bei nutzbaren Adressen der aktuellen Website",
    async run() {
      const items = [
        popupItem("passend", "https://shop.example.org"),
        popupItem("fremd", "https://news.example.net"),
        popupItem("aus", "https://shop.example.org", { enable: false }),
        popupItem("abgelaufen", "https://shop.example.org", { expiresAt: "2020-01-01T00:00:00.000Z" }),
      ];
      await withTestPopup({ id: "popupinsert", items, tabUrl: "https://shop.example.org/konto" },
        async ({ waitFor, rows, $ }) => {
          await waitFor(() => $("#listContainer") && rows().length === 4, "Liste geladen");
          const withInsert = rows()
            .filter((row) => [...row.querySelectorAll("button")].some((b) => b.textContent === "Einfügen"))
            .map((row) => row.textContent);
          assertEqual(withInsert.length, 1, "Genau ein Einfügen-Knopf");
          assert(withInsert[0].includes("passend@"), "Knopf an der passenden Adresse");
        });
    },
  });
  TESTS.push({
    name: "Kontokarte bietet nach abgelehnter Anmeldung sofort „Neu anmelden“ an",
    run: () => withTestAccount(async ({ profile }) => {
      const { buildAccountCard } = await import("../src/options/account-card.js");
      const build = async () => {
        let requests = 0;
        const card = buildAccountCard(profile, {
          isActive: true, totalCount: 1, registerAccessRefresher() {},
          requestHostAccess: async () => { requests++; return false; },
        });
        document.body.appendChild(card);
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { card, button: card.querySelector(".status-action"), asked: () => requests };
      };
      const fine = await build();
      fine.card.remove();
      assert(!fine.button, "Ohne Ablehnung kein Hinweis");
      await chrome.storage.session.set({ [AUTH_BLOCK_KEY]: [getAuthKey(profile)] });
      const { card, button, asked } = await build();
      try {
        assertEqual(button?.textContent, "Neu anmelden", "Knopf steht direkt am Hinweis");
        button.click();
        assertEqual(asked(), 1, "Ein Klick startet die Anmeldung");
      } finally {
        card.remove();
      }
    }),
  });
  // Clicks through a login with leak check on a server that no longer allows
  // mail access, then takes the offered way without it.
  const loginWithoutLeakCheck = async (env, root, start) => {
    const scopes = () => env.requests
      .filter((r) => r.url.endsWith("/auth/device"))
      .map((r) => new URLSearchParams(r.body).get("scope").includes(SCOPE_MAIL));
    const waitFor = async (fn, label) => {
      for (let i = 0; i < 200; i++) {
        const value = fn();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("Timeout: " + label);
    };
    env.server.preregisteredScopes = [SCOPE_SETTINGS];
    chrome.tabs = { onRemoved: { addListener() {}, removeListener() {} }, create: async () => ({ id: 1 }), remove: async () => {} };
    const before = scopes().length;
    start();
    const button = await waitFor(() => [...root.querySelectorAll(".status-action")]
      .find((b) => b.textContent === "Ohne Leak-Check anmelden"), "Ausweg nach invalid_scope");
    assert(root.textContent.includes("invalid_scope"), "Die Ursache bleibt sichtbar");
    // The click handler that started the first login must have finished.
    await new Promise((resolve) => setTimeout(resolve, 10));
    button.click();
    button.click();
    return { waitFor, asked: () => scopes().slice(before).join() };
  };
  TESTS.push({
    name: "Kontokarte: ohne Mail-Scope bietet sie die Anmeldung ohne Leak-Check an",
    async run() {
      const { buildAccountCard } = await import("../src/options/account-card.js");
      for (const signedIn of [true, false]) {
        await withTestAccount(async ({ profile, env }) => {
          await saveProfile(profile.id, { oauth: { ...profile.oauth, signedIn } });
          const saved = (await loadConfig()).profiles[profile.id];
          let config = await loadConfig();
          let notice = "";
          const card = buildAccountCard(saved, {
            isActive: true, totalCount: 1, registerAccessRefresher() {}, getConfig: () => config,
            requestHostAccess: async () => true,
            onConfigChanged: (next, extra) => { config = next; notice = extra.notice; },
            initialFocusAction: "relogin",
          });
          document.body.appendChild(card);
          try {
            const login = card.querySelector(signedIn ? ".account-drawer .btn-primary" : ".account-actions .btn-primary");
            assertEqual(login.textContent, "Neu anmelden", "Anmeldeknopf");
            const { waitFor, asked } = await loginWithoutLeakCheck(env, card, () => login.click());
            await waitFor(() => notice, "Anmeldung gespeichert");
            assertEqual(asked(), "true,false", "Zweiter Versuch genau einmal und ohne Mail");
            assertEqual(env.counters.register, 0, "Kein dynamischer Client");
            const { oauth } = (await loadConfig()).profiles[profile.id];
            assertEqual([oauth.signedIn, oauth.scopeLevel, oauth.clientKind].join(), "true,settings,preregistered", "Neue Anmeldung");
          } finally {
            card.remove();
          }
        });
      }
    },
  });
  TESTS.push({
    name: "Neues Konto: ohne Mail-Scope geht es ohne Leak-Check weiter",
    async run() {
      const { buildAddAccountCard } = await import("../src/options/add-account-form.js");
      const env = createTestEnv({ grantedOrigins: ["https://mail.example.com"] });
      env.install();
      const restoreTimers = createFastTimerOverride();
      let added = null;
      const card = buildAddAccountCard({
        canCancel: true, requestHostAccess: async () => true, onAccountAdded: (config) => { added = config; },
      });
      document.body.appendChild(card);
      try {
        card.querySelector("#add-baseUrl").value = "https://mail.example.com";
        card.querySelector("#add-oauthMail").checked = true;
        const login = [...card.querySelectorAll("button")].find((b) => b.textContent === "Bei Stalwart anmelden");
        const { waitFor, asked } = await loginWithoutLeakCheck(env, card, () => login.click());
        await waitFor(() => added, "Konto angelegt");
        assertEqual(asked(), "true,false", "Zweiter Versuch genau einmal und ohne Mail");
        assertEqual(card.querySelector("#add-oauthMail").checked, false, "Häkchen ist entfernt");
        assertEqual(getProfilesList(added)[0].oauth.scopeLevel, "settings", "Nur Tarnadressen");
      } finally {
        card.remove();
        restoreTimers();
      }
    },
  });
  TESTS.push({
    name: "Kontokarte zeigt abgelehnten Hostzugriff und verhindert Doppelklick",
    run: () => withTestAccount(async ({ profile }) => {
      const { buildAccountCard } = await import("../src/options/account-card.js");
      let requests = 0;
      const card = buildAccountCard(profile, {
        isActive: true, totalCount: 1, registerAccessRefresher() {},
        requestHostAccess: async () => { requests++; return false; },
      });
      document.body.appendChild(card);
      try {
        const button = card.querySelector(".account-actions button");
        button.click();
        button.click();
        assertEqual(requests, 1, "Nur eine synchrone Anfrage");
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert(card.textContent.includes("Zugriff auf mail.example.com wird benötigt."), "Hinweis fehlt");
      } finally {
        card.remove();
      }
    }),
  });
}

export async function runAllTests() {
  const results = [];
  let passed = 0;
  let failed = 0;
  for (const test of TESTS) {
    const start = Date.now();
    try {
      await test.run();
      passed += 1;
      results.push({ name: test.name, ok: true, error: "", durationMs: Date.now() - start });
    } catch (err) {
      failed += 1;
      results.push({
        name: test.name,
        ok: false,
        error: err?.message || String(err),
        durationMs: Date.now() - start,
      });
    }
  }
  // Leave the browser runner in an empty mock context for manual UI tests.
  createTestEnv().install();
  return { passed, failed, total: TESTS.length, results };
}
