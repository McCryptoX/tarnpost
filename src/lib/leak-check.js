import { getItemHostname, getSiteKey } from "./url-utils.js";

/*
 * Leak check: finds masked addresses that receive mail from senders that do
 * not belong to the website the address was created for.
 * Pure functions only – no network, no storage – so they are easy to test.
 */

// Per-profile sender approvals in chrome.storage.local.
export const LEAK_ALLOW_KEY = "tarnpostLeakAllow";

export function getDomainOfAddress(email) {
  const text = String(email || "").toLowerCase();
  const at = text.lastIndexOf("@");
  return at >= 0 ? text.slice(at + 1) : "";
}

// Similar spelling alone does not establish common ownership.
export function isExpectedSender(senderSite, itemSite, allowedSites = []) {
  return Boolean(senderSite && (senderSite === itemSite || allowedSites.includes(senderSite)));
}

function laterOf(a, b) {
  if (!a) {
    return b;
  }
  if (!b) {
    return a;
  }
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/**
 * @param items   masked addresses (from listMaskedEmails)
 * @param emails  mail metadata (from listRecentMailMetadata)
 * @param options allow: approvals per address, ownSites: the user's own domains
 */
/**
 * What the check may claim without suspicious senders: "unknown" if no mail
 * could be judged at all, "partial" if older mail was left out, else "clear".
 */
export function leakVerdict(analysis, truncated) {
  if (analysis.suspicious.length > 0) return "suspicious";
  if (analysis.clean.length === 0) return "unknown";
  return truncated ? "partial" : "clear";
}

export function analyzeLeaks(items, emails, { allow = {}, ownSites = [] } = {}) {
  const byAddress = new Map();
  for (const item of items) {
    const address = String(item.email || "").toLowerCase();
    if (address) {
      byAddress.set(address, {
        item,
        site: getSiteKey(getItemHostname(item)),
        mailCount: 0,
        lastAt: "",
        senders: new Map(),
      });
    }
  }

  let matchedEmails = 0;
  for (const mail of emails) {
    const targets = new Set();
    for (const recipient of mail.recipients || []) {
      const entry = byAddress.get(recipient.email);
      if (entry) {
        targets.add(entry);
      }
    }
    if (targets.size === 0) {
      continue;
    }
    matchedEmails += 1;

    const authors = new Map();
    for (const from of mail.from?.length ? mail.from : [{ name: "", email: "" }]) {
      authors.set(getSiteKey(getDomainOfAddress(from.email)), from);
    }
    for (const entry of targets) {
      entry.mailCount += 1;
      entry.lastAt = laterOf(entry.lastAt, mail.receivedAt);
      for (const [senderSite, from] of authors) {
        let sender = entry.senders.get(senderSite);
        if (!sender) {
          sender = { site: senderSite, count: 0, lastAt: "", examples: [] };
          entry.senders.set(senderSite, sender);
        }
        sender.count += 1;
        sender.lastAt = laterOf(sender.lastAt, mail.receivedAt);
        const label = from.name ? `${from.name} <${from.email}>` : from.email;
        if (label && sender.examples.length < 2 && !sender.examples.includes(label)) {
          sender.examples.push(label);
        }
      }
    }
  }

  const suspicious = [];
  const clean = [];
  const unassigned = [];
  const silent = [];

  for (const entry of byAddress.values()) {
    if (entry.mailCount === 0) {
      silent.push(entry);
      continue;
    }
    const allowedSites = allow[String(entry.item.email).toLowerCase()] || [];
    const senders = [...entry.senders.values()].map((sender) => ({
      ...sender,
      approved: Boolean(sender.site) && allowedSites.includes(sender.site),
      expected:
        (Boolean(sender.site) && ownSites.includes(sender.site)) ||
        isExpectedSender(sender.site, entry.site, allowedSites),
    }));
    senders.sort((x, y) => Number(x.expected) - Number(y.expected) || y.count - x.count);
    const result = {
      item: entry.item,
      site: entry.site,
      mailCount: entry.mailCount,
      lastAt: entry.lastAt,
      senders,
      suspiciousCount: senders
        .filter((s) => !s.expected)
        .reduce((sum, s) => sum + s.count, 0),
    };
    if (!entry.site) {
      unassigned.push(result);
    } else if (result.suspiciousCount > 0) {
      suspicious.push(result);
    } else {
      clean.push(result);
    }
  }

  suspicious.sort(
    (a, b) =>
      b.suspiciousCount - a.suspiciousCount ||
      (Date.parse(b.lastAt) || 0) - (Date.parse(a.lastAt) || 0)
  );
  clean.sort((a, b) => b.mailCount - a.mailCount);
  unassigned.sort((a, b) => b.mailCount - a.mailCount);

  return {
    suspicious,
    clean,
    unassigned,
    silent: silent.map((entry) => entry.item),
    matchedEmails,
    scannedEmails: emails.length,
  };
}
