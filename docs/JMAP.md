# Tarnpost – JMAP-Schnittstelle zu Stalwart

[← Zurück zur Übersicht](../README.md)

> **Wichtiger Unterschied zu Fastmail:**  
> Stalwart implementiert Masked Emails **nicht** über die Fastmail-Capability mit `state: "enabled" | "disabled"`, sondern über die eigene Capability **`urn:stalwart:jmap`**, die Methoden `x:MaskedEmail/*` und ein boolesches Feld **`enable`** (`true` / `false`).
> Dies wurde anhand der offiziellen Stalwart-Dokumentation sowie des Stalwart-Quellcodes (`crates/jmap/src/registry/mapping/masked_email.rs`, `get.rs`, `query.rs`, `set.rs`, `session.rs`) verifiziert.

## Sitzungserkennung (Session Discovery)

```http
GET https://mail.example.com/.well-known/jmap
Authorization: Basic <base64(utf8(username:password))>
Accept: application/json
```

Der Server antwortet zunächst mit `307 Temporary Redirect` auf `/jmap/session` und liefert dann `200 OK` mit dem JMAP-Session-Objekt.

**Beispielantwort eines Stalwart-Servers (ohne Anmeldedaten, `https://mail.example.com/.well-known/jmap`):**

```json
{
  "capabilities": {
    "urn:ietf:params:jmap:core": {
      "maxSizeUpload": 50000000,
      "maxConcurrentUpload": 4,
      "maxSizeRequest": 10000000,
      "maxConcurrentRequests": 4,
      "maxCallsInRequest": 16,
      "maxObjectsInGet": 500,
      "maxObjectsInSet": 500,
      "collationAlgorithms": [
        "i;ascii-numeric",
        "i;ascii-casemap",
        "i;unicode-casemap"
      ]
    },
    "urn:ietf:params:jmap:sieve": {
      "implementation": "Stalwart v1.0.0"
    }
  },
  "accounts": {},
  "primaryAccounts": {},
  "username": "",
  "apiUrl": "https://mail.example.com/jmap/",
  "downloadUrl": "https://mail.example.com/jmap/download/{accountId}/{blobId}/{name}?accept={type}",
  "uploadUrl": "https://mail.example.com/jmap/upload/{accountId}/",
  "eventSourceUrl": "https://mail.example.com/jmap/eventsource/?types={types}&closeafter={closeafter}&ping={ping}",
  "state": "0"
}
```

> **Besonderheit von Stalwart v1.0.0:** Ohne gültige Zugangsdaten liefert `/jmap/session` **HTTP `200 OK`** mit leerem `username` und leerem `accounts`-Objekt statt `401 Unauthorized`. Die Erweiterung wertet daher sowohl HTTP `401`/`403` als auch ein leeres `username`/`accounts` als Authentifizierungsfehler (`AUTH_ERROR`) aus.

- Alle nachfolgenden JMAP-POST-Aufrufe gehen dynamisch an das zurückgegebene **`apiUrl`**.
- `fetch()` nutzt `credentials: "omit"` und `cache: "no-store"`, damit keine Cookies oder Browser-Basic-Auth-Caches zwischen Konto 1 und Konto 2 vermischt werden.
- Das Ergebnis liegt ohne Zugangsdaten im gemeinsamen Zwischenspeicher (`chrome.storage.session`, nur Arbeitsspeicher). Tarnpost ermittelt die Sitzung erst neu, wenn der Server in `sessionState` einen anderen Stand meldet, die Sitzung nicht mehr passt oder nach 12 Stunden.
- Bei authentifizierten Eigentümer-Sitzungen wird `urn:stalwart:jmap` über `primaryAccounts["urn:stalwart:jmap"]` bzw. `accounts[id].accountCapabilities["urn:stalwart:jmap"]` bereitgestellt.

## Auflisten (gebatcht: `x:MaskedEmail/query` + `x:MaskedEmail/get` mit `#ids`)

Tarnpost beachtet `maxObjectsInGet` und lädt höchstens 500 Einträge je Seite. Pro Seite sendet die Erweiterung **beide Methoden gebündelt in einem einzigen HTTP-Aufruf** über eine RFC-8620-Result-Reference (`#ids`). Bei bis zu 500 Adressen genügt so ein einziger Roundtrip statt zwei.

Die vollständige Liste liegt danach im gemeinsamen Zwischenspeicher. Adresszähler und Feldvorschläge nutzen sie bis zu 10 Minuten ohne neue Anfrage. Das Popup zeigt sie sofort an und fragt trotzdem bei jedem Öffnen einmal live nach. Eigene Änderungen überträgt Tarnpost direkt in den Zwischenspeicher, deshalb erscheint eine Änderung auf einem anderen Gerät im Zähler spätestens nach 10 Minuten oder beim nächsten Öffnen des Popups.

**Anfrage:**

```json
{
  "using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
  "methodCalls": [
    [
      "x:MaskedEmail/query",
      {
        "accountId": "1",
        "filter": { "accountId": "1" },
        "position": 0,
        "limit": 500,
        "calculateTotal": true
      },
      "q1"
    ],
    [
      "x:MaskedEmail/get",
      {
        "accountId": "1",
        "#ids": {
          "resultOf": "q1",
          "name": "x:MaskedEmail/query",
          "path": "/ids"
        }
      },
      "g1"
    ]
  ]
}
```

**Beispiel-Antwort (`MaskedEmail`-Objekt):**

```json
{
  "id": "m1",
  "email": "a1b2c3d4e5f6g7h8.xyz@beispiel.de",
  "enable": true,
  "description": "example.com",
  "forDomain": "https://example.com",
  "url": "https://example.com/signup",
  "createdAt": "2026-12-19T21:00:00Z",
  "createdBy": null,
  "expiresAt": null
}
```

## Erstellen (`x:MaskedEmail/set` – `create`)

Die E-Mail-Adresse wird ausschließlich serverseitig generiert; die Erweiterung sendet niemals `email`. Sie sendet optional `emailPrefix` (nur beim Erstellen wirksam), damit statt des zufälligen 16-Zeichen-Präfixes der Website-Name vorne steht. Den Code-Teil hängt der Server immer selbst an.

**Anfrage:**

```json
{
  "using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
  "methodCalls": [
    [
      "x:MaskedEmail/set",
      {
        "accountId": "1",
        "create": {
          "new1": {
            "enable": true,
            "createdBy": "Tarnpost 3f9a0c7be1d24856",
            "description": "example.com",
            "forDomain": "https://example.com",
            "url": "https://example.com/signup",
            "emailPrefix": "example"
          }
        }
      },
      "s1"
    ],
    ["x:MaskedEmail/query", { "accountId": "1", "filter": { "accountId": "1" }, "sort": [{ "property": "id", "isAscending": false }], "position": 0, "limit": 10 }, "q1"],
    ["x:MaskedEmail/get", { "accountId": "1", "#ids": { "resultOf": "q1", "name": "x:MaskedEmail/query", "path": "/ids" } }, "g1"]
  ]
}
```

> **Hinweis:** Gemäß RFC 8620 und Stalwart liefert `created.new1` nur serverseitig gesetzte Felder (`id`, `email`, `createdAt`, `createdBy`). Die Erweiterung führt die gesendeten Felder (`enable`, `description`, `forDomain`, `url`) mit der Server-Antwort zusammen.

> **Keine doppelten Adressen:** Bricht die Verbindung ab, wiederholen Browser eine Anfrage von sich aus. `createdBy` enthält deshalb je Klick ein eigenes Zufallskennzeichen. Findet Tarnpost unter den neuesten Adressen mehrere mit demselben Kennzeichen, bleibt eine bestehen und die übrigen werden gelöscht. Dauert das Erstellen länger als zwei Sekunden, bleiben alle stehen: Eine überzählige Adresse in der Liste ist harmlos, eine gelöschte, schon benutzte nicht.

## Aktivieren / Deaktivieren & Bearbeiten (`x:MaskedEmail/set` – `update`)

```json
{
  "using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
  "methodCalls": [
    [
      "x:MaskedEmail/set",
      {
        "accountId": "1",
        "update": {
          "m1": {
            "enable": false
          }
        }
      },
      "u1"
    ]
  ]
}
```

Beschreibung und Website werden analog aktualisiert (leere Werte werden als `null` gesendet, um optionale Felder zu leeren):

```json
{
  "using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
  "methodCalls": [
    [
      "x:MaskedEmail/set",
      {
        "accountId": "1",
        "update": {
          "m1": {
            "description": "Neuer Verwendungszweck",
            "forDomain": "https://example.com"
          }
        }
      },
      "u1"
    ]
  ]
}
```

## Dauerhaft löschen (`x:MaskedEmail/set` – `destroy`)

```json
{
  "using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
  "methodCalls": [
    [
      "x:MaskedEmail/set",
      {
        "accountId": "1",
        "destroy": ["m1"]
      },
      "d1"
    ]
  ]
}
```

## Beobachtungen mit Stalwart 1.3.2

- `createdBy` wird vom Client übernommen, obwohl die Stalwart-Dokumentation es als vom Server gesetzt beschreibt. `ifInState` wird für `x:MaskedEmail` ignoriert.
- `createdAt` ist nur sekundengenau. IDs sind zeitlich geordnet, aber nicht alphabetisch (Ziffern kommen nach Buchstaben).
- Stalwart erlaubt ab Werk nur 5 Tarnadressen je Konto (`maxMaskedAddresses` im Objekt `Email`). Mehr stellt der Administrator dort oder je Konto ein.
