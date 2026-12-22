import { extensionApi } from "./constants.js";
import { exclusive, loadConfig, sameCredentials } from "./storage.js";

/*
 * Shared cache of the JMAP session metadata and the address list per account.
 *
 * Popup, background worker, settings and leak check all use the same copy in
 * chrome.storage.session: memory only, gone when the browser closes, and not
 * readable by content scripts. It survives the short life of the worker, so
 * waking up costs no request. It never contains passwords or tokens.
 *
 * Every entry is bound to one login. Entries of another login are ignored on
 * reading, and nothing is stored for an account that was changed or removed.
 * All failures are harmless: without a cache Tarnpost simply asks the server.
 */

const SESSION_PREFIX = "tarnpostSession:";
const LIST_PREFIX = "tarnpostList:";
const SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000;
// Counter and suggestions may use a list this old. The popup always asks live.
export const LIST_MAX_AGE_MS = 10 * 60 * 1000;
// Longer than any write may take, including a login renewal (4 requests of
// 15 seconds at most): a write announced earlier than this has ended.
const WRITE_WINDOW_MS = 60 * 1000;
// storage.session holds 10 MB and also the OAuth access tokens. Huge lists
// must never take the space those need.
const MAX_ENTRY_CHARS = 5 * 1000 * 1000;
const MAX_TOTAL_BYTES = 8 * 1000 * 1000;

function ownerOf(profile) {
  return JSON.stringify([
    profile.baseUrl,
    profile.username,
    profile.authType,
    Boolean(profile.authType === "oauth" ? profile.oauth?.signedIn : profile.password),
    profile.oauth?.loginId || "",
    profile.oauth?.scopeLevel || "",
  ]);
}

async function readEntry(prefix, profile) {
  try {
    const key = prefix + profile.id;
    const entry = (await extensionApi().storage.session.get(key))?.[key];
    return entry?.owner === ownerOf(profile) ? entry : null;
  } catch {
    return null;
  }
}

/**
 * Read-modify-write under a lock shared by all contexts. `change` gets the
 * current entry (or null) and returns the next one, or null to leave it alone.
 * Returns "stored", "outdated" (left alone), "changed" (other login) or "failed".
 */
async function updateEntry(prefix, profile, change) {
  const key = prefix + profile.id;
  try {
    return await exclusive(`tarnpost-cache-${key}`, async () => {
      if (!sameCredentials((await loadConfig()).profiles[profile.id], profile)) {
        return "changed";
      }
      const next = change(await readEntry(prefix, profile));
      if (!next) {
        return "outdated";
      }
      const area = extensionApi().storage.session;
      try {
        const size = JSON.stringify(next).length;
        const used = (await area.getBytesInUse?.()) || 0;
        if (size > MAX_ENTRY_CHARS || used + size > MAX_TOTAL_BYTES) {
          throw new Error("cache full");
        }
        await area.set({ [key]: { ...next, owner: ownerOf(profile) } });
      } catch (err) {
        // No space: an old copy that misses this change must not survive.
        await area.remove(key);
        throw err;
      }
      return "stored";
    });
  } catch {
    return "failed";
  }
}

// Under the same lock, so a write that is just ending cannot bring it back.
async function dropEntry(prefix, profileId) {
  const key = prefix + profileId;
  try {
    await exclusive(`tarnpost-cache-${key}`, () => extensionApi().storage.session.remove(key));
  } catch {
    // Nothing cached.
  }
}

/* ---------------------------- JMAP session ----------------------------- */

export async function readSession(profile) {
  const entry = await readEntry(SESSION_PREFIX, profile);
  const age = Date.now() - entry?.at;
  return age >= 0 && age < SESSION_MAX_AGE_MS ? entry.session : null;
}

export function storeSession(profile, session) {
  return updateEntry(SESSION_PREFIX, profile, () => ({ at: Date.now(), session }));
}

export function dropSession(profile) {
  return dropEntry(SESSION_PREFIX, profile.id);
}

/* ---------------------------- Address list ----------------------------- */

/**
 * Last known complete list, whatever its age, or null. `fresh` tells whether
 * it may be used without asking the server.
 */
export async function readList(profile) {
  const entry = await readEntry(LIST_PREFIX, profile);
  if (!entry?.items) {
    return null;
  }
  const age = Date.now() - entry.at;
  return {
    items: entry.items,
    fresh: age >= 0 && age < LIST_MAX_AGE_MS && entry.writes.length === 0,
  };
}

/** Call before reading the list from the server; pass the result to storeList. */
export async function startListRead(profile) {
  const at = Date.now();
  return { at, revision: (await readEntry(LIST_PREFIX, profile))?.revision || "" };
}

/**
 * Stores a complete list. An answer that was requested before a write finished
 * may miss that write and is refused ("outdated").
 */
export function storeList(profile, items, { at, revision }) {
  return updateEntry(LIST_PREFIX, profile, (entry) => {
    if ((entry?.revision || "") !== revision) {
      return null;
    }
    if (entry?.items && entry.at > at) {
      return entry;
    }
    const writes = (entry?.writes || []).filter((write) => write.at > at - WRITE_WINDOW_MS);
    return { items, at, revision, writes };
  });
}

/**
 * Announces a write before it is sent. Until endWrite the list is not fresh:
 * if the popup closes or the answer gets lost, nobody trusts the old list.
 */
export async function beginWrite(profile) {
  const write = { id: `${Date.now()}-${Math.random()}`, at: Date.now() };
  await updateEntry(LIST_PREFIX, profile, (entry) => ({
    items: entry?.items || null,
    at: entry?.at || 0,
    revision: entry?.revision || "",
    writes: [...(entry?.writes || []), write],
  }));
  return write.id;
}

/** Ends a write whose outcome is known and applies it to the cached list. */
export function endWrite(profile, id, apply = null) {
  return updateEntry(LIST_PREFIX, profile, (entry) => ({
    items: entry?.items && apply ? apply(entry.items) : entry?.items || null,
    at: entry?.at || 0,
    revision: apply ? id : entry?.revision || "",
    writes: (entry?.writes || []).filter((write) => write.id !== id),
  }));
}

/* ------------------------------ Cleanup -------------------------------- */

/** Forgets everything about an account, e.g. after the server refused its login. */
export async function dropAccount(profileId) {
  await dropEntry(SESSION_PREFIX, profileId);
  await dropEntry(LIST_PREFIX, profileId);
}

/** Forgets removed accounts and changed logins; takes a storage.onChanged entry. */
export async function dropChangedAccounts({ oldValue, newValue }) {
  for (const [id, before] of Object.entries(oldValue?.profiles || {})) {
    if (!sameCredentials(newValue?.profiles?.[id], before)) {
      await dropAccount(id);
    }
  }
}
