# Datenschutzerklärung für die Browser-Erweiterung „Tarnpost“

Stand: 21. Dezember 2026

## Kurzfassung

Tarnpost verbindet sich mit deinen Mailservern und ausdrücklich freigegebenen JMAP- und OAuth-Hosts. Auf Wunsch sucht es nach einem passenden Server. Es gibt keinen Server des Entwicklers, keine Telemetrie und keine Werbung. Die deutsche und englische Oberfläche verwenden lokale Sprachdateien.

## Wer verarbeitet die Daten?

Das Projekt erhält über die Erweiterung keinerlei Daten. Für die Daten auf deinem Mailserver ist der Betreiber dieses Servers verantwortlich – in der Regel du selbst.

Wer Tarnpost selbst in einem Store veröffentlicht, ergänzt hier die eigenen Kontaktangaben.

## Welche Daten Tarnpost verarbeitet

| Daten | Zweck | Wo sie bleiben |
|---|---|---|
| Server-Adresse und Anmeldung deiner Konten: bei der empfohlenen Anmeldung über den Server ein Zugangsschlüssel (OAuth-Token), sonst Benutzername und App-Passwort | Anmeldung an deinem Mailserver | Der langlebige Schlüssel bzw. das App-Passwort liegt nur lokal in `chrome.storage.local`, der kurzlebige Zugangsschlüssel nur im Arbeitsspeicher (`chrome.storage.session`). Nie synchronisiert, nie protokolliert, nur an eingerichtete Server oder ausdrücklich freigegebene Hosts gesendet. Dein eigentliches Passwort gibst du bei der Anmeldung über den Server nur auf dessen Seite ein, Tarnpost sieht es nicht. |
| Liste deiner Tarnadressen (Adresse, Website, Beschreibung, Status, Datum) | Anzeige im Popup und optionaler Zähler | Wird vom eigenen Server geladen und nur im Arbeitsspeicher der Erweiterung gehalten (`chrome.storage.session`), damit nicht bei jeder Website neu gefragt wird. Wird gelöscht, wenn du den Browser beendest, das Konto entfernst oder seine Anmeldung änderst oder der Server sie ablehnt. |
| Website-Adresse (Domain und Pfad, ohne Parameter) des Tabs, für den du eine Tarnadresse erstellst | Die neue Adresse wird mit der Website verknüpft und erhält deren Namen als Präfix | Wird nur an deinen eigenen Mailserver gesendet und dort bei der Tarnadresse gespeichert, zusammen mit einem Zufallskennzeichen, das doppelte Adressen verhindert. |
| Einstellungen (Vorschläge und Adresszähler, Freigaben aus dem Leak-Check, erlaubte Weiterleitungs-Hosts) | Bedienung der Erweiterung | Nur lokal in `chrome.storage.local`. |
| Absender, Empfänger und Datum deiner neuesten E-Mails (höchstens 2000) | Nur wenn du den Leak-Check startest: Er prüft, ob eine Tarnadresse Post von Absendern bekommt, die nicht zur Website gehören | Wird von deinem eigenen Server gelesen und nur im geöffneten Tab ausgewertet. Nichts davon wird gespeichert. Betreff, Inhalt und Anhänge werden nie gelesen. |
| Ein Merker nach fehlgeschlagener Anmeldung | Verhindert wiederholte Anmeldeversuche, damit dein Server deine IP-Adresse nicht sperrt | Nur in `chrome.storage.session`. Wird beim Beenden des Browsers gelöscht. |

## Serversuche, Symbol und Export

Bei „Server suchen“ nutzt Tarnpost lokal den Domainteil deiner E-Mail-Adresse. Nach deiner Freigabe fragt es per HTTPS bis zu drei Hosts ab (mail, die Domain selbst und jmap). Diese sehen deine IP-Adresse und die angefragten Pfade. Tarnpost sendet bei der Suche weder die vollständige E-Mail-Adresse noch Zugangsdaten. Anschließend gibt es temporäre Einzelrechte zurück, soweit sie für bestehende Konten und Freigaben entbehrlich sind. Für die Bereinigung merkt sich Tarnpost die vorübergehend benötigten Serveradressen lokal. Nach einem Abbruch kann die Bereinigung bis zum nächsten Browserstart oder Öffnen der Einstellungen dauern.

Sind Vorschläge und Adresszähler eingeschaltet, vergleicht Tarnpost die Website lokal mit der Adressliste und zeigt die Anzahl aktiver Treffer am Symbol. Dazu kann es die Liste vom Mailserver aktualisieren. Die besuchte Domain wird für den Vergleich nicht an den Mailserver geschickt.

Der CSV-Export enthält die Tarnadressen des gewählten Kontos mit Status, Website, URL, Beschreibung, Zeitangaben und Ersteller. Die Datei enthält keine Anmeldedaten. Sie ist unverschlüsselt und bleibt nach der Deinstallation erhalten. Bewahre sie geschützt auf und lösche sie bei Bedarf selbst. Auch kopierte Adressen können in der Zwischenablage verbleiben.

## Formulare und Feldvorschläge

Wenn du das Einfügen im Popup, per Kontextmenü oder über das eingerichtete Tastenkürzel auslöst, prüft Tarnpost das ausgewählte Feld. Die Website kann die eingetragene Adresse lesen. Nach dem Einfügen auf diesen Wegen beobachtet Tarnpost das Feld nicht weiter.

Vorschläge in E-Mail-Feldern und Adresszähler sind optional und ab Werk ausgeschaltet. Beim Einschalten fragt der Browser nach Zugriff auf alle HTTPS-Websites. Tarnpost führt dort dann ein eigenes Skript aus, das leere E-Mail-Felder erkennt und ein kleines Symbol daran anzeigt. Es liest keine anderen Eingaben und sendet nichts an die Website. Eine Tarnadresse sieht die Website erst, wenn du sie einfügst. Beim Ausschalten entfernt Tarnpost das Skript und gibt den Zugriff zurück.

## Was Tarnpost nicht tut

- keine Analyse- oder Tracking-Dienste, keine Werbung, keine Cookies bei API-Aufrufen
- keine Übertragung an den Entwickler oder Werbenetzwerke
- kein Verkauf von Daten und keine Nutzung für andere Zwecke als die beschriebenen Funktionen
- kein Versand von E-Mails: Tarnadressen sind reine Empfangsadressen
- kein Laden von Code oder Schriftarten aus dem Internet

## Löschen

- **Konto entfernen** in den Einstellungen löscht das Profil, seine lokal gespeicherten Zugangsdaten und seine Absenderfreigaben für den Leak-Check. Solche Freigaben enthalten die Tarnadresse und die erlaubte Absenderdomain. Tarnpost versucht, die OAuth-Anmeldung beim Server zu widerrufen, wenn ein zugelassener Endpunkt verfügbar ist. Ein App-Passwort bleibt auf dem Server gültig, bis du es dort widerrufst. Nicht mehr benötigte Einzelfreigaben werden nach Möglichkeit zurückgegeben. Der optionale Zugriff auf alle HTTPS-Seiten wird separat ausgeschaltet.
- Wenn du die Erweiterung entfernst, löscht der Browser alle lokal gespeicherten Daten von Tarnpost.
- Deine Tarnadressen liegen auf deinem Mailserver. Löschen oder deaktivieren kannst du sie im Popup oder in der Weboberfläche deines Servers.

## Einhaltung der Chrome-Web-Store-Richtlinien

Die Nutzung von Daten, die Tarnpost über Chrome-Schnittstellen erhält, hält sich an die Chrome Web Store User Data Policy, einschließlich der Anforderungen zur eingeschränkten Nutzung („Limited Use“).

## Änderungen

Ändert sich, welche Daten Tarnpost verarbeitet, wird diese Erklärung vor der Veröffentlichung der neuen Version angepasst.
