/*
 * Tarnpost – suggestions in empty e-mail fields (optional feature).
 *
 * Registered by the service worker only while the setting is on and the user has
 * granted access to websites. Runs as a classic content script (no ES modules).
 *
 * Privacy: the page never talks to the mail server. This script only asks the
 * service worker, which decides the website from Chrome's own sender info (using
 * the iframe's own URL for cross-site iframes) and returns addresses for that
 * website only. The panel lives in a closed shadow root, uses zero innerHTML,
 * and reacts only to real user interactions (event.isTrusted).
 */
(() => {
  if (window.__tarnpostFieldSuggest) {
    return;
  }

  window.__tarnpostFieldSuggest = true;

  const EMAIL_HINT = /e-?mail/i;
  // Exclusions apply to every input type, including type="email": recipient,
  // CC/BCC, invitation, search and other-people contact fields never get
  // suggestions, while sign-up, login, newsletter, order and own-contact
  // fields (which carry none of these words) stay eligible.
  const EXCLUDE_HINT =
    /\b(search|suche|suchfeld|filter|query|recipient|invite|einlad\w*|cc|bcc)\b|empf[aä]nger|mehrfach|multiple recipients|freund\w*|friend|bekannte\w*|kolleg\w*/i;
  // Very short field labels that mean "recipient" in German and English.
  // Only exact short values match, so sentences like "Sign up to our
  // newsletter" or "Anmeldung" never trigger this exclusion.
  const SHORT_RECIPIENT_LABEL = /^(an|to|cc|bcc|empfänger|empfaenger|recipient|recipients)[:.]?$/i;
  const TEXT_TYPES = new Set(["", "text"]);
  const SVG_NS = "http://www.w3.org/2000/svg";
  const IS_MAC = /mac/i.test(
    navigator.userAgentData?.platform || navigator.platform || ""
  );
  // macOS calls the Alt key "Option" (⌥); Chrome reports it as altKey either way.
  const OPEN_KEY_LABEL = IS_MAC ? "⌥↓" : "Alt+↓";
  // Firefox handles arrow keys and Enter for its own e-mail mask offer (Relay)
  // before any page script. Only keyboard focus outside the field avoids that.
  const PANEL_TAKES_FOCUS = chrome.runtime.getURL("").startsWith("moz-extension:");

  function t(key, subs = [], fallback = "") {
    const list = Array.isArray(subs) ? subs.map(String) : [String(subs)];
    try {
      const msg = chrome.i18n?.getMessage?.(key, list);
      if (msg) {
        return msg;
      }
    } catch {
      // fallback below
    }
    return String(fallback || key).replace(/\$([1-9])/g, (match, n) => list[n - 1] ?? match);
  }

  let host = null;
  let shadow = null;
  let panel = null;
  let currentField = null;
  let iconHost = null;
  let iconField = null;
  let panelVersion = 0;
  let creating = false;
  const pendingCreates = new Set();
  let repositionQueued = false;
  let alive = true;
  let actionButtons = [];
  let highlightedIndex = -1;
  const dismissedFields = new WeakSet();
  const consumedKeys = new Set();
  let quietFocus = false;

  /* ---------------------------------------------------------------- helpers */

  function getAssociatedLabelText(element) {
    const parts = [];
    if (element.labels && element.labels.length > 0) {
      for (const label of element.labels) {
        if (label?.textContent) {
          parts.push(label.textContent.trim());
        }
      }
    }
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      for (const id of labelledBy.split(/\s+/)) {
        const ref = id ? element.getRootNode().getElementById?.(id) : null;
        if (ref?.textContent) {
          parts.push(ref.textContent.trim());
        }
      }
    }
    return parts.join(" ");
  }

  function isEmailField(element) {
    if (!(element instanceof HTMLInputElement)) {
      return false;
    }
    if (element.disabled || element.readOnly || element.multiple) {
      return false;
    }
    const role = (element.getAttribute("role") || "").toLowerCase();
    if (role === "searchbox" || role === "combobox") {
      return false;
    }
    const type = (element.getAttribute("type") || "").toLowerCase();
    const hints = [
      element.getAttribute("autocomplete"),
      element.name,
      element.id,
      element.getAttribute("placeholder"),
      element.getAttribute("aria-label"),
      getAssociatedLabelText(element),
    ]
      .filter(Boolean)
      .join(" ");

    const shortValues = [
      element.getAttribute("autocomplete"),
      element.name,
      element.id,
      element.getAttribute("aria-label"),
      getAssociatedLabelText(element),
    ]
      .filter(Boolean)
      .map((value) => String(value).trim());
    if (shortValues.some((value) => SHORT_RECIPIENT_LABEL.test(value))) {
      return false;
    }
    // Exclusions hold for type="email" too: a recipient field stays a
    // recipient field no matter which input type the page chose.
    if (EXCLUDE_HINT.test(hints)) {
      return false;
    }
    if (/\b(search|suche|suchfeld)\b/i.test(hints)) {
      return false;
    }
    if (type === "email") {
      return true;
    }
    if (!TEXT_TYPES.has(type)) {
      return false;
    }
    return EMAIL_HINT.test(hints);
  }

  function isVisible(element) {
    if (!element.isConnected) {
      return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /** Puts important inline styles on our hosts, so page CSS cannot hide or move them. */
  function setImportant(element, styles) {
    for (const [prop, value] of Object.entries(styles)) {
      element.style.setProperty(prop, value, "important");
    }
  }

  const HOST_BASE_STYLE = {
    all: "initial",
    position: "fixed",
    "z-index": "2147483647",
    display: "block",
    visibility: "visible",
    opacity: "1",
    transform: "none",
    filter: "none",
    "pointer-events": "auto",
    margin: "0",
    padding: "0",
    border: "0",
    background: "transparent",
    overflow: "visible",
    inset: "auto",
    top: "0px",
    left: "0px",
  };

  /**
   * Where our overlay must live: inside an open modal <dialog> or popover that
   * contains the field (those sit in the browser's top layer and make the rest
   * of the page inert), otherwise on <html> (a transformed <body> would break
   * fixed positioning).
   */
  function getOverlayContainer(field) {
    let node = field;
    while (node) {
      if (node instanceof Element) {
        if (node.tagName === "DIALOG" && node.open) {
          return node;
        }
        if (node.hasAttribute("popover")) {
          try {
            if (node.matches(":popover-open")) {
              return node;
            }
          } catch {
            // :popover-open unsupported
          }
        }
      }
      if (node.parentNode) {
        node = node.parentNode;
      } else if (node instanceof ShadowRoot) {
        node = node.host;
      } else {
        node = null;
      }
    }
    return document.documentElement;
  }

  function attachTo(element, field) {
    const container = getOverlayContainer(field);
    if (element.parentNode !== container) {
      container.appendChild(element);
    }
    promoteToTopLayer(element);
  }

  /**
   * Shows the overlay as a manual popover: it then lives in the browser's top
   * layer, above modal dialogs, and is neither clipped nor shifted by a
   * transformed or scrolling ancestor. Placing it inside the open dialog (see
   * getOverlayContainer) keeps it clickable while the rest of the page is inert.
   */
  function promoteToTopLayer(element) {
    if (typeof element.showPopover !== "function") {
      return;
    }
    if (!element.hasAttribute("popover")) {
      element.setAttribute("popover", "manual");
    }
    try {
      if (!element.matches(":popover-open")) {
        element.showPopover();
      }
    } catch {
      // Not connected or popover unsupported: stays a normal fixed element.
    }
  }

  /** Places a fixed element at viewport coordinates, even inside a transformed container. */
  function placeFixed(element, left, top) {
    setImportant(element, { left: `${left}px`, top: `${top}px` });
    const rect = element.getBoundingClientRect();
    const dx = rect.left - left;
    const dy = rect.top - top;
    if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
      setImportant(element, { left: `${left - dx}px`, top: `${top - dy}px` });
    }
  }

  function sendMessage(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError || !response) {
            resolve({
              ok: false,
              error: t("csUnreachable", [], "Tarnpost ist nicht erreichbar. Bitte die Seite neu laden."),
              needsOptions: false,
            });
            return;
          }
          if (response.disabled) {
            shutdown();
            resolve({ ok: false, error: "", needsOptions: false, dead: true });
            return;
          }
          resolve(response);
        });
      } catch {
        shutdown();
        resolve({ ok: false, error: "", needsOptions: false, dead: true });
      }
    });
  }

  function copyFallback(text, restoreFocusTo) {
    const wrapper = document.createElement("div");
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "");
      textarea.style.cssText =
        "position:fixed;top:-9999px;left:-9999px;opacity:0;";
      wrapper.attachShadow({ mode: "closed" }).appendChild(textarea);
      document.body.appendChild(wrapper);
      textarea.select();
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      wrapper.remove();
      if (restoreFocusTo?.isConnected && document.activeElement === document.body) {
        try {
          restoreFocusTo.focus({ preventScroll: true });
        } catch {
          // ignore
        }
      }
    }
  }

  async function copyText(text, restoreFocusTo) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // fall through to legacy fallback
    }
    return copyFallback(text, restoreFocusTo);
  }

  function canFill(field) {
    return alive && field?.isConnected && isEmailField(field) && isInUse(field) &&
      isVisible(field) && !field.value;
  }

  function panelHasFocus() {
    return Boolean(shadow?.activeElement);
  }

  /** The user is still at this field: in the field itself or in our panel for it. */
  function isInUse(field) {
    return field.matches(":focus") || (field === currentField && panelHasFocus());
  }

  /**
   * Moves focus between the field and our panel without telling the page:
   * otherwise it might validate the empty field or pull focus back into a dialog.
   */
  function moveFocus(target) {
    quietFocus = true;
    try {
      target.focus({ preventScroll: true });
    } catch {
      // ignore
    } finally {
      quietFocus = false;
    }
  }

  function returnFocus() {
    if (panelHasFocus() && currentField?.isConnected) {
      moveFocus(currentField);
    }
  }

  function onAnyFocusChange(event) {
    if (quietFocus) {
      event.stopImmediatePropagation();
    }
  }

  function fillField(field, email) {
    returnFocus();
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value"
    );
    if (descriptor?.set) {
      descriptor.set.call(field, email);
    } else {
      field.value = email;
    }
    field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    try {
      field.focus({ preventScroll: true });
    } catch {
      // ignore
    }
  }

  /* ------------------------------------------------------------------ panel */

  const STYLE = `
    :host { all: initial; }
    .panel {
      box-sizing: border-box;
      width: 100%;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 13px;
      line-height: 1.4;
      color: #182033;
      background: #ffffff;
      border: 1px solid #dfe3ee;
      border-radius: 10px;
      box-shadow: 0 10px 28px rgba(16, 24, 40, 0.18);
      padding: 8px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      outline: none;
      max-height: calc(100vh - 16px);
      overflow-y: auto;
    }
    .head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 0 2px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 6px;
      font-weight: 700;
      font-size: 12px;
      color: #3949ab;
      min-width: 0;
    }
    .profile-pill {
      font-size: 10.5px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 999px;
      background: #eef0f8;
      color: #3949ab;
      border: 1px solid #d5daf0;
      max-width: 120px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: inherit;
    }
    button.profile-pill {
      cursor: pointer;
    }
    button.profile-pill:hover {
      background: #e1e5f5;
      border-color: #3949ab;
    }
    .close {
      border: none;
      background: transparent;
      color: #5a647a;
      font-size: 16px;
      line-height: 1;
      cursor: pointer;
      padding: 0 4px;
      border-radius: 4px;
      flex-shrink: 0;
    }
    .close:hover { background: #f0f2f8; }
    .label {
      font-size: 11px;
      font-weight: 600;
      color: #5a647a;
      padding: 0 2px;
    }
    .frame-note {
      font-size: 10.5px;
      color: #9c4a00;
      background: #fff3e0;
      border-radius: 5px;
      padding: 3px 6px;
    }
    .option {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 1px;
      width: 100%;
      text-align: left;
      border: 1px solid transparent;
      background: #f6f7fb;
      border-radius: 7px;
      padding: 6px 8px;
      cursor: pointer;
      font: inherit;
      color: inherit;
    }
    .option:hover, .option:focus-visible, .option.is-highlighted {
      border-color: #3949ab;
      background: #eef0fa;
      outline: none;
    }
    .email {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
      font-weight: 600;
    }
    .email-local { word-break: break-all; }
    .email-domain { white-space: nowrap; opacity: 0.65; font-weight: 500; }
    .desc { font-size: 11px; color: #5a647a; }
    .primary {
      width: 100%;
      border: 1px solid transparent;
      border-radius: 7px;
      padding: 8px 10px;
      background: #3949ab;
      color: #ffffff;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      text-align: center;
    }
    .primary:hover, .primary.is-highlighted {
      background: #2f3d96;
      box-shadow: 0 0 0 2px rgba(57, 73, 171, 0.3);
    }
    .primary.secondary {
      background: transparent;
      color: #3949ab;
      border: 1px solid #dfe3ee;
    }
    .primary.secondary:hover, .primary.secondary.is-highlighted {
      background: #f0f2f8;
      border-color: #3949ab;
      box-shadow: none;
    }
    .primary:disabled { opacity: 0.6; cursor: default; }
    .preview {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
      color: #5a647a;
      padding: 0 2px;
      overflow-wrap: anywhere;
    }
    .kbd-hint {
      font-size: 10px;
      color: #828ca1;
      padding: 0 2px;
    }
    .muted { color: #5a647a; padding: 2px; }
    .error {
      color: #b42318;
      background: #fef2f2;
      border: 1px solid #f8c7c4;
      border-radius: 7px;
      padding: 6px 8px;
      font-size: 12px;
    }
    @media (prefers-color-scheme: dark) {
      .panel { color: #eef1f7; background: #1a2030; border-color: #2e3852; box-shadow: 0 10px 28px rgba(0,0,0,0.45); }
      .brand { color: #8c9bff; }
      .profile-pill { background: #262f47; color: #b7c2ff; border-color: #3a4668; }
      button.profile-pill:hover { background: #303b59; border-color: #8c9bff; }
      .close, .label, .desc, .preview, .muted { color: #a1abc2; }
      .kbd-hint { color: #7e89a3; }
      .frame-note { color: #fbbf24; background: rgba(245,158,11,0.16); }
      .close:hover, .primary.secondary:hover, .primary.secondary.is-highlighted { background: #232b40; border-color: #6c7dff; }
      .option { background: #232b40; }
      .option:hover, .option:focus-visible, .option.is-highlighted { border-color: #6c7dff; background: #2b3550; }
      .primary { background: #6c7dff; color: #0f1320; }
      .primary:hover, .primary.is-highlighted { background: #5869f0; box-shadow: 0 0 0 2px rgba(108, 125, 255, 0.35); }
      .primary.secondary { background: transparent; color: #8c9bff; border-color: #2e3852; }
      .error { color: #f38078; background: rgba(217,45,32,0.16); border-color: rgba(240,106,97,0.4); }
    }
  `;

  function svgEl(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, v);
    }
    return node;
  }

  function createBrandIcon() {
    const svg = svgEl("svg", {
      width: "18",
      height: "18",
      viewBox: "0 0 128 128",
      "aria-hidden": "true",
    });
    svg.appendChild(svgEl("rect", { x: "2", y: "2", width: "124", height: "124", rx: "28", fill: "#3c4ac6" }));
    svg.appendChild(svgEl("rect", { x: "14", y: "34", width: "100", height: "72", rx: "12", fill: "#ffffff" }));
    svg.appendChild(
      svgEl("path", {
        d: "M22 44 L64 84 L106 44",
        fill: "none",
        stroke: "#4f5bd5",
        "stroke-width": "11",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      })
    );
    svg.appendChild(
      svgEl("path", {
        fill: "#121735",
        stroke: "#ffffff",
        "stroke-width": "4",
        "stroke-linejoin": "round",
        d: "M8 42 C16 26 42 24 64 34 C86 24 112 26 120 42 C124 52 114 66 95 67 C81 68 72 60 64 56 C56 60 47 68 33 67 C14 66 4 52 8 42 Z",
      })
    );
    svg.appendChild(
      svgEl("path", {
        fill: "#6ee7b7",
        d: "M26 46 C33 38 47 39 53 48 C46 55 32 55 26 46 Z",
      })
    );
    svg.appendChild(
      svgEl("path", {
        fill: "#6ee7b7",
        d: "M102 46 C95 38 81 39 75 48 C82 55 96 55 102 46 Z",
      })
    );
    return svg;
  }

  function ensureHost(field) {
    if (host && host.isConnected) {
      attachTo(host, field);
      return;
    }
    host = document.createElement("div");
    setImportant(host, { ...HOST_BASE_STYLE, width: "320px" });
    shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = STYLE;
    panel = document.createElement("div");
    panel.className = "panel";
    panel.tabIndex = -1;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", t("csPanelAria", [], "Tarnpost-Vorschläge"));
    shadow.appendChild(style);
    shadow.appendChild(panel);

    panel.addEventListener("mousedown", (event) => event.preventDefault());
    attachTo(host, field);
  }

  /* ------------------------------------------------------- symbol (login) */

  const ICON_STYLE = `
    :host { all: initial; }
    button {
      box-sizing: border-box;
      width: 22px;
      height: 22px;
      padding: 1px;
      margin: 0;
      border: 1px solid #ffffff;
      border-radius: 7px;
      background: #3c4ac6;
      box-shadow: 0 2px 6px rgba(16, 24, 40, 0.3);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    button:hover { background: #2f3d96; transform: scale(1.08); }
    svg { width: 18px; height: 18px; display: block; }
  `;

  function showIcon(field) {
    removeIcon();
    iconField = field;
    iconHost = document.createElement("div");
    setImportant(iconHost, { ...HOST_BASE_STYLE, width: "22px", height: "22px" });
    const iconShadow = iconHost.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = ICON_STYLE;
    const button = document.createElement("button");
    button.type = "button";
    button.tabIndex = -1;
    button.title = t(
      "csIconTitle",
      [OPEN_KEY_LABEL],
      `Tarnpost: Tarnadressen für diese Website anzeigen (${OPEN_KEY_LABEL})`
    );
    button.setAttribute("aria-label", t("csIconAria", [], "Tarnpost-Vorschläge öffnen"));
    button.appendChild(createBrandIcon());
    button.addEventListener("mousedown", (event) => event.preventDefault());
    onTrustedClick(button, () => {
      const target = iconField;
      if (target) {
        void open(target);
      }
    });
    iconShadow.appendChild(style);
    iconShadow.appendChild(button);
    attachTo(iconHost, field);
    positionIcon();
  }

  function removeIcon() {
    if (iconHost) {
      iconHost.remove();
    }
    iconHost = null;
    iconField = null;
  }

  function positionIcon() {
    if (!iconHost || !iconField) {
      return;
    }
    if (!isVisible(iconField)) {
      removeIcon();
      return;
    }
    // Top-right corner, half over the border: away from the vertically centred
    // icons that password managers put inside the field.
    const rect = iconField.getBoundingClientRect();
    const left = Math.min(Math.max(4, rect.right - 16), window.innerWidth - 26);
    const top = Math.max(4, rect.top - 11);
    placeFixed(iconHost, left, top);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    return node;
  }

  function emailNode(email) {
    const wrap = el("span", "email");
    const at = email.lastIndexOf("@");
    if (at <= 0) {
      wrap.textContent = email;
      return wrap;
    }
    wrap.appendChild(el("span", "email-local", email.slice(0, at)));
    wrap.appendChild(document.createElement("wbr"));
    wrap.appendChild(el("span", "email-domain", email.slice(at)));
    return wrap;
  }

  function onTrustedClick(button, handler) {
    button.addEventListener("click", (event) => {
      if (!event.isTrusted) {
        return;
      }
      handler(event);
    });
  }

  function resetSelection() {
    actionButtons = [];
    highlightedIndex = -1;
  }

  function applyHighlight(nextIndex) {
    if (actionButtons.length === 0) {
      highlightedIndex = -1;
      return;
    }
    highlightedIndex =
      ((nextIndex % actionButtons.length) + actionButtons.length) %
      actionButtons.length;
    for (let i = 0; i < actionButtons.length; i += 1) {
      actionButtons[i].button.classList.toggle(
        "is-highlighted",
        i === highlightedIndex
      );
    }
  }

  function renderFrame(result = null) {
    resetSelection();
    panel.textContent = "";
    const head = el("div", "head");
    const brand = el("div", "brand");
    brand.appendChild(createBrandIcon());
    brand.appendChild(el("span", "", "Tarnpost"));

    if (result?.activeProfile?.name) {
      const profiles = Array.isArray(result.profiles) ? result.profiles : [];
      const configured = profiles.filter((p) => p.configured);
      if (configured.length > 1) {
        const idx = configured.findIndex((p) => p.id === result.activeProfile.id);
        const nextProfile = configured[(idx + 1) % configured.length];
        const pill = el("button", "profile-pill", result.activeProfile.name);
        pill.type = "button";
        pill.title = t(
          "csSwitchProfileTitle",
          [nextProfile.name],
          `Konto wechseln zu ${nextProfile.name}`
        );
        onTrustedClick(pill, () => void handleSwitchProfile(nextProfile.id));
        brand.appendChild(pill);
      }
    }

    const closeBtn = el("button", "close", "×");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", t("commonClose", [], "Schließen"));
    closeBtn.title = t("csCloseTitle", [], "Schließen (Esc)");
    onTrustedClick(closeBtn, () => dismiss());
    head.appendChild(brand);
    head.appendChild(closeBtn);
    panel.appendChild(head);
  }

  function renderLoading() {
    renderFrame();
    panel.appendChild(el("div", "muted", t("csSearching", [], "Suche Tarnadressen für diese Website…")));
  }

  function renderError(result, profileId = result?.profileId) {
    renderFrame();
    panel.appendChild(el("div", "error", result.error));
    if (result.needsOptions) {
      panel.appendChild(optionsButton(result.needsLogin, profileId));
    }
  }

  function optionsButton(needsLogin = false, profileId = "") {
    const button = el("button", "primary secondary", needsLogin
      ? t("commonSignInAgain", [], "Neu anmelden")
      : t("commonOpenSettings", [], "Einstellungen öffnen"));
    button.type = "button";
    const action = () => {
      void sendMessage({
        type: "tarnpost:openOptions",
        relogin: needsLogin,
        ...(profileId ? { profileId } : {}),
      });
      close();
    };
    onTrustedClick(button, action);
    // Same keyboard path as the address and create buttons (arrows + Enter).
    actionButtons.push({ button, run: action });
    return button;
  }

  function renderResult(result) {
    renderFrame(result);

    if (!result.configured) {
      panel.appendChild(
        el("div", "muted", t("csNotConfigured", [], "Tarnpost ist noch nicht eingerichtet."))
      );
      panel.appendChild(optionsButton());
      return;
    }

    if (result.isCrossOriginFrame) {
      panel.appendChild(
        el(
          "div",
          "frame-note",
          t(
            "csCrossOriginNote",
            [result.site],
            `Eingebettetes Formular von ${result.site} (nicht die Hauptseite).`
          )
        )
      );
    }

    const matches = Array.isArray(result.matches) ? result.matches : [];
    if (matches.length > 0) {
      panel.appendChild(
        el(
          "div",
          "label",
          matches.length === 1
            ? t("csExistingOne", [result.site], `Vorhandene Tarnadresse für ${result.site}:`)
            : t("csExistingMany", [result.site], `Vorhandene Tarnadressen für ${result.site}:`)
        )
      );
      for (const match of matches) {
        const option = el("button", "option");
        option.type = "button";
        option.appendChild(emailNode(match.email));
        if (match.description && match.description !== result.site) {
          option.appendChild(el("span", "desc", match.description));
        }
        const action = () => {
          if (!creating && canFill(currentField)) {
            fillField(currentField, match.email);
          }
          close();
        };
        onTrustedClick(option, action);
        actionButtons.push({ button: option, run: action });
        panel.appendChild(option);
      }
    } else {
      panel.appendChild(
        el("div", "label", t("csNoneYet", [result.site], `Noch keine Tarnadresse für ${result.site}.`))
      );
    }

    const createBtn = el(
      "button",
      matches.length > 0 ? "primary secondary" : "primary",
      matches.length > 0
        ? t("csCreateAnother", [], "Weitere Tarnadresse erstellen")
        : t("csCreateNew", [], "Neue Tarnadresse erstellen")
    );
    createBtn.type = "button";
    const createAction = () => void handleCreate(createBtn, result.activeProfile?.id);
    onTrustedClick(createBtn, createAction);
    actionButtons.push({ button: createBtn, run: createAction });
    panel.appendChild(createBtn);

    const prefix = result.prefix || t("commonRandomPlaceholder", [], "‹zufällig›");
    const code = t("commonCodePlaceholder", [], "‹Code›");
    const domain = result.accountDomain ? `@${result.accountDomain}` : "";
    panel.appendChild(
      el("div", "preview", t("csPreview", [prefix, code, domain], `Wird z. B.: ${prefix}.${code}${domain}`))
    );
    panel.appendChild(
      el("div", "kbd-hint", t("csKbdHint", [], "↑/↓ wählen · Enter einfügen · Esc schließen"))
    );
  }

  async function handleSwitchProfile(profileId) {
    if (creating) return;
    const version = ++panelVersion;
    const field = currentField;
    renderLoading();
    position();
    const result = await sendMessage({ type: "tarnpost:switchProfile", profileId });
    if (result.dead || version !== panelVersion || currentField !== field) {
      return;
    }
    if (result.ignored) {
      close();
      return;
    }
    if (!result.ok) {
      renderError(result, profileId);
    } else {
      renderResult(result);
    }
    settlePosition();
  }

  async function handleCreate(button, profileId) {
    if (pendingCreates.has(profileId) || creating || button.disabled || !canFill(currentField)) return;
    pendingCreates.add(profileId);
    creating = true;
    const field = currentField;
    const version = panelVersion;
    button.disabled = true;
    button.textContent = t("csCreating", [], "Erstelle…");
    try {
      const response = await sendMessage({ type: "tarnpost:create", profileId });
      // A late response cannot overwrite typed text, change the clipboard
      // after dismissal, or close a newly opened panel.
      if (response.dead || version !== panelVersion || currentField !== field) return;
      if (response.ignored || !canFill(field)) {
        close();
        return;
      }
      if (!response.ok) {
        renderError(response, profileId);
        settlePosition();
        return;
      }
      if (!response.configured || !response.email) {
        close();
        return;
      }
      fillField(field, response.email);
      if (currentField === field) close();
      await copyText(response.email, field);
    } finally {
      pendingCreates.delete(profileId);
      if (version === panelVersion) creating = false;
    }
  }

  function position() {
    if (!host || !currentField) {
      return;
    }
    if (!isVisible(currentField)) {
      close();
      return;
    }
    const rect = currentField.getBoundingClientRect();
    const width = Math.min(Math.max(rect.width, 300), 380, window.innerWidth - 16);
    const left = Math.min(Math.max(8, rect.left), window.innerWidth - width - 8);
    setImportant(host, { width: `${width}px` });

    const panelHeight = host.getBoundingClientRect().height || 120;
    const below = rect.bottom + 4;
    const fitsBelow = below + panelHeight <= window.innerHeight - 8;
    const above = rect.top - panelHeight - 4;
    const top = fitsBelow ? below : Math.max(8, above);
    placeFixed(host, left, top);
    if (!isCovered()) {
      return;
    }
    // A password manager shows its own list here: move out of its way.
    const spots = [
      [left, below],
      [left, above],
      [rect.right + 12, rect.top],
      [rect.left - width - 12, rect.top],
    ];
    for (const [x, y] of spots) {
      if (x < 8 || y < 8 || x + width > window.innerWidth - 8 || y + panelHeight > window.innerHeight - 8) {
        continue;
      }
      placeFixed(host, x, y);
      if (!isCovered()) {
        return;
      }
    }
    placeFixed(host, left, top);
  }

  function isCovered() {
    const rect = host.getBoundingClientRect();
    const root = host.getRootNode();
    // A grid, not only the middle column: a list can cover just one corner.
    return [0.1, 0.5, 0.9].some((yPart) =>
      [0.1, 0.5, 0.9].some((xPart) => {
        const node = root.elementFromPoint(
          rect.left + rect.width * xPart,
          rect.top + rect.height * yPart
        );
        return node !== null && node !== host;
      })
    );
  }

  /** Password managers move their list to the front a moment later: look again. */
  function settlePosition() {
    position();
    const version = panelVersion;
    for (const delay of [120, 400]) {
      setTimeout(() => {
        if (version === panelVersion) position();
      }, delay);
    }
  }

  function queueReposition() {
    if (repositionQueued || (!currentField && !iconField)) {
      return;
    }
    repositionQueued = true;
    requestAnimationFrame(() => {
      repositionQueued = false;
      position();
      positionIcon();
    });
  }

  async function open(field) {
    creating = false;
    const version = ++panelVersion;
    removeIcon();
    currentField = field;
    // Never rewrite the page's own ARIA attributes: the panel describes
    // itself inside its shadow root instead.
    ensureHost(field);
    renderLoading();
    position();
    if (PANEL_TAKES_FOCUS) {
      moveFocus(panel);
    }

    const result = await sendMessage({ type: "tarnpost:lookup" });
    if (result.dead || version !== panelVersion || currentField !== field) {
      return;
    }
    if (result.ignored || field.value.trim()) {
      close();
      return;
    }
    if (!result.ok) {
      renderError(result);
    } else {
      renderResult(result);
    }
    settlePosition();
  }

  function close() {
    panelVersion += 1;
    creating = false;
    removeIcon();
    returnFocus();
    currentField = null;
    resetSelection();
    if (host) {
      host.remove();
    }
    host = null;
    shadow = null;
    panel = null;
  }

  function dismiss() {
    const field = currentField || iconField;
    if (field) {
      dismissedFields.add(field);
    }
    close();
  }

  /* ----------------------------------------------------------------- events */

  function fieldFromEvent(event) {
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    return path[0] || event.target;
  }

  function maybeOpen(event) {
    if (!alive || !event.isTrusted) {
      return;
    }
    const field = fieldFromEvent(event);
    if (event.type === "click") {
      dismissedFields.delete(field);
    }
    if (!isEmailField(field) || field.value.trim() || dismissedFields.has(field)) {
      return;
    }
    if ((currentField === field && host) || (iconField === field && iconHost)) {
      return;
    }
    void decide(field);
  }

  let decidingField = null;

  async function decide(field) {
    if (decidingField === field) {
      return;
    }
    decidingField = field;
    try {
      // The first answer also tells whether this page is one of the user's own
      // mail servers; then the script switches itself off for the page.
      const prefs = await sendMessage({ type: "tarnpost:prefs" });
      if (prefs.dead || !alive) {
        return;
      }
      if (prefs.ignored) {
        shutdown();
        return;
      }
      // The field may have lost focus or been filled while we waited.
      if (!field.matches(":focus") || field.value.trim() || currentField === field) {
        return;
      }
      // The panel never opens on its own: only the small icon appears.
      // Opening stays an explicit action (icon click or Alt+ArrowDown), so
      // automated form filling never meets a surprise overlay.
      if (currentField) {
        close();
      }
      showIcon(field);
      return;
    } finally {
      if (decidingField === field) {
        decidingField = null;
      }
    }
  }


  function onFocusOut(event) {
    const tracked = currentField || iconField;
    const source = fieldFromEvent(event);
    if (!tracked || (source !== tracked && source !== host)) {
      return;
    }
    setTimeout(() => {
      const field = currentField || iconField;
      if (field && field === tracked && !isInUse(field)) {
        close();
      }
    }, 150);
  }

  function onInput(event) {
    const field = currentField || iconField;
    if (field && fieldFromEvent(event) === field && field.value.trim()) {
      // Whoever is typing (person or automation) wants no suggestions:
      // retreat and stay away for the rest of this focus session.
      dismissedFields.add(field);
      close();
    }
  }

  /** Keeps a key for us, including its release: password managers react to keyup. */
  function consumeKey(event) {
    event.preventDefault();
    event.stopPropagation();
    consumedKeys.add(event.key);
  }

  function onKeyUp(event) {
    if (event.isTrusted && consumedKeys.delete(event.key)) {
      event.stopImmediatePropagation();
    }
  }

  /** Esc may have been meant for a password manager: the shortcut still works. */
  function canReopen(field) {
    return dismissedFields.has(field) && isEmailField(field) && !field.value.trim();
  }

  function onKeyDown(event) {
    if (!event.isTrusted) return;
    consumedKeys.delete(event.key);
    if (!host) {
      const field = iconField || fieldFromEvent(event);
      if (event.altKey && event.key === "ArrowDown" && (iconField || canReopen(field))) {
        consumeKey(event);
        dismissedFields.delete(field);
        void open(field);
      } else if (iconField && event.key === "Escape") {
        // Only our symbol is shown: hide it, but let the page handle Esc too.
        dismiss();
      }
      return;
    }
    if (!currentField) {
      return;
    }
    if (event.key === "Escape") {
      // Our panel is open: Esc belongs to it and must not also close the
      // page's own dialog (e.g. a login modal).
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      // Also while still loading: no other list may take the key.
      consumeKey(event);
      if (event.key === "ArrowDown") {
        applyHighlight(highlightedIndex + 1);
      } else {
        applyHighlight(highlightedIndex < 0 ? actionButtons.length - 1 : highlightedIndex - 1);
      }
    } else if (event.key === "Enter" && highlightedIndex >= 0) {
      consumeKey(event);
      actionButtons[highlightedIndex]?.run();
    } else if (!["Shift", "Control", "Alt", "Meta"].includes(event.key)) {
      // Typing, Tab and a plain Enter belong to the field.
      returnFocus();
    }
  }

  function onPointerDown(event) {
    if (!event.isTrusted) return;
    if ((!currentField || !host) && !iconHost) {
      return;
    }
    const path = typeof event.composedPath === "function" ? event.composedPath() : [];
    const keep = [host, iconHost, currentField, iconField].filter(Boolean);
    if (keep.some((node) => path.includes(node))) {
      return;
    }
    close();
  }

  const listeners = [
    ["focusin", maybeOpen],
    ["click", maybeOpen],
    ["focusout", onFocusOut],
    ["input", onInput],
    ["pointerdown", onPointerDown],
  ];

  for (const [type, handler] of listeners) {
    document.addEventListener(type, handler, true);
  }
  // Keys sit on window, ahead of every document listener: a password manager
  // that registered on document first must not see keys the panel consumed.
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keyup", onKeyUp, true);
  const focusEvents = PANEL_TAKES_FOCUS ? ["focus", "blur", "focusin", "focusout"] : [];
  for (const type of focusEvents) {
    window.addEventListener(type, onAnyFocusChange, true);
  }
  window.addEventListener("scroll", queueReposition, { capture: true, passive: true });
  window.addEventListener("resize", queueReposition, { passive: true });

  function shutdown() {
    alive = false;
    close();
    for (const [type, handler] of listeners) {
      document.removeEventListener(type, handler, true);
    }
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
    for (const type of focusEvents) {
      window.removeEventListener(type, onAnyFocusChange, true);
    }
    window.removeEventListener("scroll", queueReposition, { capture: true });
    window.removeEventListener("resize", queueReposition);
  }
})();
