/** Exercise delegation trust (ML-DSA-65 + EdDSA) and every request binding without production credentials. */
import assert from "node:assert/strict";
import test from "node:test";
import { createHash, createHmac, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { createRemoteDelegationJwks, verifyDirectoryDelegation } from "../build/directory-auth.js";

const hash = value => createHash("sha256").update(value).digest("base64url");
const nodeMajor = Number(process.versions.node.split(".")[0]);

function runtimeSupportsMlDsa65() {
  try {
    generateKeyPairSync("ml-dsa-65");
    return true;
  } catch {
    return false;
  }
}

const hasMlDsa65 = runtimeSupportsMlDsa65();

function signCompactMlDsa65(privateKey, payload, header = {}) {
  const fullHeader = { alg: "ML-DSA-65", kid: "mldsa-fixture", typ: "orbit-mcp-delegation+jwt", ...header };
  const encodedHeader = Buffer.from(JSON.stringify(fullHeader)).toString("base64url");
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = cryptoSign(null, Buffer.from(signingInput, "ascii"), privateKey).toString("base64url");
  return `${signingInput}.${signature}`;
}

test("Node 24+ runtime supports native ML-DSA-65", () => {
  if (nodeMajor >= 24) {
    assert.equal(hasMlDsa65, true, "Node 24+ must expose native OpenSSL 3.5+ ML-DSA-65");
  }
});

test("only current pinned-issuer, audience and request-bound EdDSA delegations authorize", async () => {
  const { privateKey, publicKey } = await generateKeyPair("EdDSA");
  const edJwk = { ...await exportJWK(publicKey), kid: "fixture", use: "sig", alg: "EdDSA" };
  const keys = createLocalJWKSet({ keys: [edJwk] });
  const rawJwks = { keys: [edJwk] };
  const request = { apiKey: "sk_orb_fixture", method: "POST", body: Buffer.from('{"method":"tools/call"}'), sessionId: "session" };
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "https://api.orbitsearch.com/mcp-auth", aud: "https://orbit-mcp-k7iyipqilq-uc.a.run.app/mcp", iat: now, exp: now + 30,
    api_key_hash: hash(request.apiKey), method: request.method, body_hash: hash(request.body), mcp_session_id: request.sessionId,
    user_token: "synthetic-session", user_expires_at: Date.now() + 3600000, app_id: "fixture", scopes: ["directories.read"]
  };
  const sign = (updates = {}, header = {}) => new SignJWT({ ...claims, ...updates })
    .setProtectedHeader({ alg: "EdDSA", kid: "fixture", typ: "orbit-mcp-delegation+jwt", ...header }).sign(privateKey);

  // Verify both legacy jose keySet and native JWKS object path.
  assert.deepEqual((await verifyDirectoryDelegation(await sign(), request, keys)).scopes, ["directories.read"]);
  assert.deepEqual((await verifyDirectoryDelegation(await sign(), request, rawJwks)).scopes, ["directories.read"]);

  for (const update of [
    { iss: "https://evil.example" }, { aud: "https://chatgpt.orbitsearch.com" },
    { exp: now - 1 }, { exp: now + 3600 }, { iat: now + 10 }, { iat: now - 31, exp: now + 5 },
    { nbf: now + 10 }, { scopes: ["admin"] }, { scopes: [] },
    { user_expires_at: Date.now() - 1 }, { user_token: "" }, { app_id: "" }
  ]) {
    const token = await sign(update);
    await assert.rejects(verifyDirectoryDelegation(token, request, keys));
    await assert.rejects(verifyDirectoryDelegation(token, request, rawJwks));
  }
  for (const update of [{ apiKey: "sk_orb_other" }, { method: "DELETE" }, { body: Buffer.from("changed") }, { sessionId: "other-session" }]) {
    const token = await sign();
    await assert.rejects(verifyDirectoryDelegation(token, { ...request, ...update }, keys));
    await assert.rejects(verifyDirectoryDelegation(token, { ...request, ...update }, rawJwks));
  }
  await assert.rejects(verifyDirectoryDelegation(await sign({}, { typ: "at+jwt" }), request, keys));
  await assert.rejects(verifyDirectoryDelegation(await sign({}, { typ: "at+jwt" }), request, rawJwks));
  const other = await generateKeyPair("EdDSA");
  const forged = await new SignJWT(claims).setProtectedHeader({ alg: "EdDSA", kid: "fixture", typ: "orbit-mcp-delegation+jwt" }).sign(other.privateKey);
  await assert.rejects(verifyDirectoryDelegation(forged, request, keys));
  await assert.rejects(verifyDirectoryDelegation(forged, request, rawJwks));
});

test("ML-DSA-65 post-quantum delegation verifies with mixed JWKS and enforces every claim, binding, and algorithm check", {
  skip: !hasMlDsa65 && "ML-DSA-65 requires Node 24+ (OpenSSL 3.5+)"
}, async () => {
  const mldsa = generateKeyPairSync("ml-dsa-65");
  const ed = await generateKeyPair("EdDSA");
  const mldsaJwk = { ...mldsa.publicKey.export({ format: "jwk" }), kid: "mldsa-fixture", use: "sig" };
  const edJwk = { ...await exportJWK(ed.publicKey), kid: "ed-fixture", use: "sig", alg: "EdDSA" };
  assert.equal(mldsaJwk.kty, "AKP");
  assert.equal(mldsaJwk.alg, "ML-DSA-65");
  assert.equal(mldsaJwk.priv, undefined);

  const mixedJwks = { keys: [mldsaJwk, edJwk] };
  const request = { apiKey: "sk_orb_pq_fixture", method: "POST", body: Buffer.from('{"method":"tools/call"}'), sessionId: "pq-session" };
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: "https://api.orbitsearch.com/mcp-auth", aud: "https://orbit-mcp-k7iyipqilq-uc.a.run.app/mcp", iat: now, exp: now + 30,
    api_key_hash: hash(request.apiKey), method: request.method, body_hash: hash(request.body), mcp_session_id: request.sessionId,
    user_token: "synthetic-pq-session", user_expires_at: Date.now() + 3600000, app_id: "pq-app", scopes: ["directories.read", "directories.write"]
  };

  // Both ML-DSA-65 and EdDSA verify seamlessly against the same dual-algorithm JWKS.
  const pqToken = signCompactMlDsa65(mldsa.privateKey, claims);
  const pqAuth = await verifyDirectoryDelegation(pqToken, request, mixedJwks);
  assert.deepEqual(pqAuth.scopes, ["directories.read", "directories.write"]);
  assert.equal(pqAuth.userToken, "synthetic-pq-session");
  assert.equal(pqAuth.appId, "pq-app");

  const edToken = await new SignJWT(claims)
    .setProtectedHeader({ alg: "EdDSA", kid: "ed-fixture", typ: "orbit-mcp-delegation+jwt" })
    .sign(ed.privateKey);
  const edAuth = await verifyDirectoryDelegation(edToken, request, mixedJwks);
  assert.deepEqual(edAuth.scopes, ["directories.read", "directories.write"]);

  // Reject every claim violation on ML-DSA-65 tokens.
  for (const update of [
    { iss: "https://evil.example" }, { aud: "https://chatgpt.orbitsearch.com" },
    { exp: now - 1 }, { exp: now + 3600 }, { iat: now + 10 }, { iat: now - 31, exp: now + 5 },
    { nbf: now + 10 }, { scopes: ["admin"] }, { scopes: [] },
    { user_expires_at: Date.now() - 1 }, { user_token: "" }, { app_id: "" }
  ]) {
    await assert.rejects(verifyDirectoryDelegation(signCompactMlDsa65(mldsa.privateKey, { ...claims, ...update }), request, mixedJwks));
  }

  // Reject every request-binding mismatch on ML-DSA-65 tokens.
  for (const update of [{ apiKey: "sk_orb_other" }, { method: "DELETE" }, { body: Buffer.from("tampered") }, { sessionId: "other-session" }]) {
    await assert.rejects(verifyDirectoryDelegation(pqToken, { ...request, ...update }, mixedJwks));
  }

  // Reject wrong typ, crit extension, b64:false, alg:none, HS256 confusion, key-type confusion, and signature forgery.
  await assert.rejects(verifyDirectoryDelegation(signCompactMlDsa65(mldsa.privateKey, claims, { typ: "at+jwt" }), request, mixedJwks));
  await assert.rejects(verifyDirectoryDelegation(signCompactMlDsa65(mldsa.privateKey, claims, { crit: ["exp"] }), request, mixedJwks));
  await assert.rejects(verifyDirectoryDelegation(signCompactMlDsa65(mldsa.privateKey, claims, { b64: false }), request, mixedJwks));

  const payloadB64 = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const algNoneHeader = Buffer.from(JSON.stringify({ alg: "none", kid: "mldsa-fixture", typ: "orbit-mcp-delegation+jwt" })).toString("base64url");
  await assert.rejects(verifyDirectoryDelegation(`${algNoneHeader}.${payloadB64}.`, request, mixedJwks));
  await assert.rejects(verifyDirectoryDelegation(`${algNoneHeader}.${payloadB64}.AAAA`, request, mixedJwks));

  const hs256Header = Buffer.from(JSON.stringify({ alg: "HS256", kid: "mldsa-fixture", typ: "orbit-mcp-delegation+jwt" })).toString("base64url");
  const hs256Sig = createHmac("sha256", mldsaJwk.pub).update(`${hs256Header}.${payloadB64}`).digest("base64url");
  await assert.rejects(verifyDirectoryDelegation(`${hs256Header}.${payloadB64}.${hs256Sig}`, request, mixedJwks));

  // Cross-algorithm kid confusion: ML-DSA-65 claiming EdDSA kid, and EdDSA claiming ML-DSA-65 kid.
  await assert.rejects(verifyDirectoryDelegation(signCompactMlDsa65(mldsa.privateKey, claims, { kid: "ed-fixture" }), request, mixedJwks));
  const edWrongKid = await new SignJWT(claims)
    .setProtectedHeader({ alg: "EdDSA", kid: "mldsa-fixture", typ: "orbit-mcp-delegation+jwt" })
    .sign(ed.privateKey);
  await assert.rejects(verifyDirectoryDelegation(edWrongKid, request, mixedJwks));

  // Forged signature from a different ML-DSA-65 key or tampered signature bytes.
  const otherMldsa = generateKeyPairSync("ml-dsa-65");
  await assert.rejects(verifyDirectoryDelegation(signCompactMlDsa65(otherMldsa.privateKey, claims), request, mixedJwks));
  const [h, p, s] = pqToken.split(".");
  const tamperedSig = (s[0] === "A" ? "B" : "A") + s.slice(1);
  await assert.rejects(verifyDirectoryDelegation(`${h}.${p}.${tamperedSig}`, request, mixedJwks));
});

test("remote delegation JWKS caches, rotates to new ML-DSA-65 keys after cooldown, and enforces cooldown", {
  skip: !hasMlDsa65 && "ML-DSA-65 requires Node 24+ (OpenSSL 3.5+)"
}, async () => {
  const key1 = generateKeyPairSync("ml-dsa-65");
  const key2 = generateKeyPairSync("ml-dsa-65");
  let activeJwks = { keys: [{ ...key1.publicKey.export({ format: "jwk" }), kid: "k1", use: "sig" }] };
  let fetchCount = 0;

  const server = createServer((_req, res) => {
    fetchCount++;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(activeJwks));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const jwks = createRemoteDelegationJwks(new URL(`http://127.0.0.1:${server.address().port}/.well-known/mcp-delegation-jwks.json`), {
      cacheMaxAge: 30_000,
      cooldownDuration: 50,
      timeoutDuration: 5_000,
    });
    const request = { apiKey: "sk_orb_remote", method: "POST", body: Buffer.from("{}"), sessionId: "s1" };
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: "https://api.orbitsearch.com/mcp-auth", aud: "https://orbit-mcp-k7iyipqilq-uc.a.run.app/mcp", iat: now, exp: now + 30,
      api_key_hash: hash(request.apiKey), method: request.method, body_hash: hash(request.body), mcp_session_id: request.sessionId,
      user_token: "synthetic-remote", user_expires_at: Date.now() + 3600000, app_id: "remote-app", scopes: ["directories.read"]
    };

    const t1 = signCompactMlDsa65(key1.privateKey, claims, { kid: "k1" });
    await verifyDirectoryDelegation(t1, request, jwks);
    await verifyDirectoryDelegation(t1, request, jwks);
    assert.equal(fetchCount, 1, "subsequent verifications use the JWKS cache");

    // Unknown kid during cooldown must not hammer the JWKS endpoint.
    const t2 = signCompactMlDsa65(key2.privateKey, claims, { kid: "k2" });
    activeJwks = { keys: [{ ...key2.publicKey.export({ format: "jwk" }), kid: "k2", use: "sig" }] };
    await assert.rejects(verifyDirectoryDelegation(t2, request, jwks));
    assert.equal(fetchCount, 1, "cooldown prevents immediate refetch");

    // After cooldown expires, unknown kid triggers refresh and verifies rotated ML-DSA-65 key.
    await new Promise(resolve => setTimeout(resolve, 60));
    const auth2 = await verifyDirectoryDelegation(t2, request, jwks);
    assert.equal(auth2.appId, "remote-app");
    assert.equal(fetchCount, 2, "unknown kid refreshes JWKS once cooldown elapses");
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("remote delegation JWKS rejects HTTP redirects instead of following them", async () => {
  let targetHit = false;
  const target = createServer((_req, res) => {
    targetHit = true;
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [] }));
  }).listen(0, "127.0.0.1");
  await once(target, "listening");

  const redirector = createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${target.address().port}/evil-jwks.json` }).end();
  }).listen(0, "127.0.0.1");
  await once(redirector, "listening");

  try {
    const jwks = createRemoteDelegationJwks(
      new URL(`http://127.0.0.1:${redirector.address().port}/.well-known/mcp-delegation-jwks.json`)
    );
    await assert.rejects(jwks.getKeys());
    assert.equal(targetHit, false, "JWKS fetch must never follow redirects");
  } finally {
    redirector.closeAllConnections();
    target.closeAllConnections();
    await Promise.all([
      new Promise(resolve => redirector.close(resolve)),
      new Promise(resolve => target.close(resolve)),
    ]);
  }
});
