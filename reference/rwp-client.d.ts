export interface RwpProviderInfo {
  readonly uuid: string;
  readonly name: string;
  readonly icon: string;
  readonly rdns: string;
}

export interface RwpProvider {
  request<T = unknown>(args: { method: string; params?: Record<string, unknown> }): Promise<T>;
  on(event: string, listener: (payload: unknown) => void): RwpProvider;
  removeListener(event: string, listener: (payload: unknown) => void): RwpProvider;
}

export interface RwpAnnouncedProvider {
  readonly info: RwpProviderInfo;
  readonly provider: RwpProvider;
}

export interface RwpError extends Error {
  readonly code: number;
  readonly data?: {
    readonly outcome?: "not_submitted" | "unknown";
    readonly reason?: string;
    readonly operationId?: string;
    readonly clientRequestId?: string;
    readonly retryAfterMs?: number;
  };
}

export interface RwpAccount {
  readonly id: string;
  readonly network: "bitcoin:mainnet" | "bitcoin:testnet4";
  readonly bitcoinAddress?: string;
}

export interface RwpCapabilities {
  readonly specVersion: string;
  readonly apiMajor: 1;
  readonly profiles: readonly string[];
  readonly methods: readonly string[];
  readonly events: readonly string[];
  readonly transports: readonly string[];
  readonly limits: { readonly requestBytes: number; readonly pendingRequests: number };
  readonly connectExtensions?: readonly ("signIn" | "address")[];
}

export interface RwpSignInChallenge {
  readonly domain: string;
  readonly uri: string;
  readonly nonce: string;
  readonly issuedAt: string;
  readonly expirationTime: string;
  readonly version: "1";
  readonly statement?: string;
  readonly resources?: readonly string[];
}

export interface RwpSessionBudgetInput {
  readonly asset: string;
  readonly amount: string;
  readonly period: "daily" | "weekly" | "monthly" | "total";
  readonly maxPaymentAmount: string;
}

export interface RwpSessionSnapshot {
  readonly sessionId: string;
  readonly clientRequestId: string;
  readonly accountId: string;
  readonly network: "bitcoin:mainnet" | "bitcoin:testnet4";
  readonly label: string;
  readonly methods: readonly string[];
  readonly budgets: readonly (RwpSessionBudgetInput & {
    readonly spent: string;
    readonly reserved: string;
    readonly windowStart: string;
    readonly windowEnd: string;
  })[];
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly state: "active" | "expired" | "revoked";
  readonly revision: number;
  readonly updatedAt: string;
}

export interface RwpAddressPaymentResult {
  readonly operationId: string;
  readonly clientRequestId: string;
  readonly state: "succeeded";
  readonly address: string;
  readonly payee: { readonly role: "member" | "project"; readonly origin?: string };
  readonly asset: string;
  readonly amount: string;
  readonly fee: "0";
  readonly reference: string | null;
  readonly settledAt: string;
}

export const RWP_ERROR_CODES: {
  readonly USER_REJECTED: 4001;
  readonly UNAUTHORIZED: 4100;
  readonly UNSUPPORTED: 4200;
  readonly PAYMENT_REFUSED: 4300;
  readonly DISCONNECTED: 4900;
  readonly WRONG_NETWORK: 4901;
  readonly INVALID_PARAMS: -32602;
  readonly WALLET_BUSY: -32002;
  readonly NOT_FOUND: -32004;
  readonly RATE_LIMITED: -32005;
  readonly WALLET_ERROR: -32000;
};

export function isRwpError(error: unknown): error is RwpError;
export function isOutcomeUnknown(error: unknown): boolean;
export function createClientRequestId(prefix?: string): string;

export function discoverProviders(options?: {
  target?: EventTarget | null;
  onProvider?: (entry: RwpAnnouncedProvider, all: RwpAnnouncedProvider[]) => void;
}): {
  list(): RwpAnnouncedProvider[];
  subscribe(listener: (entry: RwpAnnouncedProvider, all: RwpAnnouncedProvider[]) => void): () => void;
  request(): void;
  destroy(): void;
};

export function createRwpClient(provider: RwpProvider): {
  readonly provider: RwpProvider;
  readonly account: RwpAccount | null;
  readonly session: RwpSessionSnapshot | null;
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  getCapabilities(force?: boolean): Promise<RwpCapabilities>;
  connect(options: {
    methods: readonly string[];
    contracts?: readonly string[];
    signIn?: RwpSignInChallenge;
    address?: boolean;
  }): Promise<{
    accounts: RwpAccount[];
    account: RwpAccount | null;
    permissions: { methods: string[]; contracts: string[] };
    signIn?: Record<string, unknown>;
    address?: Record<string, unknown>;
  }>;
  disconnect(): Promise<boolean>;
  getBalance(assets?: readonly string[], accountId?: string): Promise<Record<string, unknown>>;
  createSession(options: {
    label: string;
    methods: readonly string[];
    budgets: readonly RwpSessionBudgetInput[];
    expiresAt: string;
    payees?: readonly string[];
    clientRequestId?: string;
    accountId?: string;
  }): Promise<{ session: RwpSessionSnapshot; clientRequestId: string }>;
  revokeSession(sessionId?: string, accountId?: string): Promise<RwpSessionSnapshot>;
  payAddress(options: {
    address: string;
    asset?: string;
    amount: string | bigint | number;
    reference?: string;
    memo?: string;
    sessionId?: string;
    useSession?: boolean;
    clientRequestId?: string;
    accountId?: string;
  }): Promise<{ payment: RwpAddressPaymentResult; clientRequestId: string; usedSession: boolean }>;
  executeIdempotent<T = unknown>(
    method: string,
    paramsBuilder: (clientRequestId: string) => Record<string, unknown>,
    options?: {
      clientRequestId?: string;
      remember?: (clientRequestId: string) => void | Promise<void>;
      maxRecoverAttempts?: number;
    },
  ): Promise<{ result: T; clientRequestId: string; recovered: boolean }>;
  fetchWithRwpPay(
    url: string | URL,
    init?: RequestInit,
    options?: {
      fetch?: typeof fetch;
      useSession?: boolean;
      sessionId?: string;
      clientRequestId?: string;
      accountId?: string;
    },
  ): Promise<Response>;
  on(event: string, listener: (payload: unknown) => void): () => void;
  destroy(): void;
};
