[Deutsch](README.md) · **English**

![Tarnpost – a separate email address for every website](docs/images/banner.png)

# Tarnpost

Tarnpost is a browser extension for Chrome and Firefox that creates and manages masked email addresses on your own [Stalwart mail server](https://stalw.art). Every shop, forum and newsletter gets its own address, such as `bookshop.‹code›@example.com`. Mail arrives in your normal mailbox. If someone passes the address on, you disable just that one.

There is no service in between: Tarnpost talks directly to your server. No telemetry, no ads, no third-party account.

> [!IMPORTANT]
> **The packages are not signed** and are not in any store yet. In Chrome, you load Tarnpost through developer mode. In **Firefox it currently works only temporarily**: you have to load it again after every restart.

## Features

- **One address per website:** The popup shows the masked addresses for the current website first and creates a new one with a click, with an optional expiry date.
- **Right in the email field:** From the context menu, the popup, or optional suggestions next to the field. Password managers stay undisturbed.
- **Leak Check:** Shows which masked address receives mail from senders unrelated to the website, and can replace it for you.
- **Multiple accounts:** Including accounts on different servers, with automatic server discovery.
- **Secure sign-in:** You sign in on your own server's page (OAuth), so Tarnpost never sees your password. An app password works too.
- **Also:** Search, CSV export, address counter on the toolbar icon, dark mode, English and German.

| | |
|---|---|
| ![Popup with the masked addresses for the current website](docs/images/1-popup.png) | ![Suggestions right in the email field](docs/images/2-suggestions.png) |
| ![Leak Check with suspicious senders](docs/images/3-leak-check.png) | ![Settings with a signed-in account](docs/images/4-settings.png) |

## Requirements

- Your own Stalwart mail server, version 1.0 or later, with the Masked Email feature, reachable over HTTPS. Tested with 1.3.2.
- Chrome or another Chromium browser from version 116, or Firefox from version 128.

By default, Stalwart allows only 5 masked addresses per account. Administrators can raise the limit with `maxMaskedAddresses`.

## Installation

Download the right package from the [releases page](../../releases/latest).

### Chrome, Edge, Brave and other Chromium browsers

1. Download `tarnpost-2.3.7.zip` and unpack it into a folder that can stay where it is.
2. Open `chrome://extensions` and turn on **Developer mode** at the top right.
3. Click **Load unpacked** and select the folder.

There are no automatic updates. For a new version, replace the contents of the folder and reload the extension on the same page.

### Firefox (temporary only)

1. Download `tarnpost-2.3.7-firefox.zip`. You don't need to unpack it.
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on** and select the ZIP file.

Firefox removes temporary add-ons when it closes. A permanent installation needs a package signed by Mozilla, which does not exist yet.

## Getting started

1. Open the settings with the gear icon in the popup.
2. Enter your server's address, for example `https://mail.example.com`, or let Tarnpost look for it based on your email address.
3. Click **Sign in with Stalwart** and confirm on your server's page.
4. Open a website and create your first masked address in the popup. `Alt+Shift+T` (Mac: `⌥⇧T`) opens it from the keyboard.

Masked addresses only receive mail. You can't reply or send from them.

## Privacy

Credentials stay in your browser and are never synced. Tarnpost only asks for access to your server. It needs access to all HTTPS websites only if you turn on suggestions in email fields. The Leak Check reads sender, recipient and date, never the subject or content.

## Documentation

The detailed documentation is in German: [manual](docs/HANDBUCH.md), [architecture](docs/ARCHITEKTUR.md), [JMAP interface](docs/JMAP.md), [privacy policy](docs/DATENSCHUTZ.md) and [changelog](CHANGELOG.md).

## Development

Plain JavaScript with no build step and no dependencies. For Chrome, load the project folder directly as an unpacked extension.

Browser tests: start a server and open `http://localhost:8765/tests/test-runner.html`.

```bash
python3 -m http.server 8765 --bind 127.0.0.1
```

Build both packages into `dist/`:

```bash
python3 scripts/pack.py
```

Bug reports and pull requests are welcome. Please don't post credentials, real addresses or server names in issues.

## License

[MIT](LICENSE). You are free to use, modify, fork and share Tarnpost.

Tarnpost is an independent project and is not affiliated with Stalwart Labs.
