/** Only the pinned public OAuth gateway may delegate directory access per request. */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import { jwtVerify, type JWTVerifyGetKey } from "jose";

export type DirectoryAuth = { userToken: string; expiresAt: number; scopes: string[]; appId: string };
export type DelegationJwk = {
  kty: string;
  alg?: string;
  kid?: string;
  use?: string;
  crv?: string;
  x?: string;
  pub?: string;
};
export type DelegationJwks = { keys: DelegationJwk[] };
export interface DelegationKeyResolver {
  getKeys(forceRefresh?: boolean): Promise<DelegationJwk[]>;
}
export type DelegationKeySet = DelegationJwks | DelegationKeyResolver | JWTVerifyGetKey;

export const directoryContext = new AsyncLocalStorage<DirectoryAuth | undefined>();
export const delegationHeader = "x-orbit-mcp-delegation";

const issuer = "https://api.orbitsearch.com/mcp-auth";
const audience = "https://orbit-mcp-k7iyipqilq-uc.a.run.app/mcp";
const delegationTyp = "orbit-mcp-delegation+jwt";
const maxTokenAgeSeconds = 30;
const allowedAlgorithms = new Set<"ML-DSA-65" | "EdDSA">(["ML-DSA-65", "EdDSA"]);
const allowedScopes = new Set(["directories.read", "directories.write"]);
const base64urlPattern = /^[A-Za-z0-9_-]+$/;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("base64url");

type AllowedAlgorithm = "ML-DSA-65" | "EdDSA";

const importedKeyCache = new WeakMap<DelegationJwk, KeyObject | null>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> {
  if (!base64urlPattern.test(segment)) throw new Error("invalid_directory_delegation");
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    throw new Error("invalid_directory_delegation");
  }
  if (!isPlainObject(parsed)) throw new Error("invalid_directory_delegation");
  return parsed;
}

function importPublicKeyForAlg(jwk: DelegationJwk, alg: AllowedAlgorithm): KeyObject | null {
  if (!isPlainObject(jwk)) return null;
  if (jwk.use !== undefined && jwk.use !== "sig") return null;

  if (alg === "ML-DSA-65") {
    if (jwk.kty !== "AKP" || jwk.alg !== "ML-DSA-65" || typeof jwk.pub !== "string" || !jwk.pub) return null;
  } else {
    if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string" || !jwk.x) return null;
    if (jwk.alg !== undefined && jwk.alg !== "EdDSA") return null;
  }

  if (importedKeyCache.has(jwk)) return importedKeyCache.get(jwk) ?? null;

  let keyObject: KeyObject | null = null;
  try {
    const sanitized = alg === "ML-DSA-65"
      ? ({ kty: "AKP", alg: "ML-DSA-65", pub: jwk.pub } as JsonWebKey)
      : ({ kty: "OKP", crv: "Ed25519", x: jwk.x } as JsonWebKey);
    keyObject = createPublicKey({ key: sanitized, format: "jwk" });
  } catch {
    keyObject = null;
  }
  importedKeyCache.set(jwk, keyObject);
  return keyObject;
}

function verifyWithJwks(
  keys: DelegationJwk[],
  alg: AllowedAlgorithm,
  kid: string | undefined,
  signingInput: Buffer,
  signature: Buffer
): boolean {
  for (const jwk of keys) {
    if (kid !== undefined && jwk.kid !== kid) continue;
    const publicKey = importPublicKeyForAlg(jwk, alg);
    if (!publicKey) continue;
    try {
      if (verify(null, signingInput, publicKey, signature)) return true;
    } catch {
      // Continue checking any remaining candidate keys matching alg/kid.
    }
  }
  return false;
}

export function createRemoteDelegationJwks(
  url: URL,
  options: { cacheMaxAge?: number; cooldownDuration?: number; timeoutDuration?: number } = {}
): DelegationKeyResolver {
  const cacheMaxAge = options.cacheMaxAge ?? 30_000;
  const cooldownDuration = options.cooldownDuration ?? 5_000;
  const timeoutDuration = options.timeoutDuration ?? 5_000;
  let cachedKeys: DelegationJwk[] | undefined;
  let fetchedAt = 0;
  let inFlight: Promise<DelegationJwk[]> | undefined;

  async function fetchKeys(): Promise<DelegationJwk[]> {
    const response = await fetch(url, {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutDuration),
    });
    if (!response.ok) throw new Error("invalid_directory_delegation");
    const doc = (await response.json()) as { keys?: unknown };
    if (!isPlainObject(doc) || !Array.isArray(doc.keys)) throw new Error("invalid_directory_delegation");
    cachedKeys = doc.keys as DelegationJwk[];
    fetchedAt = Date.now();
    return cachedKeys;
  }

  return {
    async getKeys(forceRefresh = false): Promise<DelegationJwk[]> {
      const now = Date.now();
      if (!forceRefresh && cachedKeys && now - fetchedAt < cacheMaxAge) return cachedKeys;
      if (forceRefresh && cachedKeys && now - fetchedAt < cooldownDuration) return cachedKeys;
      if (!inFlight) {
        inFlight = fetchKeys().finally(() => {
          inFlight = undefined;
        });
      }
      return inFlight;
    },
  };
}

const defaultJwks = createRemoteDelegationJwks(new URL(`${issuer}/.well-known/mcp-delegation-jwks.json`), {
  cacheMaxAge: 30_000,
  cooldownDuration: 5_000,
  timeoutDuration: 5_000,
});

function validateClaims(
  payload: Record<string, unknown>,
  request: { apiKey: string; method: string; body: Buffer; sessionId: string }
): DirectoryAuth {
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const audienceMatches =
    payload.aud === audience ||
    (Array.isArray(payload.aud) && payload.aud.includes(audience));

  if (
    payload.iss !== issuer ||
    !audienceMatches ||
    typeof payload.exp !== "number" || !Number.isFinite(payload.exp) ||
    typeof payload.iat !== "number" || !Number.isFinite(payload.iat) ||
    payload.exp <= nowSec ||
    nowSec - payload.iat > maxTokenAgeSeconds ||
    payload.exp - payload.iat > maxTokenAgeSeconds ||
    payload.iat > nowMs / 1000 ||
    (payload.nbf !== undefined && (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf) || payload.nbf > nowMs / 1000)) ||
    payload.api_key_hash !== hash(request.apiKey) ||
    payload.method !== request.method ||
    payload.body_hash !== hash(request.body) ||
    payload.mcp_session_id !== request.sessionId ||
    typeof payload.user_token !== "string" || !payload.user_token ||
    typeof payload.user_expires_at !== "number" || !Number.isFinite(payload.user_expires_at) || payload.user_expires_at <= nowMs ||
    typeof payload.app_id !== "string" || !payload.app_id ||
    !Array.isArray(payload.scopes) || !payload.scopes.length ||
    !payload.scopes.every((scope): scope is string => typeof scope === "string" && allowedScopes.has(scope))
  ) {
    throw new Error("invalid_directory_delegation");
  }

  return {
    userToken: payload.user_token,
    expiresAt: Math.min(payload.user_expires_at, payload.exp * 1000),
    scopes: payload.scopes,
    appId: payload.app_id,
  };
}

export async function verifyDirectoryDelegation(
  token: string,
  request: { apiKey: string; method: string; body: Buffer; sessionId: string },
  // Explicit injection for local tests only; production never trusts a URL/header/env key.
  keySet: DelegationKeySet = defaultJwks
): Promise<DirectoryAuth> {
  if (typeof token !== "string") throw new Error("invalid_directory_delegation");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("invalid_directory_delegation");
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (!encodedHeader || !encodedPayload || !encodedSignature || !base64urlPattern.test(encodedSignature)) {
    throw new Error("invalid_directory_delegation");
  }

  const header = decodeBase64UrlJson(encodedHeader);
  if (header.crit !== undefined || header.b64 !== undefined) throw new Error("invalid_directory_delegation");
  if (header.typ !== delegationTyp) throw new Error("invalid_directory_delegation");
  if (typeof header.alg !== "string" || !allowedAlgorithms.has(header.alg as AllowedAlgorithm)) {
    throw new Error("invalid_directory_delegation");
  }
  if (header.kid !== undefined && (typeof header.kid !== "string" || !header.kid)) {
    throw new Error("invalid_directory_delegation");
  }

  const alg = header.alg as AllowedAlgorithm;
  const kid = header.kid as string | undefined;

  // Preserve compatibility with jose GetKeyFunction (e.g. createLocalJWKSet) in existing callers/tests.
  if (typeof keySet === "function") {
    if (alg !== "EdDSA") throw new Error("invalid_directory_delegation");
    const { payload } = await jwtVerify(token, keySet, {
      issuer,
      audience,
      algorithms: ["EdDSA"],
      typ: delegationTyp,
      requiredClaims: ["exp", "iat"],
      maxTokenAge: `${maxTokenAgeSeconds}s`,
    });
    return validateClaims(payload as Record<string, unknown>, request);
  }

  const signature = Buffer.from(encodedSignature, "base64url");
  if (signature.toString("base64url") !== encodedSignature) {
    throw new Error("invalid_directory_delegation");
  }
  const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, "ascii");

  const isResolver = "getKeys" in keySet;
  const initialKeys = isResolver ? await keySet.getKeys(false) : keySet.keys;
  let verified = Array.isArray(initialKeys) && verifyWithJwks(initialKeys, alg, kid, signingInput, signature);
  if (!verified && isResolver) {
    const refreshedKeys = await keySet.getKeys(true);
    if (refreshedKeys !== initialKeys && Array.isArray(refreshedKeys)) {
      verified = verifyWithJwks(refreshedKeys, alg, kid, signingInput, signature);
    }
  }
  if (!verified) throw new Error("invalid_directory_delegation");

  const payload = decodeBase64UrlJson(encodedPayload);
  return validateClaims(payload, request);
}
