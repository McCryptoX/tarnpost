// Serialized by scripting.executeScript only after a click in the popup.
// All helpers must stay inside the function. No listeners or DOM markers.
export function insertFromPopup(expectedOrigin, email) {
  const EMAIL_HINT = /e-?mail/i;
  // Exclusions apply to every input type, including type="email": recipient,
  // CC/BCC, invitation and search fields are excluded from popup insertion.
  const EXCLUDE_HINT =
    /\b(search|suche|suchfeld|filter|query|recipient|invite|einlad\w*|cc|bcc)\b|empf[aä]nger|mehrfach|multiple recipients|freund\w*|friend|bekannte\w*|kolleg\w*/i;
  // Very short field labels that mean "recipient" in German and English.
  // Only exact short values match, so sentences like "Sign up to our
  // newsletter" or "Anmeldung" never trigger this exclusion.
  const SHORT_RECIPIENT_LABEL = /^(an|to|cc|bcc|empfänger|empfaenger|recipient|recipients)[:.]?$/i;
  const TEXT_TYPES = new Set(["", "text"]);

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

  if (location.origin !== expectedOrigin || !email) return false;
  let field = document.activeElement;
  while (field?.shadowRoot?.activeElement) field = field.shadowRoot.activeElement;
  if (!isEmailField(field) || !isVisible(field) || field.value) return false;

  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  setter.call(field, email);
  field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  field.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  return true;
}
