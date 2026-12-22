# Tarnpost – Handbuch

[← Zurück zur Übersicht](../README.md)

## Konto einrichten

1. Öffne die **Einstellungen** der Erweiterung (Zahnrad-Symbol im Popup oder Rechtsklick auf das Erweiterungssymbol → *Optionen*).
2. Füge dein erstes Konto (und bei Bedarf beliebig viele weitere über **„+ Weiteres Konto hinzufügen“**) hinzu:
   - **E-Mail-Adresse / Server suchen (optional):** Trage deine E-Mail-Adresse ein und klicke auf **„Server suchen“**. Tarnpost prüft `mail.<domain>`, `<domain>` und `jmap.<domain>` über `/.well-known/jmap`. Erst wenn der Server JMAP Core, eine HTTPS-API-Adresse und eine Kontenübersicht meldet, prüft Tarnpost die OAuth-Anmeldung. Die Kontenübersicht darf leer sein. Die Suche gibt temporäre Einzelrechte auch beim Treffer zurück. Beim Anmelden kann der Browser erneut fragen. Liefert der Server vor der Anmeldung nur HTTP 401 oder keine JMAP-Core-Angabe, trage die URL manuell ein.
   - **Name (optional):** z. B. `Privat` oder `Arbeit` (leer = automatisch aus der E-Mail-Adresse).
   - **Server-URL:** Adresse deines Stalwart-Servers, z. B. `https://mail.example.com` (nur `https`). Chrome fragt einmal nach Zugriff auf genau diesen Server; erst danach spricht Tarnpost mit ihm. Fehlt der Zugriff (z. B. nach dem Update von einer älteren Version), zeigt die Kontokarte den Knopf **„Zugriff erlauben“**.
   - **Weiterleitung auf einen anderen Host:** Manche Server nennen in ihrer JMAP-Sitzung oder OAuth-Konfiguration einen anderen Host für die eigentlichen Aufrufe (z. B. eine zweite Domain auf demselben Server). Tarnpost schickt Zugangsdaten dorthin erst, wenn du das ausdrücklich erlaubst. Freigaben werden pro Konto verwaltet und beim Entfernen des Kontos wieder aufgeräumt, wenn kein anderes Konto sie mehr nutzt.
   - **Bei Stalwart anmelden (empfohlen):** Tarnpost öffnet die Bestätigungsseite deines Servers in einem eigenen Fenster, der Code ist dort schon eingetragen. Du meldest dich auf der Seite deines Servers an (auch mit Zwei-Faktor-Code) und bestätigst. Tarnpost merkt das von selbst und schließt das Fenster. Ein kurzer Netzausfall beendet die Anmeldung nicht; schließt du das Fenster selbst, prüft Tarnpost noch ein letztes Mal, ob du bestätigt hast. Tarnpost sieht dein Passwort dabei nie.
   - **Alternative App-Passwort:** Unter *Stattdessen App-Passwort verwenden* für Server ohne OAuth-Anmeldung. Benutzername (vollständige Postfach-Adresse) und ein eigenes App-Passwort aus der Stalwart-WebUI eintragen, nie das Hauptpasswort.
3. Über **Verbindung testen** prüft Tarnpost die JMAP-Sitzung und liest testweise eine Tarnadresse. Langlebige Zugangsdaten liegen in `chrome.storage.local`, kurzlebige Tokens in `chrome.storage.session` (niemals `chrome.storage.sync`).

## Anmeldung über den Server (OAuth 2.0)

- **Verfahren:** Geräte-Anmeldung nach RFC 8628 (Device Authorization Grant). Eine Rücksprungadresse in die Erweiterung (`https://<id>.chromiumapp.org`) lässt Stalwart für selbst registrierte Apps nicht zu – erlaubt sind nur `http://127.0.0.1/…` oder App-Schemata. Die Geräte-Anmeldung braucht keine Rücksprungadresse und keine zusätzliche Chrome-Berechtigung.
- **Registrierung:** Tarnpost versucht zuerst einen vom Server-Admin angelegten OAuth-Client mit der ID **`tarnpost`** (dann erscheint auf der Bestätigungsseite kein Hinweis „Nicht verifizierte Anwendung“). Kennt der Server `tarnpost` nicht (`invalid_client`), fällt Tarnpost automatisch auf die dynamische Registrierung (RFC 7591, ohne Client-Geheimnis) zurück. Auf dem Server muss also nichts eingerichtet werden.
  - *Optional (verifizierter Client in Stalwart):* Unter *Management → Directory → OAuth Clients* einen Client anlegen mit `clientId`: `tarnpost`, `description`: `Tarnpost`, `scopes`: `settings` (sowie `mail` für den Leak-Check – kein `full` nötig), `grantTypes`: `authorizationCode`, `refreshToken`, `deviceCode`, `redirectUris`: `http://127.0.0.1/tarnpost`, optional `logo` als `data:image/…`. Die Bestätigungsseite erscheint beim Device Flow trotzdem jedes Mal, nur der Hinweis „unverified“ entfällt.
- **Berechtigungen (Minimalprinzip):** Tarnpost fragt standardmäßig **nur** den Einstellungs-Zugriff (`urn:stalwart:oauth:scope:settings`) und `offline_access` an – das deckt alle Tarnadressen-Rechte ab, ohne E-Mails lesen zu können und ohne Passwort-, API-Key- oder Admin-Rechte. Nur wenn du in den Einstellungen ausdrücklich **„Auch Leak-Check erlauben (zusätzlich E-Mail-Zugriff)“** aktivierst, fragt Tarnpost zusätzlich `urn:ietf:params:oauth:scope:mail` an. `urn:stalwart:oauth:scope:security` und `urn:stalwart:oauth:scope:full` (Vollzugriff) werden nie angefragt oder registriert.
- **Speicherung:** Client-ID und Erneuerungsschlüssel (Refresh-Token) im Profil in `chrome.storage.local`. Der kurzlebige Zugangsschlüssel (Access-Token) liegt nur in `chrome.storage.session`, also im Arbeitsspeicher. Er wird vor Ablauf automatisch erneuert. Popup, Einstellungen, Leak-Check und Hintergrund teilen sich dabei eine Sperre, damit ein Erneuerungsschlüssel nie doppelt verwendet wird.
- **Konto entfernen** löscht die lokalen Zugangsdaten und versucht den Widerruf auf dem Server, sofern ein freigegebener Endpunkt verfügbar ist.
- **Zweite Domain:** Zeigen die Anmelde-Adressen des Servers auf einen anderen Host (bei Stalwart mit mehreren Domains üblich), fragt Tarnpost vorher, ob es diesen Host ansprechen darf.
- **Umstieg:** Ein vorhandenes App-Passwort bleibt gültig, bis du dich über den Server anmeldest. Danach löscht Tarnpost es aus dem Speicher.

## Aufbau der Adressen und Adress-Präfix

Stalwart erzeugt jede Adresse selbst nach dem Muster `<Präfix>.<Code>@<Domain>`:

- **Code:** wird immer vom Server angehängt (im Test 24 Zeichen) und enthält u. a. ein optionales Ablaufdatum. Er lässt sich nicht verkürzen.
- **Präfix:** ohne Vorgabe 16 zufällige Zeichen. Tarnpost schlägt stattdessen den Namen der Website vor (`www.amazon.de` → `amazon`, `accounts.google.com` → `google`, `shop.example.co.uk` → `example`). Das macht die Adresse kürzer und zeigt später, welche Website sie weitergegeben hat.
- Im Popup lässt sich das Präfix im Feld **Adress-Präfix** ändern oder leeren (leer = zufälliges Präfix des Servers). Erlaubt sind `a–z`, `0–9` und `_`, höchstens 64 Zeichen; Umlaute werden umgeschrieben (`ä` → `ae`), andere Zeichen werden zu `_`.

## Popup-Funktionen

- **Für diese Website:** Ist der aktive Tab bereits mit einer oder mehreren Tarnadressen verknüpft (inkl. Subdomains), erscheinen bis zu drei davon hervorgehoben ganz oben, noch über dem Formular. Gibt es darunter eine nutzbare Adresse, ist das Formular eingeklappt und öffnet sich über **Weitere Adresse erstellen**. Trägst du dort eine andere Website ein, für die es schon Adressen gibt, weist Tarnpost darauf hin.
- **Nach dem Erstellen:** Die neue Adresse steht mit einer grünen Bestätigung ganz oben, bis du das Popup schließt.
- **Erstellen mit Enter, Präfix & Ablaufdatum:** Das Formular unterstützt `Enter` zum sofortigen Erstellen sowie ein optionales Ablaufdatum (*Kein Ablauf*, *24 Stunden*, *7 Tage*, *30 Tage*, *90 Tage*), das Stalwart kryptografisch in die Adresse codiert.
- **Status-Filter & Kontingent-Übersicht:** Filter-Pills (*Alle* / *Aktiv* / *Deaktiviert*) plus kompakte Zählung (`aktiv · inaktiv`), da deaktivierte Adressen weiterhin zum Kontingent zählen.
- **Nachträglich bearbeiten:** Beschreibung und Website lassen sich direkt im Eintrag über **Bearbeiten** ändern (`x:MaskedEmail/set` `update`).
- **Tastaturkürzel:** `Alt+Shift+T` (Mac: `⌥⇧T`, also Wahltaste+Umschalt+T) öffnet das Popup. In den Tastaturkürzeln für Erweiterungen lässt sich zusätzlich ein Kürzel für „Neue Tarnadresse für aktuelle Website erstellen & kopieren“ belegen.

## Kontextmenü

In jedem editierbaren Eingabefeld (z. B. E-Mail-Registrierungsformulare) steht per Rechtsklick **„Tarnadresse einfügen (<Kontoname>)“** bereit. Die Erweiterung erzeugt eine neue Adresse für die aktuelle Website (mit dem Website-Namen als Präfix), fügt sie direkt ins Feld ein und kopiert sie zusätzlich in die Zwischenablage. Lehnt der Server das Präfix ab, wird die Adresse automatisch mit zufälligem Präfix erstellt. Lässt sich die Adresse nicht einfügen, wird sie nur kopiert; vorhandener Text im Feld wird nie überschrieben.

Kontextmenü und Tastaturkürzel legen **keine** Adresse an, wenn keine Website erkannt wird (z. B. neuer Tab, `chrome://`-Seiten): Stattdessen erscheint ein rotes `!` am Tarnpost-Symbol. Ein Doppelklick erzeugt nur eine Adresse. Die Hinweis-Einblendung auf der Seite nennt die Adresse selbst nicht, damit die Website sie nicht mitlesen kann.

## Leak-Check

Über das Schild-Symbol im Popup (oder **Leak-Check öffnen** in den Einstellungen) öffnet sich eine eigene Seite. Sie prüft, welche Tarnadresse Post von Absendern bekommt, die nicht zur hinterlegten Website gehören – ein Hinweis, dass die Adresse weitergegeben wurde oder in einem Datenleck steckt.

- **Was gelesen wird:** Per JMAP-Mail (`urn:ietf:params:jmap:mail`, mit denselben Zugangsdaten) nur Absender, Empfänger (`To`, `Cc`, `Delivered-To`, `X-Original-To`) und Empfangsdatum der neuesten Mails im gewählten Zeitraum (30 Tage, 90 Tage oder 1 Jahr; höchstens 2000 Mails). Nie Betreff, Inhalt oder Anhänge. Im Postfach wird nichts verändert, die Auswertung wird nicht gespeichert.
- Tarnpost stuft Absender der gleichen Website, der eigenen Mail-Domains und ausdrücklich freigegebene Absender als passend ein. Ähnlich geschriebene Namen können zu unterschiedlichen Anbietern gehören. Mit „Gehört dazu“ speicherst du eine Ausnahme für diese Tarnadresse und dieses Konto. Mit „Freigabe entfernen“ kannst du sie widerrufen.
- Alte Freigaben ohne Kontozuordnung übernimmt Tarnpost bei genau einem Konto. Sind mehrere Konten eingerichtet, musst du solche Ausnahmen erneut bestätigen.
- **Aktionen bei auffälligen Adressen:** **Ersetzen** erstellt zuerst eine neue Tarnadresse für dieselbe Website, kopiert sie, deaktiviert dann die alte und verlinkt die Website, damit du dort die Adresse ändern kannst. **Nur deaktivieren** stoppt die Zustellung (im Popup umkehrbar).
- Zusätzlich listet die Seite Adressen ohne Website (nicht beurteilbar) und Adressen ohne Post im Zeitraum (Kandidaten zum Aufräumen).
- „Verbindung testen“ in den Einstellungen zeigt an, ob das Postfach per JMAP lesbar ist. Bei einer Anmeldung ohne „Auch Leak-Check erlauben“ weist der Leak-Check direkt mit einem Knopf auf die Einstellungen hin.

## Einfügen und Feldvorschläge

Wähle ein leeres E-Mail-Feld aus und öffne das Popup. Klicke bei einer passenden aktiven Adresse auf **Einfügen**. Bei einer neuen Adresse sind Erstellen und Einfügen zwei getrennte Schritte. Das Popup arbeitet im Hauptdokument. In eingebetteten Formularen kannst du per Rechtsklick eine neue Adresse für die Website des Formulars erstellen, wenn der Browser den Zugriff gewährt.

Zusätzlich gibt es optionale **Vorschläge direkt im E-Mail-Feld** (in den Einstellungen aktivierbar, erfordert die optionale Freigabe für alle HTTPS-Websites): Beim Fokussieren eines leeren E-Mail-Felds erscheint nur ein kleines Tarnpost-Symbol am Feld. Das Vorschlagsfenster öffnet sich erst per Klick auf das Symbol oder per Tastenkürzel (`Alt+↓`, Mac: `⌥↓`), auch bei Anmeldeformularen. Zeigt ein Passwortmanager dort schon seine Liste, erscheint es über oder neben dem Feld. Sobald jemand – du oder eine Automatisierung – ins Feld tippt, zieht sich Tarnpost zurück und bleibt für diesen Fokus weg. Tarnpost verändert keine ARIA-Attribute der Seite, überschreibt keine vorhandenen Eingaben und sendet keine Formulare ab.

- Derselbe Schalter aktiviert den **Adresszähler am Symbol**. Er vergleicht die Website lokal mit der Adressliste. Ist der Schalter an, läuft auf allen HTTPS-Websites das Skript für die Feldvorschläge. Es erkennt E-Mail-Felder, liest keine anderen Eingaben und sendet nichts an die Website.

**Geteiltes Hosting:** Tarnpost erkennt bekannte Plattformen anhand einer lokalen Liste. Unbekannte Mandantengrenzen können zu unpassenden Vorschlägen führen. Auf Domains wie `github.io`, `netlify.app`, `pages.dev`, `vercel.app` oder `myshopify.com` gehört jede Subdomain jemand anderem. Dort gilt die volle Subdomain als Website (`alice.github.io` sieht nie die Adressen von `bob.github.io`), und das Präfix wird aus ihr abgeleitet (`alice`).

**Schutz bei falschem Passwort:** Schlägt die Anmeldung am Mailserver fehl, fragt Tarnpost den Server für den Zähler nicht mehr automatisch an – sonst könnte Stalwart nach vielen Fehlversuchen die eigene IP-Adresse sperren. Die Sperre endet, sobald die Zugangsdaten gespeichert werden, das Popup bzw. „Verbindung testen“ wieder erfolgreich ist oder der Browser neu startet.

## CSV-Export

Das Pfeil-Symbol im Popup sichert alle Tarnadressen des gewählten Kontos als CSV-Datei auf deinem Rechner. CSV-Dateien sind unverschlüsselt. Wähle beim Import in Excel UTF-8 und Komma als Trennzeichen. Der Export schützt vor Zellen, die als Formel ausgeführt würden.

## Berechtigungen & Datenschutz

| Berechtigung | Zweck |
|---|---|
| `storage` | Lokale Speicherung der eingerichteten Profile in `chrome.storage.local` |
| `contextMenus` | Eintrag „Tarnadresse hier einfügen“ auf editierbaren Feldern |
| `activeTab` | Auslesen von Hostname/URL des aktiven Tabs und Ziel-Tab beim Kontextmenü |
| `scripting` | Einfügen der generierten Adresse, Zwischenablage-Kopie und Toast-Anzeige |
| `https://<dein-server>/*` (optional, beim Speichern erfragt) | JMAP-Aufrufe an den eingetragenen Stalwart-Server – nur an diesen |
| `https://*/*` (optional) | Optionale Vorschläge in E-Mail-Feldern und Adresszähler für die aktuelle Website |

Die Erweiterung hat ab Werk **keinen** Zugriff auf irgendeine Website oder einen Server. Wird „Konto entfernen“ geklickt, gibt Tarnpost den Zugriff auf den Server wieder ab, sofern kein anderes Konto ihn nutzt. Hinweis: Hatte Chrome den Server nur über „alle Websites“ (Adresszähler) abgedeckt, fehlt der Zugriff nach dem Ausschalten des Zählers – die Einstellungen zeigen dann wieder „Zugriff erlauben“.

- Keine Telemetrie, kein Backend, keine externen Schriftarten, Tracker oder CDN-Dateien.
- Passwörter werden nie protokolliert und nie mit `chrome.storage.sync` synchronisiert.
- Query-Strings und Fragmente (`?token=...#...`) werden vor dem Senden von `url` entfernt.
- Zugangsdaten gehen nur an den eingetragenen Server: Meldet er für JMAP-Aufrufe (`apiUrl`) einen anderen Host, bricht Tarnpost ab, bis du diesen Host in den Einstellungen ausdrücklich erlaubst.
- Jede Anfrage an den Mailserver bricht nach 15 Sekunden ab, statt endlos zu warten.
- Der lokale Speicher der Erweiterung ist (soweit Chrome das unterstützt) nur für Erweiterungsseiten und den Hintergrund-Teil lesbar, nicht für das Skript in Webseiten.
