import { t } from "./i18n.js";
import { sanitizePrefix } from "./url-utils.js";

const FORMULA_PREFIX = /^[\s\u0000-\u001f]*[=+\-@%|\t\r\n]/;

/**
 * Escapes a single CSV cell per RFC 4180 and neutralizes spreadsheet formula
 * injection by prefixing values starting with =, +, -, @, tab, or CR with `'`.
 */
export function escapeCsvCell(value) {
  let str = String(value ?? "");
  // Spreadsheet importers may interpret another separator or a line break.
  str = str.replace(/([;\t\r\n])(?=[^\S\r\n\t]*[=+\-@%|])/g, "$1'");
  if (FORMULA_PREFIX.test(str)) {
    str = `'${str}`;
  }
  if (/[",;\n\r]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

function getItemStatusLabel(item, nowMs) {
  if (!item?.enable) {
    return t("popupBadgeDisabled", [], "Deaktiviert");
  }
  if (item.expiresAt) {
    const expiresMs = Date.parse(item.expiresAt);
    if (!Number.isNaN(expiresMs) && expiresMs <= nowMs) {
      return t("popupBadgeExpired", [], "Abgelaufen");
    }
  }
  return t("popupBadgeActive", [], "Aktiv");
}

/**
 * Builds a UTF-8 CSV backup (with BOM for Excel) of masked email addresses.
 * Timestamps remain unmodified ISO 8601 strings for lossless portability.
 */
export function buildMaskedEmailsCsv(items, { nowMs = Date.now() } = {}) {
  const header = [
    t("csvColEmail", [], "E-Mail"),
    t("csvColStatus", [], "Status"),
    t("csvColWebsite", [], "Website"),
    t("csvColUrl", [], "URL"),
    t("csvColDescription", [], "Beschreibung"),
    t("csvColCreatedAt", [], "Erstellt am"),
    t("csvColExpiresAt", [], "Läuft ab am"),
    t("csvColCreatedBy", [], "Erstellt von"),
  ];

  const rows = [header.map(escapeCsvCell).join(",")];
  for (const item of Array.isArray(items) ? items : []) {
    rows.push(
      [
        item?.email || "",
        getItemStatusLabel(item, nowMs),
        item?.forDomain || "",
        item?.url || "",
        item?.description || "",
        item?.createdAt || "",
        item?.expiresAt || "",
        item?.createdBy || "",
      ]
        .map(escapeCsvCell)
        .join(",")
    );
  }
  return `\uFEFF${rows.join("\r\n")}\r\n`;
}

/**
 * Generates a clean ASCII backup filename for the given profile and date.
 */
export function makeExportFilename(profile, date = new Date()) {
  const rawLabel = profile?.label || profile?.username || t("commonAccount", [], "Konto").toLowerCase();
  const slug = sanitizePrefix(rawLabel, 32).replace(/_/g, "-") || t("commonAccount", [], "Konto").toLowerCase();
  const isoDate = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
  return `tarnpost-export-${slug}-${isoDate}.csv`;
}

/**
 * Triggers a strictly local browser download for the generated CSV text.
 */
export function triggerCsvDownload(csvText, filename) {
  const blob = new Blob([csvText], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    // Closing the popup also releases its document-owned blob URLs.
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}
