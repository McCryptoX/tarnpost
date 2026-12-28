/**
 * Fake Chrome APIs, async navigator.locks queue, and configurable mock Stalwart
 * server for automated tests (works in both browsers and standalone jsc).
 */

function makeMemoryStorage(notify) {
  const data = new Map();
  return {
    data,
    async get(key) {
      if (key === null || key === undefined) {
        const out = {};
        for (const [k, v] of data.entries()) {
          out[k] = structuredCloneSafe(v);
        }
        return out;
      }
      if (typeof key === "string") {
        if (!data.has(key)) {
          return {};
        }
        return { [key]: structuredCloneSafe(data.get(key)) };
      }
      if (Array.isArray(key)) {
        const out = {};
        for (const k of key) {
          if (data.has(k)) {
            out[k] = structuredCloneSafe(data.get(k));
          }
        }
        return out;
      }
      return {};
    },
    async set(items) {
      const changes = {};
      for (const [k, v] of Object.entries(items || {})) {
        const oldValue = data.get(k);
        data.set(k, structuredCloneSafe(v));
        if (JSON.stringify(oldValue) !== JSON.stringify(v)) changes[k] = { oldValue, newValue: v };
      }
      if (Object.keys(changes).length) notify(structuredCloneSafe(changes));
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        data.delete(k);
      }
    },
    async clear() {
      data.clear();
    },
  };
}

function structuredCloneSafe(value) {
  if (value === undefined) {
    return undefined;
  }
  return JSON.parse(JSON.stringify(value));
}

function makeResponse(status, body, headers = {}) {
  const raw =
    typeof body === "string" ? body : JSON.stringify(body ?? {});
  const lowerHeaders = {};
  for (const [k, v] of Object.entries({
    "content-type": "application/json",
    ...headers,
  })) {
    lowerHeaders[k.toLowerCase()] = v;
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    type: "basic",
    clone() {
      return makeResponse(status, body, headers);
    },
    headers: {
      get(name) {
        return lowerHeaders[String(name).toLowerCase()] ?? null;
      },
    },
    async json() {
      return JSON.parse(raw);
    },
    async text() {
      return raw;
    },
  };
}

function parseFormBody(body) {
  const params = new URLSearchParams(String(body || ""));
  const out = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

export function createTestEnv(initialOptions = {}) {
  const storageListeners = new Set();
  const notify = (area) => (changes) => {
    for (const listener of storageListeners) listener(changes, area);
  };
  const local = makeMemoryStorage(notify("local"));
  const session = makeMemoryStorage(notify("session"));
  const grantedOrigins = new Set((initialOptions.grantedOrigins || []).map(patternToOrigin));
  const listeners = { removed: [], added: [] };
  const requests = [];
  const counters = {
    register: 0,
    device: 0,
    tokenRefresh: 0,
    tokenDevice: 0,
    revoke: 0,
    jmapSession: 0,
    jmapApi: 0,
  };

  let dynamicClientSeq = 0;
  let tokenSeq = 0;
  let deviceSeq = 0;
  const activeDevicePolls = new Map();

  const server = {
    primaryOrigin: "https://mail.example.com",
    authOrigin: "https://mail.example.com",
    apiOrigin: "https://mail.example.com",
    allowPreregistered: true,
    preregisteredDeviceError: null,
    // Scopes the client "tarnpost" may request; null allows all.
    preregisteredScopes: null,
    scopesSupported: [
      "offline_access",
      "urn:stalwart:oauth:scope:settings",
      "urn:ietf:params:oauth:scope:mail",
      "urn:stalwart:oauth:scope:security",
      "urn:stalwart:oauth:scope:full",
    ],
    registeredClients: new Map(),
    validAccessTokens: new Set(),
    validRefreshTokens: new Map(),
    deviceResponses: [],
    rotateRefreshTokens: true,
    refreshDelayMs: 0,
    nextRefreshError: null,
    rejectAccessTokenOnce: null,
    revokedTokens: [],
    maskedEmails: [
      {
        id: "me1",
        email: "shop.abc@beispiel.de",
        enable: true,
        forDomain: "https://shop.example.org",
        url: "https://shop.example.org",
        description: "Shop",
        createdAt: "2026-12-01T10:00:00Z",
        createdBy: "Tarnpost",
        expiresAt: "",
      },
    ],
    username: "alice@beispiel.de",
    accountId: "1",
    hasMailCap: true,
    sessionState: "s1",
  };

  Object.assign(server, initialOptions.server || {});

  function patternToOrigin(pattern) {
    return String(pattern).replace(/\/\*$/, "");
  }

  const fakeChrome = {
    runtime: {
      id: "test-extension-id",
      lastError: null,
      getURL: (path) => `chrome-extension://test-extension-id/${path}`,
      openOptionsPage: () => {},
      sendMessage: async () => ({ ok: true }),
    },
    storage: {
      local,
      session,
      onChanged: { addListener: (fn) => storageListeners.add(fn), removeListener: (fn) => storageListeners.delete(fn) },
    },
    permissions: {
      async contains({ origins = [] } = {}) {
        return origins.every((p) => grantedOrigins.has(patternToOrigin(p)) ||
          (p.startsWith("https://") && grantedOrigins.has("https://*")));
      },
      async request({ origins = [] } = {}) {
        if (initialOptions.denyPermissions) return false;
        for (const p of origins) {
          const origin = patternToOrigin(p);
          if (!grantedOrigins.has(origin)) {
            grantedOrigins.add(origin);
            for (const listener of listeners.added) listener({ origins: [p] });
          }
        }
        return true;
      },
      async remove({ origins = [] } = {}) {
        for (const p of origins) {
          if (grantedOrigins.delete(patternToOrigin(p))) {
            for (const listener of listeners.removed) listener({ origins: [p] });
          }
        }
        return true;
      },
      onRemoved: {
        addListener: (fn) => listeners.removed.push(fn),
        removeListener: () => {},
      },
      onAdded: {
        addListener: (fn) => listeners.added.push(fn),
        removeListener: () => {},
      },
    },
  };

  // True async FIFO mutex per lock name so concurrent getAccessToken calls serialize.
  const lockQueues = new Map();
  const fakeLocks = {
    async query() {
      return { held: [...lockQueues.keys()].map((name) => ({ name })), pending: [] };
    },
    async request(name, callback) {
      const prev = lockQueues.get(name) || Promise.resolve();
      let release;
      const current = new Promise((resolve) => {
        release = resolve;
      });
      const queued = prev.then(() => current);
      lockQueues.set(name, queued);
      await prev;
      try {
        return await callback();
      } finally {
        release();
        if (lockQueues.get(name) === queued) {
          lockQueues.delete(name);
        }
      }
    },
  };

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function fakeFetch(url, init = {}) {
    const parsed = new URL(url);
    const method = (init.method || "GET").toUpperCase();
    requests.push({
      url: String(url),
      method,
      headers: { ...(init.headers || {}) },
      body: init.body || "",
    });

    // OAuth discovery
    if (method === "GET" && parsed.pathname === "/.well-known/oauth-authorization-server") {
      return makeResponse(200, {
        issuer: server.authOrigin,
        device_authorization_endpoint: `${server.authOrigin}/auth/device`,
        token_endpoint: `${server.authOrigin}/auth/token`,
        registration_endpoint: `${server.authOrigin}/auth/register`,
        revocation_endpoint: `${server.authOrigin}/auth/revoke`,
        scopes_supported: server.scopesSupported,
      });
    }

    // RFC 7591 dynamic client registration
    if (method === "POST" && parsed.pathname === "/auth/register") {
      counters.register += 1;
      const body = JSON.parse(init.body || "{}");
      const grants = Array.isArray(body.grant_types) ? body.grant_types : [];
      if (!grants.includes("authorization_code")) {
        return makeResponse(400, {
          error: "invalid_client_metadata",
          error_description: "authorization_code required",
        });
      }
      if (String(body.scope || "").includes("urn:stalwart:oauth:scope:full")) {
        return makeResponse(400, { error: "invalid_scope" });
      }
      dynamicClientSeq += 1;
      const clientId = `swc1.mock_${dynamicClientSeq}`;
      server.registeredClients.set(clientId, body);
      return makeResponse(201, {
        client_id: clientId,
        client_name: body.client_name,
        scope: body.scope || "",
      });
    }

    // Device authorization endpoint
    if (method === "POST" && parsed.pathname === "/auth/device") {
      counters.device += 1;
      const form = parseFormBody(init.body);
      const clientId = form.client_id || "";
      if (clientId === "tarnpost") {
        if (server.preregisteredDeviceError) {
          return makeResponse(400, { error: server.preregisteredDeviceError });
        }
        if (!server.allowPreregistered) {
          return makeResponse(401, { error: "invalid_client" });
        }
        const allowed = server.preregisteredScopes;
        if (allowed && String(form.scope || "").split(" ").some((s) => s !== "offline_access" && !allowed.includes(s))) {
          return makeResponse(400, { error: "invalid_scope" });
        }
      } else if (!server.registeredClients.has(clientId)) {
        return makeResponse(401, { error: "invalid_client" });
      }
      deviceSeq += 1;
      const deviceCode = `dev_${deviceSeq}`;
      activeDevicePolls.set(deviceCode, {
        clientId,
        scope: form.scope || "",
        queue: [...server.deviceResponses],
      });
      return makeResponse(200, {
        device_code: deviceCode,
        user_code: `TEST-${String(deviceSeq).padStart(4, "0")}`,
        verification_uri: `${server.authOrigin}/device/`,
        verification_uri_complete: `${server.authOrigin}/device/?code=TEST-${String(deviceSeq).padStart(4, "0")}`,
        expires_in: 600,
        interval: 1,
      });
    }

    // Token endpoint
    if (method === "POST" && parsed.pathname === "/auth/token") {
      const form = parseFormBody(init.body);
      if (form.grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
        counters.tokenDevice += 1;
        const entry = activeDevicePolls.get(form.device_code);
        if (!entry) {
          return makeResponse(400, { error: "expired_token" });
        }
        if (entry.queue.length > 0) {
          const nextErr = entry.queue.shift();
          return makeResponse(400, { error: nextErr });
        }
        tokenSeq += 1;
        const accessToken = `at_${tokenSeq}`;
        const refreshToken = `rt_${tokenSeq}`;
        server.validAccessTokens.add(accessToken);
        server.validRefreshTokens.set(refreshToken, {
          clientId: entry.clientId,
          scope: server.grantedScope ?? entry.scope,
        });
        activeDevicePolls.delete(form.device_code);
        return makeResponse(200, {
          access_token: accessToken,
          refresh_token: refreshToken,
          token_type: "Bearer",
          expires_in: 3600,
          scope: server.grantedScope ?? entry.scope,
        });
      }

      if (form.grant_type === "refresh_token") {
        counters.tokenRefresh += 1;
        if (server.refreshDelayMs > 0) {
          await delay(server.refreshDelayMs);
        }
        if (server.nextRefreshError) {
          const err = server.nextRefreshError;
          server.nextRefreshError = null;
          return makeResponse(400, { error: err });
        }
        const meta = server.validRefreshTokens.get(form.refresh_token);
        if (!meta || meta.clientId !== form.client_id) {
          return makeResponse(400, { error: "invalid_grant" });
        }
        tokenSeq += 1;
        const accessToken = `at_${tokenSeq}`;
        server.validAccessTokens.add(accessToken);
        let nextRefreshToken = form.refresh_token;
        if (server.rotateRefreshTokens) {
          server.validRefreshTokens.delete(form.refresh_token);
          nextRefreshToken = `rt_${tokenSeq}`;
          server.validRefreshTokens.set(nextRefreshToken, meta);
        }
        return makeResponse(200, {
          access_token: accessToken,
          refresh_token: nextRefreshToken,
          token_type: "Bearer",
          expires_in: 3600,
          scope: meta.scope,
        });
      }
      return makeResponse(400, { error: "unsupported_grant_type" });
    }

    // Revocation endpoint
    if (method === "POST" && parsed.pathname === "/auth/revoke") {
      counters.revoke += 1;
      const form = parseFormBody(init.body);
      server.revokedTokens.push(form.token || "");
      server.validRefreshTokens.delete(form.token || "");
      return makeResponse(200, {});
    }

    // JMAP session discovery: mirror Stalwart's 307 redirect to /jmap/session
    if (method === "GET" && parsed.pathname === "/.well-known/jmap") {
      counters.jmapSession += 1;
      return makeResponse(307, {}, { location: `${server.primaryOrigin}/jmap/session` });
    }

    if (method === "GET" && parsed.pathname === "/jmap/session") {
      counters.jmapSession += 1;
      const authHeader = init.headers?.Authorization || init.headers?.authorization || "";
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
      if (bearer && server.rejectAccessTokenOnce === bearer) {
        server.rejectAccessTokenOnce = null;
        return makeResponse(401, { title: "Unauthorized" });
      }
      if (!server.validAccessTokens.has(bearer) && !(server.basic && authHeader === server.basic)) {
        // Mirror Stalwart v1.0.0 unauthenticated 200 OK empty session
        return makeResponse(200, {
          capabilities: { "urn:ietf:params:jmap:core": {} },
          accounts: {},
          primaryAccounts: {},
          username: "",
          apiUrl: `${server.apiOrigin}/jmap/api`,
        });
      }
      const accountCapabilities = {
        "urn:stalwart:jmap": {},
      };
      const primaryAccounts = {
        "urn:stalwart:jmap": server.accountId,
      };
      if (server.hasMailCap) {
        accountCapabilities["urn:ietf:params:jmap:mail"] = {};
        primaryAccounts["urn:ietf:params:jmap:mail"] = server.accountId;
      }
      return makeResponse(200, {
        capabilities: {
          "urn:ietf:params:jmap:core": { maxObjectsInGet: server.pageSize || 500, maxCallsInRequest: 16 },
        },
        accounts: server.accounts || {
          [server.accountId]: {
            name: server.username,
            isPersonal: true,
            accountCapabilities,
          },
        },
        primaryAccounts: server.primaryAccounts || primaryAccounts,
        username: server.username,
        apiUrl: `${server.apiOrigin}/jmap/api`,
        state: server.sessionState,
      });
    }

    // JMAP API endpoint
    if (method === "POST" && parsed.pathname === "/jmap/api") {
      counters.jmapApi += 1;
      const authHeader = init.headers?.Authorization || init.headers?.authorization || "";
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
      if (bearer && server.rejectAccessTokenOnce === bearer) {
        server.rejectAccessTokenOnce = null;
        return makeResponse(401, { title: "Unauthorized" });
      }
      if (!server.validAccessTokens.has(bearer) && !(server.basic && authHeader === server.basic)) {
        return makeResponse(401, { title: "Unauthorized" });
      }
      const body = JSON.parse(init.body || "{}");
      const methodResponses = [];
      let page = [];
      for (const [name, args, callId] of body.methodCalls || []) {
        if (name === "x:MaskedEmail/query") {
          page = server.maskedEmails.slice(args.position, args.position + args.limit);
          methodResponses.push([
            "x:MaskedEmail/query",
            {
              accountId: args.accountId,
              ids: page.map((m) => m.id),
              total: server.maskedEmails.length,
              position: args.position,
            },
            callId,
          ]);
        } else if (name === "x:MaskedEmail/get") {
          methodResponses.push([
            "x:MaskedEmail/get",
            {
              accountId: args.accountId,
              list: page,
              notFound: [],
            },
            callId,
          ]);
        } else if (name === "x:MaskedEmail/set") {
          const result = { accountId: args.accountId };
          for (const [key, fields] of Object.entries(args.create || {})) {
            const id = `new${counters.jmapApi}`;
            const email = `${fields.emailPrefix || "x"}.${id}@beispiel.de`;
            server.maskedEmails.unshift({ ...fields, id, email });
            result.created = { [key]: { id, email } };
          }
          for (const [id, patch] of Object.entries(args.update || {})) {
            Object.assign(server.maskedEmails.find((m) => m.id === id), patch);
            result.updated = { [id]: null };
          }
          if (args.destroy) {
            server.maskedEmails = server.maskedEmails.filter((m) => !args.destroy.includes(m.id));
            result.destroyed = args.destroy;
          }
          methodResponses.push(["x:MaskedEmail/set", result, callId]);
        }
      }
      return makeResponse(200, { methodResponses, sessionState: server.sessionState });
    }

    return makeResponse(404, { error: "not_found", path: parsed.pathname });
  }

  function install() {
    globalThis.chrome = fakeChrome;
    globalThis.fetch = fakeFetch;
    if (globalThis.navigator && typeof globalThis.navigator === "object") {
      try {
        Object.defineProperty(globalThis.navigator, "locks", {
          configurable: true,
          value: fakeLocks,
        });
      } catch {
        // Fallback when navigator is frozen
      }
    } else {
      globalThis.navigator = { locks: fakeLocks };
    }
  }

  function grantOrigin(origin) {
    grantedOrigins.add(patternToOrigin(origin));
  }

  function getGrantedOrigins() {
    return [...grantedOrigins];
  }

  return {
    chrome: fakeChrome,
    server,
    requests,
    counters,
    install,
    grantOrigin,
    getGrantedOrigins,
  };
}
