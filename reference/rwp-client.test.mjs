import assert from "node:assert/strict";
import test from "node:test";
import {
  createClientRequestId,
  createRwpClient,
  discoverProviders,
  isOutcomeUnknown,
  isRwpError,
  RWP_ERROR_CODES,
} from "./rwp-client.mjs";

const VALID_UUID = "550e8400-e29b-41d4-a716-446655440000";
const VALID_ADDRESS = "tvra1qq3fc8kpls4kt67ffgxmrp6tsczwztw9fyvq889w";

function mockProvider(handler) {
  const listeners = new Map();
  const calls = [];
  const provider = {
    async request(input) {
      calls.push(input);
      return handler(input, provider);
    },
    on(event, fn) {
      const set = listeners.get(event) ?? new Set();
      set.add(fn);
      listeners.set(event, set);
      return provider;
    },
    removeListener(event, fn) {
      listeners.get(event)?.delete(fn);
      return provider;
    },
    emit(event, payload) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(payload);
    },
    calls,
  };
  return provider;
}

test("discoverProviders validates bounds, deduplicates UUIDs, and ignores malformed announcements", () => {
  const target = new EventTarget();
  const seen = [];
  const provider = mockProvider(async () => ({}));
  let requested = 0;
  target.addEventListener("rgbwallet:requestProvider", () => { requested++; });

  const discovery = discoverProviders({ target, onProvider: (entry) => seen.push(entry) });
  assert.equal(requested, 1);

  const info = { uuid: VALID_UUID, name: "Example Wallet", icon: "data:image/png;base64,AA==", rdns: "com.example.wallet" };
  target.dispatchEvent(new CustomEvent("rgbwallet:announceProvider", { detail: { info, provider } }));
  target.dispatchEvent(new CustomEvent("rgbwallet:announceProvider", { detail: { info, provider } }));
  target.dispatchEvent(new CustomEvent("rgbwallet:announceProvider", { detail: { info: { ...info, uuid: "not-a-uuid" }, provider } }));
  target.dispatchEvent(new CustomEvent("rgbwallet:announceProvider", { detail: { info: { ...info, uuid: "660e8400-e29b-41d4-a716-446655440000", icon: "https://evil.example/x.png" }, provider } }));

  assert.equal(seen.length, 1);
  assert.equal(discovery.list().length, 1);
  assert.equal(discovery.list()[0].info.uuid, VALID_UUID);
  discovery.destroy();
});

test("connect uses RWP 1.3 one-step wallet_connect and caches capabilities", async () => {
  const provider = mockProvider(async ({ method, params }) => {
    if (method === "wallet_getCapabilities") {
      return {
        specVersion: "1.3.0",
        apiMajor: 1,
        profiles: ["core", "rgb", "lightning", "lightning-server"],
        methods: ["wallet_connect", "wallet_signIn", "ln_getAddress", "ln_payAddress"],
        events: ["accountsChanged", "networkChanged", "disconnect", "ln_sessionChanged"],
        transports: ["injected"],
        limits: { requestBytes: 16384, pendingRequests: 10 },
        connectExtensions: ["signIn", "address"],
      };
    }
    if (method === "wallet_connect") {
      assert.equal(params.address, true);
      assert.equal(params.signIn.challenge.domain, "app.example");
      return {
        accounts: [{ id: "acc-1", network: "bitcoin:testnet4" }],
        permissions: params.permissions,
        signIn: { identity: "ab".repeat(32), network: "bitcoin:testnet4", message: "m", signature: "cd".repeat(64), format: "bip340-rwp-v1" },
        address: { address: VALID_ADDRESS, network: "bitcoin:testnet4", role: "member", state: "active" },
      };
    }
    throw new Error(`unexpected ${method}`);
  });

  const client = createRwpClient(provider);
  const res = await client.connect({
    methods: ["wallet_signIn", "ln_getAddress", "ln_payAddress"],
    signIn: { domain: "app.example", uri: "https://app.example", nonce: "0123456789abcdef", issuedAt: "2030-01-01T00:00:00Z", expirationTime: "2030-01-01T01:00:00Z", version: "1" },
    address: true,
  });

  assert.equal(res.account.id, "acc-1");
  assert.equal(res.signIn.format, "bip340-rwp-v1");
  assert.equal(res.address.address, VALID_ADDRESS);
  await client.getCapabilities();
  assert.equal(provider.calls.filter((c) => c.method === "wallet_getCapabilities").length, 1);

  provider.emit("networkChanged", "bitcoin:mainnet");
  await client.getCapabilities();
  assert.equal(provider.calls.filter((c) => c.method === "wallet_getCapabilities").length, 2);
  client.destroy();
});

test("connect gracefully falls back to sequential wallet_signIn and ln_getAddress on RWP 1.2 wallets", async () => {
  const provider = mockProvider(async ({ method, params }) => {
    if (method === "wallet_getCapabilities") {
      return { specVersion: "1.2.0", apiMajor: 1, methods: ["wallet_connect", "wallet_signIn", "ln_getAddress"] };
    }
    if (method === "wallet_connect") {
      assert.equal(params.signIn, undefined);
      assert.equal(params.address, undefined);
      return { accounts: [{ id: "acc-2", network: "bitcoin:testnet4" }], permissions: params.permissions };
    }
    if (method === "wallet_signIn") return { identity: "11".repeat(32), format: "bip340-rwp-v1" };
    if (method === "ln_getAddress") return { address: VALID_ADDRESS, state: "active", role: "member", network: "bitcoin:testnet4" };
    throw new Error(`unexpected ${method}`);
  });

  const client = createRwpClient(provider);
  const res = await client.connect({
    methods: ["wallet_signIn", "ln_getAddress"],
    signIn: { domain: "app.example", uri: "https://app.example", nonce: "0123456789abcdef", issuedAt: "2030-01-01T00:00:00Z", expirationTime: "2030-01-01T01:00:00Z", version: "1" },
    address: true,
  });
  assert.deepEqual(provider.calls.map((c) => c.method), ["wallet_getCapabilities", "wallet_connect", "wallet_signIn", "ln_getAddress"]);
  assert.equal(res.address.address, VALID_ADDRESS);
  client.destroy();
});

test("active session auto-attaches to payAddress and respects ln_sessionChanged revocation", async () => {
  const provider = mockProvider(async ({ method, params }) => {
    if (method === "wallet_getCapabilities") return { specVersion: "1.3.0", apiMajor: 1, methods: ["wallet_connect", "ln_requestSession", "ln_payAddress"] };
    if (method === "wallet_connect") return { accounts: [{ id: "acc-1", network: "bitcoin:testnet4" }], permissions: params.permissions };
    if (method === "ln_requestSession") {
      return {
        sessionId: "sess-1", clientRequestId: params.clientRequestId, accountId: "acc-1", network: "bitcoin:testnet4",
        label: "Quick play", methods: ["ln_payAddress"],
        budgets: [{ asset: "btc", amount: "10000", period: "daily", maxPaymentAmount: "2000", spent: "0", reserved: "0", windowStart: "2030-01-01T00:00:00Z", windowEnd: "2030-01-02T00:00:00Z" }],
        createdAt: "2030-01-01T00:00:00Z", expiresAt: "2099-01-01T00:00:00Z", state: "active", revision: 1, updatedAt: "2030-01-01T00:00:00Z",
      };
    }
    if (method === "ln_payAddress") {
      return {
        operationId: "op-1", clientRequestId: params.clientRequestId, state: "succeeded", address: params.address,
        payee: { role: "project", origin: "https://app.example" }, asset: params.asset, amount: params.amount, fee: "0", reference: null, settledAt: "2030-01-01T00:00:00Z",
      };
    }
    throw new Error(`unexpected ${method}`);
  });

  const client = createRwpClient(provider);
  await client.connect({ methods: ["ln_requestSession", "ln_payAddress"] });
  await client.createSession({
    label: "Quick play",
    methods: ["ln_payAddress"],
    budgets: [{ asset: "btc", amount: "10000", period: "daily", maxPaymentAmount: "2000" }],
    expiresAt: "2099-01-01T00:00:00Z",
  });

  const first = await client.payAddress({ address: VALID_ADDRESS, asset: "btc", amount: "1000" });
  assert.equal(first.usedSession, true);
  assert.equal(provider.calls.at(-1).params.sessionId, "sess-1");

  // Amount above per-payment cap must not attach sessionId.
  const overCap = await client.payAddress({ address: VALID_ADDRESS, asset: "btc", amount: "5000" });
  assert.equal(overCap.usedSession, false);
  assert.equal(provider.calls.at(-1).params.sessionId, undefined);

  // Revocation event clears the tracked session.
  provider.emit("ln_sessionChanged", { ...client.session, state: "revoked", revision: 2 });
  assert.equal(client.session, null);
  const afterRevoke = await client.payAddress({ address: VALID_ADDRESS, asset: "btc", amount: "1000" });
  assert.equal(afterRevoke.usedSession, false);
  client.destroy();
});

test("executeIdempotent reuses the exact clientRequestId on unknown-outcome transport errors and never retries 4001", async () => {
  let attempts = 0;
  const provider = mockProvider(async ({ method, params }) => {
    attempts++;
    if (method === "ln_payAddress" && attempts === 1) {
      throw Object.assign(new Error("Transport disconnected"), { code: RWP_ERROR_CODES.DISCONNECTED, data: { outcome: "unknown" } });
    }
    if (method === "ln_payAddress") return { operationId: "op-recovered", clientRequestId: params.clientRequestId };
    throw Object.assign(new Error("User rejected"), { code: RWP_ERROR_CODES.USER_REJECTED, data: { outcome: "not_submitted" } });
  });

  const client = createRwpClient(provider);
  const remembered = [];
  const res = await client.executeIdempotent(
    "ln_payAddress",
    () => ({ accountId: "acc-1", address: VALID_ADDRESS, asset: "btc", amount: "1000" }),
    { remember: (id) => remembered.push(id) },
  );
  assert.equal(res.recovered, true);
  assert.equal(remembered.length, 1);
  assert.equal(provider.calls[0].params.clientRequestId, remembered[0]);
  assert.equal(provider.calls[1].params.clientRequestId, remembered[0]);

  const err4001 = Object.assign(new Error("User rejected"), { code: 4001, data: { outcome: "not_submitted" } });
  assert.equal(isRwpError(err4001), true);
  assert.equal(isOutcomeUnknown(err4001), false);
  assert.match(createClientRequestId("test"), /^test:[0-9a-f-]{36}$/i);

  await assert.rejects(client.executeIdempotent("btc_sendTransfer", () => ({})), (err) => err.code === 4001);
  assert.equal(attempts, 3, "4001 rejection must not be replayed");
  client.destroy();
});

test("fetchWithRwpPay completes an HTTP 402 RWP challenge in one call", async () => {
  const provider = mockProvider(async ({ method, params }) => {
    if (method === "wallet_getCapabilities") return { specVersion: "1.3.0", apiMajor: 1, methods: ["wallet_connect", "ln_payAddress"] };
    if (method === "wallet_connect") return { accounts: [{ id: "acc-1", network: "bitcoin:testnet4" }], permissions: params.permissions };
    if (method === "ln_payAddress") {
      return {
        operationId: "op_http402_99", clientRequestId: params.clientRequestId, state: "succeeded", address: params.address,
        payee: { role: "project", origin: "https://api.example" }, asset: params.asset, amount: params.amount, fee: "0", reference: params.reference, settledAt: "2030-01-01T00:00:00Z",
      };
    }
    throw new Error(`unexpected ${method}`);
  });

  const client = createRwpClient(provider);
  await client.connect({ methods: ["ln_payAddress"] });

  const receivedHeaders = [];
  const mockFetch = async (_url, init = {}) => {
    const auth = init.headers ? new Headers(init.headers).get("authorization") : null;
    receivedHeaders.push(auth);
    if (!auth) {
      return new Response("payment required", {
        status: 402,
        headers: {
          "www-authenticate": `RWP v=1, address="${VALID_ADDRESS}", asset="btc", amount="1500000", reference="order_42", expires=4102444800`,
        },
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const response = await client.fetchWithRwpPay("https://api.example/resource", {}, { fetch: mockFetch });
  assert.equal(response.status, 200);
  assert.equal(receivedHeaders[0], null);
  assert.equal(receivedHeaders[1], 'RWP v=1, reference="order_42", operation="op_http402_99"');
  client.destroy();
});
