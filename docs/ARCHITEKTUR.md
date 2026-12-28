# Tarnpost – Technische Architektur- & Spezifikationsdokumentation

[← Zurück zur Übersicht](../README.md)

Stand: 28.12.2026 (Manifest-Version `2.3.8`, inkl. automatischer Server-Suche, lokalem CSV-Export, optionalem Symbol-Zähler, Deutsch/Englisch über `_locales` und Firefox-Paketierung).
Dieses Dokument beschreibt den Aufbau, alle Datenformate, Wire-Protokolle, Sicherheitsinvarianten und Modulschnittstellen so präzise, dass Entwickler:innen die Erweiterung vollständig nachvollziehen, erweitern oder neu bauen können.

---

## 1. Systemüberblick & Nicht-verhandelbare Invarianten

**Tarnpost** ist eine **Browser-Erweiterung (Manifest V3)** zur Verwaltung von **Tarnadressen** (Stalwart „Masked Email“) auf beliebig vielen selbst gehosteten **Stalwart Mail Servern (Community Edition, v1.0.0+)** über **JMAP**.

### Harte Invarianten
1. **Nur Empfang (Receive-only):** Tarnadressen sind auf dem Server reine Empfangsadressen. Die Erweiterung darf niemals `EmailSubmission`, `Identity` oder SMTP-Versand implementieren.
2. **Kein Build-Schritt, keine externen Ressourcen:** Reines JavaScript (ES-Module). Keine CDNs, externen Fonts, Tracker, Telemetrie oder eigenes Backend.
3. **Strenge Zugangsdaten-Isolierung:**
   - Langlebige Daten (Profile, App-Passwörter, OAuth-Refresh-Tokens, Einstellungen) liegen **ausschließlich** in `chrome.storage.local` (niemals `chrome.storage.sync`).
   - Kurzlebige OAuth-Access-Tokens, Auth-Fehlersperren und der gemeinsame Zwischenspeicher (JMAP-Sitzung und Adressliste, ohne Zugangsdaten) liegen **ausschließlich** in `chrome.storage.session` (nur Arbeitsspeicher, nach Browser-Neustart gelöscht).
   - `chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })` im Service Worker verhindert den Zugriff aus Content-Skripten.
   - Der Storage-Key `stalwartMaskedEmailConfig` muss kompatibel bleiben (inkl. Migration älterer 2-Slot-Konfigurationen, bei der konfigurierte sowie abgemeldete Profile mit `baseUrl` erhalten bleiben).
4. **Keine hartcodierten Server-Domains:** Keine echten Betreiberdomains im Code, in `README.md`, `docs/` oder dieser Datei; Beispiele verwenden `https://mail.example.com` bzw. `beispiel.de`.
5. **Keine Passwörter/Tokens loggen & keine Debug-Konsolenausgaben.**
6. **Zero `innerHTML`:** Sämtliches DOM (inkl. SVG-Icons via `document.createElementNS`) wird über sichere DOM-APIs aufgebaut.
7. **Chrome-User-Gesture-Regel:** `chrome.permissions.request(...)` muss in jedem Klick-Handler der **erste `await`** sein, sonst unterdrückt Chrome den Berechtigungsdialog.
8. **Nur HTTPS & `credentials: "omit"`:** Jeder Server-Request geht ausschließlich an HTTPS-Origins mit `credentials: "omit"` und `cache: "no-store"`, damit Chrome keine Cookies/Basic-Auth-Zustände zwischen Konten vermischt.
9. **Sprache:** Vollständig zweisprachig über `_locales/de/messages.json` (Standard) und `_locales/en/messages.json` (100 % Schlüssel-Parität). Begriffe: **„Tarnpost“** / **„Tarnadresse“** (DE) bzw. **„Tarnpost“** / **„masked address“** (EN).

---

## 2. Manifest V3 & Berechtigungsmodell

Firefox ab 128 nutzt eine Modul-Hintergrundseite und die Promise-APIs unter `browser`. Wo `setAccessLevel` fehlt, kann Tarnpost die Zugriffssperre nicht erzwingen. Die einmalig injizierten Funktionen nutzen keine Speicher-API. Badge-Sperren werden bei einem Neustart der Hintergrundseite verworfen. Der Zwischenspeicher übersteht ihn, denn er liegt in `storage.session`.

Serveraufrufe folgen keinen HTTP-Weiterleitungen. Bei einer Weiterleitung von `/.well-known/jmap` probiert Tarnpost ausschließlich `/jmap/session` am selben HTTPS-Origin. Die OAuth-Metadaten (`/.well-known/oauth-authorization-server`, ohne Zugangsdaten) dürfen höchstens einmal an denselben HTTPS-Origin weitergeleitet werden; eine fremde oder ungültige Adresse wird nie kontaktiert und stattdessen als `INVALID_RESPONSE` gemeldet. Für anders konfigurierte Server muss die direkte Serveradresse verwendet werden.

Neue OAuth-Anmeldungen verknüpfen die lokale Konfiguration und den Sitzungseintrag über eine zufällige `loginId`. Während einer erneuten Anmeldung bleibt das noch ungeprüfte Token unter einem temporären Sitzungsschlüssel. Web Locks serialisieren Konfigurations- und Tokenänderungen. Ohne Web Locks greift die Warteschlange nur im jeweiligen Ausführungskontext.

| Feld | Wert | Zweck / Begründung |
|---|---|---|
| `manifest_version` | `3` | Chrome MV3 |
| `minimum_chrome_version` | `"116"` | u. a. `chrome.storage.local.setAccessLevel`, `AbortSignal.timeout`, moderne `scripting`-APIs |
| `permissions` | `storage`, `contextMenus`, `activeTab`, `scripting` | Minimalset; **keine** `identity`-, **keine** `tabs`-Permission |
| `optional_host_permissions` | `["https://*/*"]` | Laufzeit-Freigabe **pro Mailserver** (z. B. `https://mail.example.com/*`); Voll-Pattern nur bei aktivierter Option „Vorschläge in E-Mail-Feldern und Adresszähler“ |
| `background` | `src/background/service-worker.js`, `type: "module"` | ES-Module Service Worker |
| `commands._execute_action` | `Alt+Shift+T` (macOS: `⌥⇧T`) | Popup öffnen |
| `commands.create-for-active-tab` | (frei belegbar) | Neue Tarnadresse für aktiven Tab erstellen, einfügen & kopieren |

### Host-Sicherheitsmodell (`src/lib/host-access.js`)
Serverantworten dürfen `apiUrl` oder OAuth-Endpoints auf einen anderen Host zeigen (z. B. Multi-Domain-Stalwart-Server). `checkServerUrl(url, baseUrl)` prüft jede vom Server gelieferte URL:
1. Ungültige URL oder Protokoll ≠ `https:` → `"invalid"`.
2. `parsed.origin === baseUrl` → `"ok"`.
3. Freigabe im aktuellen Profil (bei alten globalen Freigaben ohne Profilzuordnung gilt der Legacy-Fallback) **und** `hasHostAccess(parsed.origin)` → `"ok"`.
4. Sonst Rückgabe von `parsed.origin` → Aufrufer wirft `JmapError` mit `code: "API_HOST_APPROVAL"` und `details: foreignOrigin`. Die UI fragt dann explizit per Klick `chrome.permissions.request` an und merkt den Origin in `tarnpostSettings.approvedApiOrigins` sowie profilbezogen in `tarnpostSettings.approvedApiOriginsByProfile[profileId]`. Wird ein Konto entfernt, werden Freigaben und Host-Permissions wieder aufgeräumt, sobald kein anderes Konto den Origin mehr nutzt.

---

## 3. Dateistruktur & Modul-Verträge

```text
tarnpost/
├── manifest.json              # Chrome MV3 (default_locale: de)
├── manifest.firefox.json      # Firefox MV3 (background.scripts + browser_specific_settings.gecko)
├── _locales/
│   ├── de/messages.json       # Deutsch (Standard)
│   └── en/messages.json       # Englisch
├── scripts/
│   └── pack.py                # Baut dist/tarnpost-<ver>.zip & dist/tarnpost-<ver>-firefox.zip
├── README.md                  # Überblick und Installation (README.en.md: Englisch)
├── docs/                      # Handbuch, JMAP, Architektur, Datenschutz, Bilder
├── icons/
│   ├── icon{16,32,48,128}.png # Gerenderte RGBA-Icons
│   └── source/*.svg           # SVG-Quellen (nicht im Store-ZIP)
├── dist/                      # Store-Upload-Pakete (Chrome & Firefox)
├── src/
│   ├── lib/
│   │   ├── constants.js       # Storage-Keys, Capability-URNs, Example-URL
│   │   ├── i18n.js            # t(), getUiLocale(), isEnglishLocale(), applyI18n()
│   │   ├── errors.js          # JmapError, fetchWithTimeout (15s AbortSignal.timeout)
│   │   ├── url-utils.js       # URL-/Host-/Prefix-/SiteKey-/Expiry-Utilities
│   │   ├── host-access.js     # Origin-Permission- & Redirect-Prüfung
│   │   ├── server-discovery.js# Server-Suche aus E-Mail-Adresse (mail./apex/jmap.)
│   │   ├── export-csv.js      # Lokaler CSV-Export mit UTF-8-BOM & Formel-Schutz
│   │   ├── storage.js         # Unbegrenzte Konten + Einstellungen + Legacy-Migration
│   │   ├── oauth.js           # OAuth 2.0 Device Flow (preregistered + RFC 7591)
│   │   ├── address-cache.js   # Gemeinsamer Zwischenspeicher für Sitzung und Adressliste
│   │   ├── jmap.js            # Session Discovery, MaskedEmail API, Leak-Check Mail API
│   │   └── leak-check.js      # Reine Analyse-Funktionen (keine I/O)
│   ├── background/
│   │   └── service-worker.js  # Kontextmenü, Commands, Adresszähler, Auth-Block, Message-Router
│   ├── content/
│   │   └── field-suggest.js   # Symbol und Vorschläge im E-Mail-Feld (optional)
│   ├── popup/                 # Popup-UI (HTML/CSS/JS)
│   ├── options/               # Einstellungsseite (HTML/CSS + modulare ES-Module)
│   │   ├── options.js         # Koordination, URL-Deep-Links, Adresszähler
│   │   ├── account-card.js    # Kontokarte (verbunden & abgemeldet), Drawer, Entfernen
│   │   ├── add-account-form.js# Neues Konto verbinden inkl. Duplikat-Prüfung
│   │   ├── oauth-flow.js      # OAuth-Popup-Ablauf & API_HOST_APPROVAL-Retry
│   │   └── ui-helpers.js      # Statusboxen, Pills, Passwort- & Checkbox-Helfer
│   └── leaks/                 # Leak-Check-Seite (HTML/CSS/JS)
└── tests/                     # Nicht im Store-ZIP: HTML- & CLI-Testsuite (Fake-Chrome + Mock-Stalwart)
    ├── test-runner.html       # Eigenständige HTML-Testseite
    ├── test-runner.js
    ├── test-suite.js
    ├── mock-env.js
    └── run-cli.mjs            # CLI-Runner für macOS jsc
```

### Wichtigste Exporte pro Modul

- **`src/lib/constants.js`**
  - `DEFAULT_BASE_URL = ""` (kein eingebauter Server), `EXAMPLE_BASE_URL = "https://mail.example.com"`
  - `JMAP_CORE_CAPABILITY = "urn:ietf:params:jmap:core"`
  - `STALWART_JMAP_CAPABILITY = "urn:stalwart:jmap"`
  - `JMAP_MAIL_CAPABILITY = "urn:ietf:params:jmap:mail"`
  - `STORAGE_KEY = "stalwartMaskedEmailConfig"`
  - `SETTINGS_KEY = "tarnpostSettings"`
  - `OAUTH_ACCESS_KEY = "tarnpostOAuthAccess"`
  - `FIELD_SUGGEST_ORIGINS = ["https://*/*"]`, `FIELD_SUGGEST_SCRIPT_ID = "tarnpost-field-suggest"`
  - `CONTEXT_MENU_ID = "stalwart-insert-masked-email"`
- **`src/lib/errors.js`**
  - `JmapError(message, { code, status, jmapType, details, properties })`
  - Codes: `DUPLICATE_ACCOUNT`, `AUTH_ERROR`, `CONFIG_ERROR`, `HOST_PERMISSION_ERROR`, `API_HOST_APPROVAL`, `NETWORK_ERROR`, `HTTP_ERROR`, `INVALID_RESPONSE`, `CAPABILITY_MISSING`, `MAIL_SCOPE_MISSING`, `JMAP_METHOD_ERROR`, `SET_ERROR`, `MASKED_EMAIL_FORBIDDEN`, `OAUTH_UNSUPPORTED`, `OAUTH_CANCELLED`
  - `REQUEST_TIMEOUT_MS = 15000`, `fetchWithTimeout(url, options, networkMessage)`
- **`src/lib/url-utils.js`**
  - `normalizeBaseUrl(raw)` → ergänzt `https://` falls ohne Schema, erzwingt `https:`, verlangt Punkt im Hostnamen (oder `localhost`), gibt Origin zurück.
  - `getOriginPattern(origin)` → `${origin}/*`, `tryGetServerOrigin(raw)`.
  - `extractSiteMetadata(tabUrl)` → `{ hostname, displayHost, origin, url, description }` (Query-String & Hash entfernt).
  - `normalizeSiteInput(raw)` → `{ origin, hostname }`.
  - `sanitizePrefix(raw, maxLength=64)` → Umlaute (`ä`→`ae`, `ö`→`oe`, `ü`→`ue`, `ß`→`ss`), NFKD, nur `[a-z0-9_]`, kein führendes/abschließendes `_`.
  - Die lokale Liste für geteilte Plattformen ist unvollständig. Mehrstufige Einträge berücksichtigen bekannte Cluster und Mandanten.
  - `getSiteKey(hostname)` → trennt Subdomains für normale Domains (`accounts.google.com` → `google.com`, `shop.example.co.uk` → `example.co.uk`), berücksichtigt **geteilte Hosting-Domains** (`github.io`, `netlify.app`, `pages.dev`, `vercel.app`, `myshopify.com`, … → volle Subdomain bleibt eigenständige Site).
  - `isSameSite(hostA, hostB)`, `getItemHostname(item)`, `derivePrefixFromHostname(hostname)` (IP & Punycode `xn--` → `""`).
  - `computeExpiresAt(preset, nowMs)` → `24h`/`7d`/`30d`/`90d` als `YYYY-MM-DDTHH:MM:SSZ` (ohne ms).
  - `formatDateDe(isoString)`, `getShortProfileName(profile)`.
- **`src/lib/storage.js`**
  - `generateProfileId()` (`acc_<uuid>`), `loadConfig()`, `getProfilesList(config)`
  - `findDuplicateProfile(config, baseUrl, username, { excludeId })` (gleicher Server-Origin + Benutzername, case-insensitive)
  - `addProfile(profileData, { makeActive, replaceDuplicate })` (akzeptiert optionale `id`; wirft `DUPLICATE_ACCOUNT` oder aktualisiert bei `replaceDuplicate: true` an Ort und Stelle)
  - `saveProfile(profileId, patch)`, `replaceProfileLogin(profileId, patch)`, `updateProfileOAuth(profileId, oauthPatch, expectedToken)`, `removeProfile(profileId)`
  - `setActiveProfileId(profileId)`, `getActiveProfile()` → `{ config, profile | null }`
  - `isProfileConfigured(profile)`, `isOAuthProfile(profile)`, `getProfileDisplayName(profile)`
  - `loadSettings()`, `saveSettings(patch)`
  - `recordApiOriginApproval(profileId, origin)`, `transferApiOriginApprovals(fromProfileId, toProfileId)`, `cleanupApiOriginApprovalsForProfile(removedProfileId)`
- **`src/lib/oauth.js`**
  - `SCOPE_SETTINGS = "urn:stalwart:oauth:scope:settings"`, `SCOPE_MAIL = "urn:ietf:params:oauth:scope:mail"`, `PREREGISTERED_CLIENT_ID = "tarnpost"`
  - `fetchServerMetadata(baseUrl)`
  - `signInWithOAuth(profile, { scopeLevel = "settings", onCode, signal })`
  - `getAccessToken(profile, { forceRefresh, failedToken })` (mit `navigator.locks` Lock `tarnpost-oauth-<profileId>`)
  - `revokeOAuth(profile, { keepAccessToken })`, `moveAccessToken(fromProfileId, toProfileId)`, `forgetAccessToken(profileId)`
- **`src/lib/address-cache.js`**
  - `readSession(profile)`, `storeSession(profile, session)`, `dropSession(profile)`
  - `readList(profile)` → `{ items, fresh }` oder `null`, `startListRead(profile)`, `storeList(profile, items, read)` → `"stored" | "outdated" | "changed" | "failed"`
  - `beginWrite(profile)`, `endWrite(profile, id, apply)`, `dropAccount(profileId)`, `dropChangedAccounts(change)`
- **`src/lib/jmap.js`**
  - `encodeBasicAuth(username, password)` (UTF-8-sicher via `TextEncoder` → binärer String → `btoa`)
  - `discoverSession(profile, { forceRefresh })`, `testConnection(profile)`
  - `listMaskedEmails(profile, { allowIncomplete })` (gebatchtes `query`+`get` mit `#ids`; Rückgabe `{ items, session, complete, cache }`; `cache` nennt das Ergebnis von `storeList` oder `"incomplete"`. Ohne `allowIncomplete` wirft eine instabile oder lückenhafte Liste weiterhin `INVALID_RESPONSE`. Nur das Popup nutzt `allowIncomplete: true` für eine ausdrücklich als unvollständig gekennzeichnete Anzeige; der CSV-Export bleibt dann gesperrt. Hintergrund und Leak-Check verwenden immer die strenge Form.)
  - `createMaskedEmail(profile, { description, forDomain, url, emailPrefix, expiresAt })`
  - `updateMaskedEmail(profile, id, { description, forDomain, url })` (leere Strings → `null`)
  - `setMaskedEmailEnabled(profile, id, enable)`
  - `deleteMaskedEmail(profile, id)`
  - `listRecentMailMetadata(profile, { sinceDays, maxEmails, nowMs })` (nur Lesen, Leak-Check)
- **`src/lib/i18n.js`**
  - `t(key, substitutions, fallback)`, `getUiLocale()`, `isEnglishLocale()`, `applyI18n(root)` (übersetzt `data-i18n*` ohne `innerHTML`).
- **`src/lib/server-discovery.js`**
  - `extractEmailDomain(rawInput)`, `buildCandidateOrigins(domain)` (`mail.<domain>`, `<domain>`, `jmap.<domain>`), `probeServerOrigin(origin, { timeoutMs })`, `discoverServerForEmail(email, { probeFn })`.
  - Temporäre Kandidatenrechte einschließlich des Treffers (außer bei bestehender Kontonutzung oder Freigabe) werden nach der Suche sofort per `chrome.permissions.remove` zurückgegeben.
- **`src/lib/export-csv.js`**
  - `escapeCsvCell(value)` (neutralisiert CSV-Formel-Injection bei `=`, `+`, `-`, `@`, `\t`, `\r`), `buildMaskedEmailsCsv(items, { nowMs })` (UTF-8-BOM), `makeExportFilename(profile, date)`, `triggerCsvDownload(csvText, filename)`.
- **`src/lib/leak-check.js`**
  - `LEAK_ALLOW_KEY = "tarnpostLeakAllow"`, `getDomainOfAddress(email)`, `isExpectedSender(senderSite, itemSite, allowedSites)`, `analyzeLeaks(items, emails, { allow, ownSites })`

---

## 4. Storage-Schemas & Migration

### `chrome.storage.local`

#### `stalwartMaskedEmailConfig` (modernes N-Konten-Format)
```json
{
  "activeProfileId": "acc_9c8e...",
  "profileOrder": ["acc_9c8e...", "acc_2b1f..."],
  "profiles": {
    "acc_9c8e...": {
      "id": "acc_9c8e...",
      "label": "Privat",
      "baseUrl": "https://mail.example.com",
      "username": "alice@beispiel.de",
      "password": "",
      "authType": "oauth",
      "oauth": {
        "signedIn": true,
        "loginId": "<zufällige Anmelde-ID>",
        "clientId": "tarnpost",
        "clientKind": "preregistered",
        "clientOrigin": "https://mail.example.com",
        "registeredScope": "",
        "registrationEndpoint": "",
        "tokenEndpoint": "https://mail.example.com/auth/token",
        "revocationEndpoint": "https://mail.example.com/auth/revoke",
        "scope": "offline_access urn:stalwart:oauth:scope:settings",
        "scopeLevel": "settings",
        "refreshToken": "<opaque>"
      }
    }
  }
}
```
- **Legacy-Migration in `loadConfig()`:** Fehlt `Array.isArray(stored.profileOrder)` (altes 2-Slot-Format mit `profile1`/`profile2`), werden alle konfigurierten Profile **sowie** abgemeldete Profile mit gespeicherter `baseUrl` in `profileOrder` übernommen; nur komplett leere Platzhalter ohne `baseUrl` entfallen. `activeProfileId` zeigt auf das bisher aktive Profil, sonst bevorzugt auf das erste konfigurierte Profil (`profileOrder[0] || ""`).
- **`clientKind`:** `"preregistered"` | `"dynamic"` | `""` (Legacy `swc1.…`).
- **`scopeLevel`:** `"settings"` | `"settings+mail"` (Altbestände wie `"full"` oder `"mail"` werden in der UI mit einem Warnhinweis „bitte neu anmelden“ angezeigt).

#### `tarnpostSettings`
```json
{
  "fieldSuggestions": false,
  "approvedApiOrigins": ["https://api.example.com"],
  "approvedApiOriginsByProfile": {
    "acc_9c8e...": ["https://api.example.com"]
  }
}
```
- `fieldSuggestions` übernimmt beim Update einen früheren `siteCounter`-Wert. Alte Pausen- und Website-Listen (`paused`, `blockedSites`, `allowedSites`) und das wirkungslose `loginFieldsMode` werden ignoriert und nicht mehr geschrieben.

#### `tarnpostLeakAllow`
```json
{
  "byProfile": {
    "<profileId>": { "shop.abc@beispiel.de": ["example.com"] }
  }
}
```

Änderungen werden unter dem Speicherschloss serialisiert. Altdaten ohne Profilzuordnung gelten nur bei einem einzelnen Konto. Beim Entfernen eines Kontos entfallen seine Freigaben zusammen mit der Konfiguration.

#### `tarnpostPendingOrigins`
Zuordnung einer Einrichtungs- oder Such-ID zu vorübergehend benötigten HTTPS-Origins. Ein Web Lock pro Vorgang schützt aktive Tabs. Bei regulärem Abschluss, nach dem Schließen des Einstellungs-Tabs sowie beim nächsten Start oder Öffnen der Einstellungen prüft Tarnpost übrig gebliebene Freigaben. Der Browser kann die Rückgabe von Rechten ablehnen.

#### `tarnpostFieldSuggestError`
String (leer bei Erfolg, sonst letzter `registerContentScripts`-Fehler).

### `chrome.storage.session` (flüchtig, nur RAM)

#### `tarnpostSession:<profileId>` und `tarnpostList:<profileId>`
```json
{ "owner": "<Anmeldung ohne Geheimnisse>", "at": 1797790000000, "session": { "accountId": "…", "apiUrl": "…", "state": "…" } }
{ "owner": "<Anmeldung ohne Geheimnisse>", "at": 1797790000000, "items": [], "revision": "<letzte Änderung>", "writes": [] }
```

#### `tarnpostOAuthAccess`
```json
{
  "<profileId>": {
    "token": "<bearer>",
    "loginId": "<dieselbe Anmelde-ID>",
    "expiresAt": 1797790000000,
    "baseUrl": "https://mail.example.com",
    "clientId": "tarnpost"
  }
}
```

#### `tarnpostAuthBlocked`
Array von `${baseUrl}\0${username}`-Strings. Verhindert automatische Wiederholungen fehlgeschlagener Logins durch den Adresszähler (Schutz vor IP-Sperre auf dem Mailserver). Eine erfolgreiche Anmeldung, geänderte Zugangsdaten oder das Entfernen des jeweiligen Kontos lösen dessen Sperre. Ein Browser-Neustart löscht alle Sperren.

---

## 5. Stalwart v1.0.0 Wire-Protokolle & Eigenheiten

### 5.1 JMAP Session Discovery
- Die automatische Serversuche verlangt eine HTTPS-`apiUrl`, ein `accounts`-Objekt (darf leer sein) und ein Objekt unter `capabilities["urn:ietf:params:jmap:core"]`. Fehlt eines dieser Merkmale, prüft sie ohne OAuth-Abfrage den nächsten Kandidaten. Die manuelle Eingabe bleibt möglich.
- `GET <baseUrl>/.well-known/jmap` → `307 Temporary Redirect` → `/jmap/session` → `200 OK`.
- **Eigenheit:** Ohne gültige Credentials liefert Stalwart **`200 OK`** mit `username: ""` und `accounts: {}` statt `401`. `discoverSession` prüft daher `401`/`403` **und** leeres `username`/`accounts` → `AUTH_ERROR`.
- **Capability-Check:** `urn:stalwart:jmap` wird in Stalwart unter `primaryAccounts["urn:stalwart:jmap"]` bzw. `accounts[id].accountCapabilities["urn:stalwart:jmap"]` geliefert (nicht zwingend im Top-Level `capabilities`).
- **`apiUrl` dynamisch nutzen**, nie `/jmap/` hartkodieren; immer über `checkServerUrl` prüfen.
- **`testConnection`** liest zusätzlich 1 Eintrag per `x:MaskedEmail/query` (`limit: 1`), weil ein zu enger Token-Scope die Session sehen, aber `x:MaskedEmail/*` ablehnen kann → `MASKED_EMAIL_FORBIDDEN`.

### 5.2 MaskedEmail API (`urn:stalwart:jmap`)
> **Achtung – Unterschied zu Fastmail:** Keine Fastmail-Capability und kein `state: "enabled" | "disabled"`. Stalwart nutzt **`urn:stalwart:jmap`**, Methoden `x:MaskedEmail/*` und boolesches **`enable`**.

- Die Seitengröße entspricht höchstens dem kleineren Wert aus `maxObjectsInGet` und 500. Das Sicherheitslimit liegt bei 10.000 Positionen. Bei fehlenden oder überlappenden Ergebnissen versucht Tarnpost einmal, eine vollständige Liste neu zu lesen. Bleibt die Liste inkonsistent, bricht der Abruf ab.
- **Auflisten mit `#ids`**
  ```json
  {
    "using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
    "methodCalls": [
      ["x:MaskedEmail/query", { "accountId": "1", "filter": { "accountId": "1" }, "position": 0, "limit": 500, "calculateTotal": true }, "q1"],
      ["x:MaskedEmail/get", { "accountId": "1", "#ids": { "resultOf": "q1", "name": "x:MaskedEmail/query", "path": "/ids" } }, "g1"]
    ]
  }
  ```
  Dedupliziert IDs seitenübergreifend per `seenIds`-Set; verlässt sich bei `total !== null` auf `position >= total`.
- **Erstellen (`x:MaskedEmail/set` `create`):**
  - Sendet `{ enable: true, createdBy, description?, forDomain?, url?, emailPrefix?, expiresAt? }`. Nie `email` senden.
  - **Genau eine Adresse je Klick:** Browser wiederholen eine Anfrage still, wenn die Verbindung abbricht; Stalwart wertet `ifInState` für `x:MaskedEmail` nicht aus. Deshalb trägt jeder Erstellvorgang ein eigenes Zufallskennzeichen in `createdBy` (`Tarnpost <16 Hex-Zeichen>`). Dieselbe Anfrage liest die zehn neuesten Adressen mit; weitere Adressen mit demselben Kennzeichen löscht `createMaskedEmail` sofort. Kommt gar keine Antwort, sucht `findByMark` in den bis zu 50 neuesten Adressen nach dem Kennzeichen und übernimmt die gefundene Adresse. Nur dieser Vorgang darf Zwillinge löschen: Er weiß als einziger, welche Adresse der Nutzer bekommt. Das Laden der Liste löscht nie etwas. Dauert der Vorgang länger als zwei Sekunden (`TWIN_CLEANUP_MS`), bleiben Zwillinge stehen, weil sie in einer anderen Ansicht schon sichtbar und kopiert sein können. Schließt der Nutzer das Popup mitten im Erstellen, kann deshalb im seltenen Fall eine überzählige Adresse in der Liste stehen. Fehler beim Mitlesen machen das Erstellen nicht ungültig (`optional` in `callJmap`).
  - **Eigenheit (`created_value()`):** `created.new1` enthält nur servergesetzte Felder (`id`, `email`, `createdAt`, `createdBy`). Der Client merged `{ ...createObj, ...created.new1 }`.
  - Wird `emailPrefix` mit `invalidProperties` (`properties: ["emailPrefix"]`) abgelehnt, wiederholt die gemeinsame Hilfsfunktion `createMaskedEmailWithPrefixFallback` (`jmap.js`) genau einmal ohne `emailPrefix`. Sie wird von Popup, Kontextmenü/Tastaturkürzel (über `createForSite`), Feld-Panel und Leak-Check-Ersatz verwendet. Im Popup gilt der stille Fallback nur für automatisch abgeleitete Präfixe; ein vom Nutzer eingetipptes Präfix wird bei Ablehnung nie still geändert, sondern mit der Servermeldung angezeigt. Netzwerkfehler und unklare `set`-Fehler lösen niemals einen zweiten Erstellversuch aus.
- **Bearbeiten (`x:MaskedEmail/set` `update`):**
  - Status: `{ [id]: { enable: true | false } }`.
  - Metadaten: `{ [id]: { description: str | null, forDomain: str | null, url: str | null } }` (`null` leert optionale Felder).
- **Bestätigung von Änderungen:** Der Server muss die betroffene ID in `updated` (Wert darf `null` sein) bzw. `destroyed` bestätigen. Bei ausbleibender Bestätigung wird der Vorgang nicht automatisch wiederholt (Ausnahme: Löschen, siehe unten).
- **Löschen (`x:MaskedEmail/set` `destroy`):** `{ destroy: [id] }`. Doppeltes Löschen schadet nicht: Geht die Antwort verloren, sendet `deleteMaskedEmail` die Anfrage genau einmal erneut, und `notFound` gilt als gelöscht. Bleibt der Ausgang unklar, lädt das Popup die Liste neu.

### 5.3 Leak-Check (`urn:ietf:params:jmap:mail`, nur Lesen)
- `Email/query` (`filter: { after }`, `sort: receivedAt DESC`, `calculateTotal: true`) + gebatchtes `Email/get` mit `properties: ["from", "to", "cc", "receivedAt", "header:Delivered-To:asAddresses:all", "header:X-Original-To:asAddresses:all"]`.
- **Nie** `subject`, `body*` oder `attachments`.
- Bei `invalidArguments` Fallback ohne die beiden `header:…`-Eigenschaften.
- Bei OAuth ohne explizites `scopeLevel === "settings+mail"` → `JmapError` mit `code: "MAIL_SCOPE_MISSING"`.
- Der Leak-Check wertet die gleiche Website, eigene Mail-Domains und explizite Ausnahmen des Kontos als passend. Ein unbekannter Absender lässt sich nicht freigeben. Ähnliche Namen reichen für die Zuordnung nicht aus.

### 5.4 OAuth 2.0 Device Authorization Grant (RFC 8628)
- Vor der Nutzung eines Tokens prüft Tarnpost Anmeldung und gespeicherte Rechte. Eine explizite Scope-Antwort muss den gewählten Funktionsumfang abdecken. Die Antwort darf zusätzlich `openid`, `email` und `profile` enthalten. Tarnpost fordert diese OIDC-Bereiche selbst nicht an. Bei abweichenden Rechten verwirft Tarnpost den Zugriff und versucht, den neuen Refresh-Token zu widerrufen. Dafür muss ein freigegebener Widerrufsendpunkt erreichbar sein.
- **Warum kein `launchWebAuthFlow`:** Stalwart akzeptiert bei dynamischer Registrierung keine `https://<id>.chromiumapp.org`-Redirect-URIs (nur `http://127.0.0.1[:port]/<path>`, `[::1]` oder Private-Use-Schemes mit Punkt). Der Device Flow braucht keine Redirect-URI und keine `identity`-Permission.
- **Endpoints** aus `GET <baseUrl>/.well-known/oauth-authorization-server` (jeder Endpoint wird mit `checkServerUrl` geprüft; `revocation_endpoint` optional).
- **Minimalprinzip-Scopes:**
  - Erlaubte/registrierte Scopes: `offline_access`, `urn:stalwart:oauth:scope:settings` (enthält alle 5 `sysMaskedEmail*`-Rechte), optional `urn:ietf:params:oauth:scope:mail` (nur für Leak-Check).
  - **Niemals** `urn:stalwart:oauth:scope:security` oder `urn:stalwart:oauth:scope:full`.
  - Fehlt `urn:stalwart:oauth:scope:settings` in `scopes_supported` → `OAUTH_UNSUPPORTED`.
- **Pre-registered Client + RFC-7591-Fallback:**
  1. Zuerst `POST <device_authorization_endpoint>` mit `client_id=tarnpost`.
  2. Bei `HTTP 401` / `error: "invalid_client"`: Fallback auf dynamische Registrierung (`POST <registration_endpoint>` mit `redirect_uris: ["http://127.0.0.1/tarnpost"]`, `grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"]`, `response_types: ["code"]`, `token_endpoint_auth_method: "none"`, `scope: offline_access settings [+ mail bei Opt-in]`). Bestehende `swc1.…`-Clients werden wiederverwendet, solange Origin, Endpoint und `registeredScope` übereinstimmen (Alt-Clients mit `full` triggern Neuregistrierung!).
  3. Bei `invalid_scope` oder `unauthorized_client` für `tarnpost`: **kein** stiller Fallback, sondern lokalisierte Fehlermeldung. War der Leak-Check angehakt, bietet sie zusätzlich `Ohne Leak-Check anmelden` an (nur Scope `settings`).
- **Hinweis für Server-Admins (optional, entfernt „unverified“):** Unter *Management → Directory → OAuth Clients*: `clientId: tarnpost`, `description: Tarnpost`, `secret` leer, `scopes: settings, mail`, `grantTypes: authorizationCode, refreshToken, deviceCode`, `redirectUris: http://127.0.0.1/tarnpost`, optional `logo` als `data:image/…`.
- **Polling & Abbruch:** Öffnet `verification_uri_complete` in Popup-Fenster (`520×760`). `authorization_pending` pollt weiter, `slow_down`, Netzfehler und `5xx` ohne OAuth-Fehlercode erhöhen das Intervall um `+5s`; weiter geht es höchstens bis zum Ablauf des Codes. Fensterschluss (`isWindowClosed`) macht die nächste reguläre Abfrage zur letzten, „Abbrechen“ beendet per `AbortController` sofort ohne weitere Abfrage.
- **Token-Refresh & Rotation:** `getAccessToken` prüft `expiresAt - 60000 > Date.now()`. Refresh läuft exklusiv unter `navigator.locks.request("tarnpost-oauth-<profileId>", ...)`. Nach einem `401` wird genau einmal mit `forceRefresh: true, failedToken` erneuert und der Request wiederholt. Ein rotierter Refresh-Token wird sofort gespeichert.
- **Widerruf:** `revokeOAuth` sendet `POST <revocation_endpoint>` (best effort) und löscht das Session-Access-Token.

---

## 6. Internes Nachrichtenprotokoll (`chrome.runtime.sendMessage`)

Der Service Worker prüft immer `sender.id === chrome.runtime.id` und `message.type.startsWith("tarnpost:")`.

| `message.type` | `sender.tab` nötig? | Funktion / Rückgabe |
|---|---|---|
| `tarnpost:authOk` | Nein (Popup/Options) | Löst nur die Sperre des geprüften Kontos (`profileId`) bei bestätigtem Absender aus der Erweiterung. `{ ok: true }` |
| `tarnpost:refreshBadge` | Nein (Popup/Leaks) | Aktualisiert den Zähler am Symbol, nachdem eine Adresse geändert oder eingefügt wurde. |

Nur Erweiterungsseiten unter `src/` dürfen Anfragen stellen. Das Content-Skript erhält Adressen ausschließlich über `tarnpost:lookup`, nur bei aktivierten Feldvorschlägen und nur für die eigene Website.

### Caching & Cross-Site-Iframe-Schutz
- **Gemeinsamer Zwischenspeicher (`address-cache.js`):** Popup, Hintergrund und Leak-Check nutzen dieselbe Kopie in `chrome.storage.session`. Sie übersteht das Beenden des Service Workers. Es gibt keine Abfragen im Leerlauf.
  - **Bindung:** Jeder Eintrag gilt nur für Konto-ID, Server, Benutzer, Anmeldeart, `loginId` und Berechtigungsstufe. Gespeichert wird unter einer Web-Locks-Sperre und nur, wenn die Anmeldung noch dieselbe ist. Kontoentfernung, geänderte Anmeldung (`dropChangedAccounts`) und eine abgelehnte Anmeldung löschen Liste und Sitzung.
  - **Liste:** 10 Minuten `fresh` für Zähler und Vorschläge. Das Popup zeigt auch eine ältere Liste sofort an, kennzeichnet sie als nicht aktuell und fragt immer einmal live. Unvollständige Listen werden nie gespeichert.
  - **Änderungen:** `writeMasked` (`jmap.js`) meldet jede Änderung vorher an (`beginWrite`) und trägt das Ergebnis danach ein (`endWrite`). Eine Listenabfrage, die vor einer Änderung begann, wird als `"outdated"` abgewiesen. Bleibt das Ergebnis ungewiss (Netzfehler, Popup geschlossen), gilt die Liste nicht mehr als aktuell und wird neu geladen. Der Fehler trägt dann `outcomeUnknown`; findet auch `findByMark` nichts, ergänzt `createMaskedEmail` den Hinweis, dass die Adresse trotzdem entstanden sein kann, und das Popup lädt die Liste einmal neu.
  - **Sitzung:** Höchstens 12 Stunden. Weicht `sessionState` ab, wird sie verworfen. Lehnt der Server eine zwischengespeicherte Sitzung ab, ermittelt `withSession` sie einmal neu. `callJmap` prüft Host-Zugriff und `apiUrl` weiterhin vor jedem Aufruf.
  - **Platz:** Listen über 5 MB oder bei über 8 MB Gesamtbelegung werden nicht gespeichert, damit Platz für die OAuth-Tokens bleibt.
- **`listInFlight`:** Gleichzeitige Abfragen des Hintergrunds für ein Konto teilen sich eine Serveranfrage.
- Das Kontextmenü verwendet für eingebettete Formulare die Frame-URL. Die Regeln müssen sowohl die Hauptseite als auch den Frame erlauben.
- Der optionale Adresszähler ignoriert die eigenen Mailserver und freigegebenen API-Hosts. Er erfordert die bereits vorhandene optionale HTTPS-Freigabe.

---

## 7. Zugriff auf Formularfelder

- Das Content-Skript `src/content/field-suggest.js` wird dynamisch registriert, nur wenn die Feldvorschläge aktiviert sind und die optionale HTTPS-Freigabe vorliegt. Beim Fokussieren eines leeren E-Mail-Felds erscheint nur ein kleines Symbol; das Panel öffnet sich nie automatisch. Das Skript schreibt keine ARIA-Attribute der Seite, überschreibt keine Eingaben und zieht sich beim Tippen sofort zurück. Verdeckt die Liste eines Passwortmanagers das Panel, weicht es über oder neben das Feld aus (`isCovered`, `settlePosition`). Verbrauchte Pfeil- und Enter-Tasten fängt Tarnpost samt `keyup` ab, weil Bitwarden erst auf das Loslassen reagiert. In Firefox erhält das Panel den Tastaturfokus (`PANEL_TAKES_FOCUS`), sonst nimmt Firefox Relay Pfeil und Enter an sich; die Website erfährt von diesem Fokuswechsel nichts. `Alt+↓` öffnet das Panel auch nach Esc wieder. Eine Legacy-Bereinigung entfernt Registrierungen älterer Versionen (`removeLegacyScript`).
- `src/popup/insert.js` setzt auf Klick eine aktive Adresse der passenden Website in ein leeres E-Mail-Feld des Hauptdokuments. Empfänger-, Such- und Mehrfachfelder sind ausgeschlossen. Die Funktion prüft den Origin und folgt dem aktiven Element durch offene Shadow Roots.
- Kontextmenü und Kürzel erstellen zuerst die Adresse; danach fügt `fillAndCopyInPage` sie einmalig ein, aber nur, wenn die Seite noch denselben Ursprung und den Fokus hat. Der Bestätigungshinweis ohne Adresse liegt in einem geschlossenen Shadow DOM.
- Ist die Option eingeschaltet, reagiert das Content-Skript auf Fokus-, Klick-, Eingabe- und Tastaturereignisse, um E-Mail-Felder zu erkennen und sich beim Tippen zurückzuziehen. Ist sie ausgeschaltet, läuft kein Skript dauerhaft auf Websites. Eingaben lösen einmalig `input` und `change` aus.

---

## 8. UI-Zustandsmodelle

- **Einstellungen (`src/options/`):**
  - **0 Konten:** direkt die Karte „Konto verbinden“ (1 Primärknopf: `Bei Stalwart anmelden`, eingeklappte App-Passwort-Alternative, Duplikat-Prüfung mit direkter Aktualisierung oder Sprung zum Konto).
  - **≥ 1 Konto:** ruhige gestapelte Karten pro Konto (Inline-Umbenennen ohne „Speichern“-Knopf, `Standardkonto`-Badge / `Als Standard` ab 2 Konten, neutrale OAuth-Beschriftung `OAuth (Client „tarnpost“)` ohne pauschales „verifiziert“, Warn-Pills für Alt-Scopes inkl. `full` und `mail`). Abgemeldete Konten mit `baseUrl` zeigen `Nicht angemeldet`, `Neu anmelden` und `Anmeldeoptionen`. Alle Klick-Handler sperren synchron über ein `busy`-Flag **vor** dem ersten `await` (`chrome.permissions.request` bleibt der erste `await`). Entfernen widerruft Tokens, bereinigt `approvedApiOriginsByProfile` und gibt nicht mehr benötigte Host-Permissions zurück.
  - **Deep-Link:** `src/options/options.html?account=<id>&action=relogin` scrollt zur passenden Karte, markiert sie und öffnet den Drawer / fokussiert „Neu anmelden“.
- **Popup (`src/popup/`):** Blendet den Konto-Umschalter bei ≤ 1 Konto automatisch aus. Bei `AUTH_ERROR` zeigt der Fehlerbanner direkt den Knopf **„Neu anmelden“**, der die Einstellungen beim betroffenen Konto öffnet. Suchfeld filtert mehrbegriffig nach Website (`forDomain`/`url`), Adresse (`email`) und Beschreibung (`Esc` leert die Suche). `renderSiteSection` zeigt ganz oben die gerade erstellte Adresse mit Bestätigung und bis zu `MAX_SITE_ITEMS` Adressen der aktuellen Website, unabhängig von Suche und Filter; die Liste darunter wiederholt sie nicht. Das Formular ist eingeklappt, solange es dort eine nutzbare Adresse gibt (`state.formOpen` hält die Wahl des Nutzers). Es gibt nur einen Scrollbereich (die Seite); Kopf, Suchzeile und Fehlerleiste bleiben sichtbar. Beim Kontowechsel ist das Popup nur gesperrt, bis die Auswahl gespeichert ist; verspätete Antworten des vorigen Kontos verwirft `loadToken`. Ungespeicherte Eingaben im Bearbeiten-Formular hält `state.editDraft` bis zum Speichern oder Schließen, nur im Speicher des Popups.
- **Leak-Check (`src/leaks/`):** Wählt beliebiges Konto, liest Header-Metadaten, gruppiert in *Auffällig*, *Unauffällig*, *Ohne Website*, *Keine zuordenbare Post*. Die letzte Gruppe bedeutet ausdrücklich nur, dass im Zeitraum keine zuordenbare Mail gefunden wurde; verdeckt zugestellte Post (BCC ohne `Delivered-To`/`X-Original-To`) kann nicht zugeordnet werden. Die Auffällig-Gruppe weist darauf hin, dass weitergeleitete Post mit dem Weiterleiter als Absender erscheint. Aktionen: `Gehört dazu`, `Ersetzen` (zuerst neu erstellen, dann alt deaktivieren, kopieren & Link), `Nur deaktivieren`. Bei `MAIL_SCOPE_MISSING` / `AUTH_ERROR` direkter Button zu den Einstellungen des jeweiligen Kontos. Der Leak-Check verlangt weiterhin eine vollständige Adressliste und zeigt keine Ergebnisse auf unvollständiger Grundlage. `leakVerdict` gibt nur Entwarnung, wenn mindestens eine Mail beurteilbar war und keine älteren Mails fehlen; sonst steht dort ein neutraler Hinweis.

---

## 9. Build-, Test- & Release-Checkliste

1. **Manifest prüfen:** `python3 -m json.tool manifest.json`
2. **Hygiene-Grep (muss leer bleiben):**
   ```bash
   grep -rnE "console\.(log|info|debug)|<eigene-domain-1>|<eigene-domain-2>" manifest.json src docs README.md
   ```
3. **Syntaxprüfung aller Skripte (macOS `jsc`):**
   - ES-Module mit `checkModuleSyntax(readFile(...))`
   - `src/content/field-suggest.js` mit `checkScriptSyntax(readFile(...))`
4. **Automatische Tests:** Im Browser über `python3 -m http.server 8765` → `http://localhost:8765/tests/test-runner.html` oder per CLI mit `jsc -m tests/run-cli.mjs` (Legacy-Migration, Duplikate, Device Flow mit `tarnpost` & RFC-7591-Fallback, Refresh-Lock, 401-Retry, `invalid_grant`, Zweit-Domain-Freigaben & Cleanup).
5. **Release-Pakete bauen (Chrome & Firefox):**
   ```bash
   python3 scripts/pack.py
   ```
   Erzeugt `dist/tarnpost-<ver>.zip` (Chrome) und `dist/tarnpost-<ver>-firefox.zip` (Firefox mit `manifest.firefox.json` als `manifest.json`). Prüfen mit `unzip -l`: nur `manifest.json`, `_locales/**`, `src/**`, `icons/icon*.png` – keine `.DS_Store`, `icons/source/`, `tests/`, `scripts/`, `docs/` oder `.md`-Dateien.
