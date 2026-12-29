import { formatPaymentHeader, parsePayHeader } from "./rwp-pay.mjs";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_ICON_BYTES = 64 * 1024;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export const RWP_ERROR_CODES = Object.freeze({
  USER_REJECTED: 4001,
  UNAUTHORIZED: 4100,
  UNSUPPORTED: 4200,
  PAYMENT_REFUSED: 4300,
  DISCONNECTED: 4900,
  WRONG_NETWORK: 4901,
  INVALID_PARAMS: -32602,
  WALLET_BUSY: -32002,
  NOT_FOUND: -32004,
  RATE_LIMITED: -32005,
  WALLET_ERROR: -32000,
});

export function isRwpError(error) {
  return error !== null && typeof error === "object" && Number.isInteger(error.code) && typeof error.message === "string";
}

export function isOutcomeUnknown(error) {
  if (!isRwpError(error)) return false;
  if (error.data && typeof error.data === "object" && error.data.outcome === "unknown") return true;
  if (error.data && typeof error.data === "object" && error.data.outcome === "not_submitted") return false;
  return error.code === RWP_ERROR_CODES.DISCONNECTED || error.code === RWP_ERROR_CODES.WALLET_ERROR;
}

export function createClientRequestId(prefix = "rwp") {
  const safePrefix = String(prefix).replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 24) || "rwp";
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return `${safePrefix}:${globalThis.crypto.randomUUID()}`;
  }
  const bytes = new Uint8Array(16);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    throw new Error("crypto.getRandomValues is required to generate clientRequestId");
  }
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${safePrefix}:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function validProviderDetail(detail) {
  if (!detail || typeof detail !== "object") return false;
  const { info, provider } = detail;
  if (!info || typeof info !== "object" || !provider || typeof provider !== "object") return false;
  if (typeof provider.request !== "function" || typeof provider.on !== "function" || typeof provider.removeListener !== "function") return false;
  if (typeof info.uuid !== "string" || !UUID_V4.test(info.uuid)) return false;
  if (typeof info.name !== "string" || info.name.length < 1 || info.name.length > 64) return false;
  if (typeof info.rdns !== "string" || info.rdns.length < 1 || info.rdns.length > 128) return false;
  if (typeof info.icon !== "string" || !info.icon.startsWith("data:") || new TextEncoder().encode(info.icon).length > MAX_ICON_BYTES) return false;
  return true;
}

/**
 * Subscribe to RWP provider announcements (`rgbwallet:announceProvider`), validate every announcement
 * against spec bounds, deduplicate by UUID, and emit `rgbwallet:requestProvider` once.
 */
export function discoverProviders(options = {}) {
  const target = options.target ?? (typeof window !== "undefined" ? window : null);
  const byUuid = new Map();
  const subscribers = new Set();
  if (typeof options.onProvider === "function") subscribers.add(options.onProvider);

  const handle = (event) => {
    const detail = event && event.detail;
    if (!validProviderDetail(detail)) return;
    if (byUuid.has(detail.info.uuid)) return;
    const entry = Object.freeze({ info: Object.freeze({ ...detail.info }), provider: detail.provider });
    byUuid.set(entry.info.uuid, entry);
    for (const listener of [...subscribers]) {
      try { listener(entry, [...byUuid.values()]); } catch { /* Isolate caller listener errors. */ }
    }
  };

  if (target && typeof target.addEventListener === "function") {
    target.addEventListener("rgbwallet:announceProvider", handle);
    if (typeof Event === "function" && typeof target.dispatchEvent === "function") {
      target.dispatchEvent(new Event("rgbwallet:requestProvider"));
    }
  }

  return {
    list() { return [...byUuid.values()]; },
    subscribe(listener) {
      subscribers.add(listener);
      for (const entry of byUuid.values()) listener(entry, [...byUuid.values()]);
      return () => { subscribers.delete(listener); };
    },
    request() {
      if (target && typeof Event === "function" && typeof target.dispatchEvent === "function") {
        target.dispatchEvent(new Event("rgbwallet:requestProvider"));
      }
    },
    destroy() {
      subscribers.clear();
      if (target && typeof target.removeEventListener === "function") {
        target.removeEventListener("rgbwallet:announceProvider", handle);
      }
    },
  };
}

function assertRequestKey(key) {
  if (typeof key !== "string" || !REQUEST_ID_RE.test(key)) {
    throw new TypeError("clientRequestId must match [A-Za-z0-9._:-]{1,128}");
  }
  return key;
}

function sessionCanPay(session, method, asset, amount) {
  if (!session || session.state !== "active") return false;
  if (Date.parse(session.expiresAt) <= Date.now()) return false;
  if (!Array.isArray(session.methods) || !session.methods.includes(method)) return false;
  if (!Array.isArray(session.budgets) || !session.budgets.length) return false;
  const budget = session.budgets.find((entry) => entry.asset === asset);
  if (!budget) return false;
  try {
    const req = BigInt(amount);
    const maxPer = BigInt(budget.maxPaymentAmount);
    const limit = BigInt(budget.amount);
    const used = BigInt(budget.spent) + BigInt(budget.reserved);
    return req > 0n && req <= maxPer && used + req <= limit;
  } catch {
    return false;
  }
}

/**
 * High-speed, zero-dependency RWP 1.1–1.4 client wrapper.
 * - Caches `wallet_getCapabilities` once per client (invalidated on `networkChanged`).
 * - Uses RWP 1.3 one-step `wallet_connect` (connect + signIn + address in 1 prompt) when offered,
 *   automatically falling back to sequential steps on 1.1/1.2 wallets.
 * - Tracks active page sessions from `ln_sessionChanged` for zero-prompt 1-RTT payments.
 * - Preserves durable `clientRequestId` bindings for safe idempotent replay recovery.
 */
export function createRwpClient(provider) {
  if (!provider || typeof provider.request !== "function" || typeof provider.on !== "function" || typeof provider.removeListener !== "function") {
    throw new TypeError("A valid RWP provider is required");
  }

  let capabilities = null;
  let capabilitiesInFlight = null;
  let account = null;
  let activeSession = null;
  const boundListeners = [];

  const bind = (event, fn) => {
    provider.on(event, fn);
    boundListeners.push([event, fn]);
  };

  bind("accountsChanged", (accounts) => {
    account = Array.isArray(accounts) && accounts.length > 0 ? accounts[0] : null;
    if (!account) activeSession = null;
  });
  bind("networkChanged", () => {
    capabilities = null;
    capabilitiesInFlight = null;
    activeSession = null;
  });
  bind("disconnect", () => {
    account = null;
    activeSession = null;
  });
  bind("ln_sessionChanged", (snapshot) => {
    if (!snapshot || typeof snapshot !== "object") return;
    if (activeSession && snapshot.sessionId === activeSession.sessionId) {
      activeSession = snapshot.state === "active" ? snapshot : null;
    } else if (snapshot.state === "active" && (!activeSession || activeSession.sessionId === snapshot.sessionId)) {
      activeSession = snapshot;
    }
  });

  async function request(method, params) {
    return provider.request(params === undefined ? { method } : { method, params });
  }

  async function getCapabilities(force = false) {
    if (!force && capabilities) return capabilities;
    if (!force && capabilitiesInFlight) return capabilitiesInFlight;
    const pending = request("wallet_getCapabilities").then((caps) => {
      capabilities = caps;
      return caps;
    }).finally(() => {
      if (capabilitiesInFlight === pending) capabilitiesInFlight = null;
    });
    capabilitiesInFlight = pending;
    return pending;
  }

  function requireAccountId(explicit) {
    const id = explicit ?? account?.id;
    if (!id) throw new Error("Wallet is not connected; call connect() first");
    return id;
  }

  /**
   * Connect to the wallet. Automatically uses RWP 1.3 one-step `wallet_connect` when the wallet
   * advertises `connectExtensions` for `signIn` and/or `address`, falling back to standalone calls
   * on 1.1/1.2 wallets while honoring user rejections (4001) immediately.
   */
  async function connect({ methods, contracts = [], signIn, address = false } = {}) {
    if (!Array.isArray(methods) || methods.length === 0) {
      throw new TypeError("connect() requires at least one requested method");
    }
    const caps = await getCapabilities();
    const supported = new Set(Array.isArray(caps?.methods) ? caps.methods : []);
    const extensions = new Set(Array.isArray(caps?.connectExtensions) ? caps.connectExtensions : []);

    const filteredMethods = methods.filter((method) => supported.has(method));
    const wantsSignIn = Boolean(signIn) && filteredMethods.includes("wallet_signIn");
    const wantsAddress = address === true && filteredMethods.includes("ln_getAddress");
    const oneStepSignIn = wantsSignIn && extensions.has("signIn");
    const oneStepAddress = wantsAddress && extensions.has("address");

    const params = {
      permissions: { methods: filteredMethods, contracts },
      ...(oneStepSignIn ? { signIn: { challenge: signIn } } : {}),
      ...(oneStepAddress ? { address: true } : {}),
    };

    const result = await request("wallet_connect", params);
    account = Array.isArray(result?.accounts) && result.accounts.length > 0 ? result.accounts[0] : null;
    activeSession = null;

    let signedIn = result?.signIn;
    let memberAddress = result?.address;

    if (account) {
      if (wantsSignIn && !oneStepSignIn) {
        signedIn = await request("wallet_signIn", { accountId: account.id, challenge: signIn });
      }
      if (wantsAddress && !oneStepAddress) {
        memberAddress = await request("ln_getAddress", { accountId: account.id });
      }
    }

    return {
      accounts: result?.accounts ?? [],
      account,
      permissions: result?.permissions ?? { methods: [], contracts: [] },
      ...(signedIn ? { signIn: signedIn } : {}),
      ...(memberAddress ? { address: memberAddress } : {}),
    };
  }

  async function disconnect() {
    const res = await request("wallet_disconnect");
    account = null;
    activeSession = null;
    return res;
  }

  async function getBalance(assets, accountId) {
    const id = requireAccountId(accountId);
    return request("ln_getBalance", assets ? { accountId: id, assets } : { accountId: id });
  }

  async function createSession({ label, methods, budgets, expiresAt, payees, clientRequestId, accountId }) {
    const id = requireAccountId(accountId);
    const reqId = assertRequestKey(clientRequestId ?? createClientRequestId("sess"));
    const snapshot = await request("ln_requestSession", {
      accountId: id,
      clientRequestId: reqId,
      label,
      methods,
      budgets,
      expiresAt,
      ...(payees ? { payees } : {}),
    });
    if (snapshot && snapshot.state === "active") activeSession = snapshot;
    return { session: snapshot, clientRequestId: reqId };
  }

  async function revokeSession(sessionId, accountId) {
    const id = requireAccountId(accountId);
    const targetId = sessionId ?? activeSession?.sessionId;
    if (!targetId) throw new TypeError("sessionId is required");
    const snapshot = await request("ln_revokeSession", { accountId: id, sessionId: targetId });
    if (activeSession?.sessionId === targetId) activeSession = null;
    return snapshot;
  }

  /**
   * Pay an RWP address (`ln_payAddress`). Automatically attaches the active page session for
   * 1-RTT zero-prompt settlement when `useSession` is true (default) and the session covers this
   * payment; never silently falls back to an unbudgeted prompt if the caller explicitly passed a `sessionId`.
   */
  async function payAddress({ address, asset = "btc", amount, reference, memo, sessionId, useSession = true, clientRequestId, accountId }) {
    const id = requireAccountId(accountId);
    const reqId = assertRequestKey(clientRequestId ?? createClientRequestId("pay"));
    const chosenSessionId = sessionId ?? (
      useSession && sessionCanPay(activeSession, "ln_payAddress", asset, amount)
        ? activeSession.sessionId
        : undefined
    );
    const params = {
      accountId: id,
      clientRequestId: reqId,
      address,
      asset,
      amount: String(amount),
      ...(reference !== undefined ? { reference } : {}),
      ...(memo !== undefined ? { memo } : {}),
      ...(chosenSessionId !== undefined ? { sessionId: chosenSessionId } : {}),
    };
    const payment = await request("ln_payAddress", params);
    return { payment, clientRequestId: reqId, usedSession: chosenSessionId !== undefined };
  }

  /**
   * Safe idempotent execution helper: generates one `clientRequestId`, persists it via optional
   * `remember(key)` hook BEFORE calling the wallet, and replays with the exact same key on
   * unknown-outcome transport errors (`4900` / `-32000`) so the caller never double-pays.
   */
  async function executeIdempotent(method, paramsBuilder, options = {}) {
    const reqId = assertRequestKey(options.clientRequestId ?? createClientRequestId("op"));
    if (typeof options.remember === "function") await options.remember(reqId);
    const maxRecoverAttempts = Number.isInteger(options.maxRecoverAttempts) ? Math.max(0, options.maxRecoverAttempts) : 1;
    const params = { ...paramsBuilder(reqId), clientRequestId: reqId };

    for (let attempt = 0; ; attempt++) {
      try {
        const result = await request(method, params);
        return { result, clientRequestId: reqId, recovered: attempt > 0 };
      } catch (error) {
        if (!isOutcomeUnknown(error) || attempt >= maxRecoverAttempts) {
          if (error && typeof error === "object" && !error.clientRequestId) {
            try { error.clientRequestId = reqId; } catch { /* Frozen error object. */ }
          }
          throw error;
        }
      }
    }
  }

  /**
   * Pay an HTTP 402 RWP challenge (`WWW-Authenticate: RWP ...`) and retry the HTTP request with
   * `Authorization: RWP ...` in one call.
   */
  async function fetchWithRwpPay(url, init = {}, options = {}) {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") throw new TypeError("fetch is required");
    const first = await fetchImpl(url, init);
    if (first.status !== 402) return first;

    const header = first.headers?.get?.("www-authenticate") ?? "";
    const prefix = header.match(/^RWP\s+(.+)$/i);
    const challenge = prefix ? parsePayHeader(prefix[1]) : parsePayHeader(header);
    if (!challenge) return first;
    if (challenge.expires * 1000 <= Date.now()) {
      throw Object.assign(new Error("HTTP 402 RWP challenge has expired"), { code: RWP_ERROR_CODES.PAYMENT_REFUSED, challenge });
    }

    const { payment } = await payAddress({
      address: challenge.address,
      asset: challenge.asset,
      amount: challenge.amount,
      reference: challenge.reference,
      ...(challenge.memo ? { memo: challenge.memo } : {}),
      useSession: options.useSession ?? true,
      sessionId: options.sessionId,
      clientRequestId: options.clientRequestId ?? `http402:${challenge.reference}`,
      accountId: options.accountId,
    });

    const headers = new Headers(init.headers ?? {});
    headers.set("Authorization", `RWP ${formatPaymentHeader({ reference: challenge.reference, operation: payment.operationId })}`);
    return fetchImpl(url, { ...init, headers });
  }

  return {
    provider,
    request,
    getCapabilities,
    connect,
    disconnect,
    getBalance,
    createSession,
    revokeSession,
    payAddress,
    executeIdempotent,
    fetchWithRwpPay,
    get account() { return account; },
    get session() { return activeSession; },
    on(event, listener) {
      provider.on(event, listener);
      return () => { provider.removeListener(event, listener); };
    },
    destroy() {
      for (const [event, fn] of boundListeners.splice(0)) {
        provider.removeListener(event, fn);
      }
      capabilities = null;
      capabilitiesInFlight = null;
      account = null;
      activeSession = null;
    },
  };
}
