**Deutsch** · [English](README.en.md)

![Tarnpost – eine eigene E-Mail-Adresse für jede Website](docs/bilder/banner.png)

# Tarnpost

Tarnpost ist eine Browser-Erweiterung für Chrome und Firefox, die Tarnadressen auf deinem eigenen [Stalwart-Mailserver](https://stalw.art) erstellt und verwaltet. Jeder Shop, jedes Forum und jeder Newsletter bekommt eine eigene Adresse, zum Beispiel `buchladen.‹Code›@example.com`. Die Post landet ganz normal in deinem Postfach. Gibt jemand die Adresse weiter, schaltest du nur diese eine ab.

Es gibt keinen Dienst dazwischen: Tarnpost spricht direkt mit deinem Server. Keine Telemetrie, keine Werbung, kein fremdes Konto.

> [!IMPORTANT]
> **Die Pakete sind nicht signiert** und stehen noch in keinem Store. In Chrome lädst du Tarnpost über den Entwicklermodus. In **Firefox läuft es derzeit nur vorübergehend**: Nach jedem Neustart musst du es neu laden.

## Funktionen

- **Eine Adresse pro Website:** Das Popup zeigt zuerst die Tarnadressen der aktuellen Website und legt mit einem Klick eine neue an, auf Wunsch mit Ablaufdatum.
- **Direkt im E-Mail-Feld:** Per Rechtsklick, aus dem Popup oder über optionale Vorschläge am Feld. Passwortmanager bleiben ungestört.
- **Leak-Check:** Zeigt, welche Tarnadresse Post von Absendern bekommt, die nicht zur Website gehören, und ersetzt sie auf Wunsch.
- **Mehrere Konten:** Auch auf verschiedenen Servern, mit automatischer Serversuche.
- **Sichere Anmeldung:** Du meldest dich auf der Seite deines Servers an (OAuth), Tarnpost sieht dein Passwort nicht. Alternativ geht ein App-Passwort.
- **Dazu:** Suche, CSV-Export, Adresszähler am Symbol, Dunkelmodus, Deutsch und Englisch.

| | |
|---|---|
| ![Popup mit den Tarnadressen der aktuellen Website](docs/bilder/1-popup.png) | ![Vorschläge direkt im E-Mail-Feld](docs/bilder/2-vorschlag.png) |
| ![Leak-Check mit auffälligen Absendern](docs/bilder/3-leak-check.png) | ![Einstellungen mit angemeldetem Konto](docs/bilder/4-einstellungen.png) |

## Voraussetzungen

- Ein eigener Stalwart-Mailserver ab Version 1.0 mit der Funktion „Masked Email“, erreichbar über HTTPS. Getestet mit 1.3.2.
- Chrome oder ein anderer Chromium-Browser ab Version 116, oder Firefox ab Version 128.

Stalwart erlaubt ab Werk nur 5 Tarnadressen je Konto. Mehr stellst du als Administrator über `maxMaskedAddresses` ein.

## Installation

Lade das passende Paket von der [Release-Seite](../../releases/latest).

### Chrome, Edge, Brave und andere Chromium-Browser

1. Lade `tarnpost-2.3.7.zip` herunter und entpacke es in einen Ordner, der dort bleiben kann.
2. Öffne `chrome://extensions` und schalte oben rechts den **Entwicklermodus** ein.
3. Klicke auf **Entpackte Erweiterung laden** und wähle den Ordner aus.

Updates kommen nicht automatisch. Ersetze für eine neue Version den Inhalt des Ordners und lade die Erweiterung auf derselben Seite neu.

### Firefox (nur vorübergehend)

1. Lade `tarnpost-2.3.7-firefox.zip` herunter. Entpacken ist nicht nötig.
2. Öffne `about:debugging#/runtime/this-firefox`.
3. Klicke auf **Temporäres Add-on laden** und wähle die ZIP-Datei aus.

Firefox entfernt vorübergehend geladene Add-ons beim Beenden. Für eine dauerhafte Installation braucht Firefox ein von Mozilla signiertes Paket, das es noch nicht gibt.

## Erste Schritte

1. Öffne die Einstellungen über das Zahnrad im Popup.
2. Trage die Adresse deines Servers ein, zum Beispiel `https://mail.example.com`, oder lass Tarnpost anhand deiner E-Mail-Adresse danach suchen.
3. Klicke auf **Bei Stalwart anmelden** und bestätige die Anmeldung auf der Seite deines Servers.
4. Öffne eine Website und erstelle im Popup deine erste Tarnadresse. `Alt+Shift+T` (Mac: `⌥⇧T`) öffnet es per Tastatur.

Tarnadressen sind reine Empfangsadressen. Antworten oder Versenden darüber ist nicht möglich.

## Datenschutz

Zugangsdaten bleiben lokal im Browser und werden nie synchronisiert. Tarnpost fragt nur nach Zugriff auf deinen Server. Zugriff auf alle HTTPS-Websites braucht es nur, wenn du die Vorschläge im E-Mail-Feld einschaltest. Der Leak-Check liest Absender, Empfänger und Datum, nie Betreff oder Inhalt. Einzelheiten stehen in der [Datenschutzerklärung](docs/DATENSCHUTZ.md).

## Dokumentation

- [Handbuch](docs/HANDBUCH.md): Einrichtung, alle Funktionen und Berechtigungen
- [Architektur](docs/ARCHITEKTUR.md): Aufbau, Datenformate und Sicherheitsregeln
- [JMAP-Schnittstelle](docs/JMAP.md): wie Tarnpost mit Stalwart spricht
- [Änderungen](CHANGELOG.md)

## Entwicklung

Reines JavaScript ohne Build-Schritt und ohne Abhängigkeiten. Für Chrome lädst du den Projektordner direkt als entpackte Erweiterung.

Tests im Browser: Server starten und `http://localhost:8765/tests/test-runner.html` öffnen.

```bash
python3 -m http.server 8765 --bind 127.0.0.1
```

Tests auf der Kommandozeile (macOS):

```bash
/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc -m tests/run-cli.mjs
```

Beide Pakete nach `dist/` bauen:

```bash
python3 scripts/pack.py
```

Fehlerberichte und Pull Requests sind willkommen. Bitte keine Zugangsdaten, echten Adressen oder Servernamen in Issues posten.

## Lizenz

[MIT](LICENSE). Du darfst Tarnpost frei nutzen, verändern, forken und weitergeben.

Tarnpost ist ein unabhängiges Projekt und steht in keiner Verbindung zu Stalwart Labs.
