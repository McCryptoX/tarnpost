// CLI test runner for macOS JavaScriptCore (`jsc -m tests/run-cli.mjs`).
// Provides minimal Web API polyfills that standalone jsc lacks.

if (!globalThis.TextEncoder) {
  globalThis.TextEncoder = class {
    encode(text) {
      return Uint8Array.from(unescape(encodeURIComponent(text)), (c) => c.charCodeAt(0));
    }
  };
}
if (!globalThis.btoa) {
  globalThis.btoa = (text) => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let out = "";
    for (let i = 0; i < text.length; i += 3) {
      const n = (text.charCodeAt(i) << 16) | (text.charCodeAt(i + 1) << 8) | text.charCodeAt(i + 2);
      out += alphabet[n >> 18] + alphabet[(n >> 12) & 63] +
        (i + 1 < text.length ? alphabet[(n >> 6) & 63] : "=") +
        (i + 2 < text.length ? alphabet[n & 63] : "=");
    }
    return out;
  };
}

if (!globalThis.crypto) {
  globalThis.crypto = {
    getRandomValues: (bytes) => bytes.map(() => Math.floor(Math.random() * 256)),
  };
}

if (typeof globalThis.URL === "undefined") {
  globalThis.URL = class URL {
    constructor(input) {
      const str = String(input);
      const match = str.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/);
      if (!match) {
        throw new TypeError(`Invalid URL: ${str}`);
      }
      this.protocol = `${match[1].toLowerCase()}:`;
      const at = match[2].lastIndexOf("@");
      [this.username = "", this.password = ""] = at < 0 ? [] : match[2].slice(0, at).split(":");
      this.host = match[2].slice(at + 1).toLowerCase();
      if (this.protocol === "https:") this.host = this.host.replace(/:443$/, "");
      if (!this.host || /\s/.test(this.host)) throw new TypeError("Invalid host");
      this.hostname = this.host.replace(/:\d+$/, "");
      this.pathname = match[3] || "/";
      this.search = match[4] || "";
      this.hash = match[5] || "";
      this.origin = `${this.protocol}//${this.host}`;
      this.href = `${this.origin}${this.pathname}${this.search}${this.hash}`;
    }
    toString() {
      return this.href;
    }
  };
}

if (typeof globalThis.URLSearchParams === "undefined") {
  globalThis.URLSearchParams = class URLSearchParams {
    constructor(init = "") {
      this._entries = [];
      if (typeof init === "string") {
        const clean = init.startsWith("?") ? init.slice(1) : init;
        if (clean) {
          for (const pair of clean.split("&")) {
            const idx = pair.indexOf("=");
            const k = idx >= 0 ? pair.slice(0, idx) : pair;
            const v = idx >= 0 ? pair.slice(idx + 1) : "";
            this._entries.push([
              decodeURIComponent(k.replace(/\+/g, " ")),
              decodeURIComponent(v.replace(/\+/g, " ")),
            ]);
          }
        }
      } else if (init && typeof init === "object") {
        for (const [k, v] of Object.entries(init)) {
          this._entries.push([k, String(v)]);
        }
      }
    }
    entries() {
      return this._entries[Symbol.iterator]();
    }
    toString() {
      return this._entries
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join("&");
    }
  };
}

if (typeof globalThis.AbortController === "undefined") {
  globalThis.AbortController = class AbortController {
    constructor() {
      const listeners = [];
      this.signal = {
        aborted: false,
        addEventListener(type, fn) {
          if (type === "abort") {
            listeners.push(fn);
          }
        },
        removeEventListener(type, fn) {
          if (type !== "abort") {
            return;
          }
          const idx = listeners.indexOf(fn);
          if (idx >= 0) {
            listeners.splice(idx, 1);
          }
        },
      };
      this.abort = () => {
        if (this.signal.aborted) {
          return;
        }
        this.signal.aborted = true;
        for (const fn of listeners.slice()) {
          fn();
        }
      };
    }
  };
}

if (typeof globalThis.AbortSignal === "undefined") {
  globalThis.AbortSignal = {
    timeout(ms) {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    },
  };
}

if (typeof globalThis.setTimeout === "undefined") {
  let nextTimerId = 1;
  const cancelled = new Set();
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    const id = nextTimerId++;
    // Logical time only. Give promise-based mock requests a chance to resolve.
    let tick = Promise.resolve();
    for (let i = 0; i < Math.min(64, Math.ceil(ms / 250)); i++) tick = tick.then(() => {});
    tick.then(() => {
      if (!cancelled.delete(id)) fn(...args);
    });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    cancelled.add(id);
  };
}

const { runAllTests } = await import("./test-suite.js");
const report = await runAllTests();

// Verify _locales/de and _locales/en JSON syntax and 100% key parity (when readFile exists in jsc).
if (typeof readFile === "function") {
  const de = JSON.parse(readFile("_locales/de/messages.json"));
  const en = JSON.parse(readFile("_locales/en/messages.json"));
  const deKeys = Object.keys(de).sort();
  const enKeys = Object.keys(en).sort();
  const missingInEn = deKeys.filter((k) => !(k in en));
  const missingInDe = enKeys.filter((k) => !(k in de));
  if (missingInEn.length > 0 || missingInDe.length > 0) {
    throw new Error(
      `Locale mismatch! missingInEn=${missingInEn.join(",")} missingInDe=${missingInDe.join(",")}`
    );
  }
  for (const [lang, dict] of [
    ["de", de],
    ["en", en],
  ]) {
    for (const [k, entry] of Object.entries(dict)) {
      const used = [...entry.message.matchAll(/\$(\w+)\$/g)].map((m) => m[1]);
      const defined = Object.keys(entry.placeholders || {});
      if (entry.message.replace(/\$\w+\$/g, "").includes("$") ||
          used.some((key) => !defined.includes(key)) ||
          defined.some((key) => !used.includes(key) ||
            !/^\$[1-9]$/.test(entry.placeholders[key].content)) ||
          JSON.stringify(de[k].placeholders) !== JSON.stringify(en[k].placeholders)) {
        throw new Error(`Invalid or inconsistent placeholders: ${lang}.${k}`);
      }
      if (!entry || typeof entry.message !== "string" || !entry.message.trim()) {
        throw new Error(`Empty i18n message: ${lang}.${k}`);
      }
    }
  }
  print(`PASS: _locales/de & _locales/en Schlüssel-Parität (${deKeys.length} Einträge)`);
}

for (const item of report.results) {
  print(`${item.ok ? "PASS" : "FAIL"} (${item.durationMs} ms): ${item.name}`);
  if (!item.ok && item.error) {
    print(`  -> ${item.error}`);
  }
}
print(`\nErgebnis: ${report.passed}/${report.total} Tests bestanden.`);

if (report.failed > 0) {
  throw new Error(`${report.failed} Test(s) fehlgeschlagen.`);
}
