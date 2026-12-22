// No server is built in: every user enters their own Stalwart server, and
// Chrome asks once for access to exactly that host (optional host permission).
export const DEFAULT_BASE_URL = "";
export const EXAMPLE_BASE_URL = "https://mail.example.com";

export const JMAP_CORE_CAPABILITY = "urn:ietf:params:jmap:core";
export const STALWART_JMAP_CAPABILITY = "urn:stalwart:jmap";
export const JMAP_MAIL_CAPABILITY = "urn:ietf:params:jmap:mail";

export const STORAGE_KEY = "stalwartMaskedEmailConfig";
export const CONTEXT_MENU_ID = "stalwart-insert-masked-email";

// Optional feature: suggestions in empty e-mail fields (off by default).
export const SETTINGS_KEY = "tarnpostSettings";
// Short-lived OAuth access tokens per profile, in chrome.storage.session only.
export const OAUTH_ACCESS_KEY = "tarnpostOAuthAccess";
export const FIELD_SUGGEST_ORIGINS = ["https://*/*"];
export const FIELD_SUGGEST_SCRIPT_ID = "tarnpost-field-suggest";
// Last registration error of the field-suggest script ("" when fine), shown on the options page.
export const FIELD_SUGGEST_ERROR_KEY = "tarnpostFieldSuggestError";

// Firefox's browser namespace is promise-based even on older ESR releases.
export function extensionApi() {
  return globalThis.browser?.runtime?.id ? globalThis.browser : globalThis.chrome;
}
