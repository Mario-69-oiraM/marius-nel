// Run: node --test cloudflare/software/test/
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker, { _resetCertsCache } from "../src/index.js";

const TEAM = "https://example-team.cloudflareaccess.com";
const AUD = "aud-phase-a";

const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

async function keyPair() {
  return crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
}

const good = await keyPair();
const rogue = await keyPair();
const goodJwk = { ...(await crypto.subtle.exportKey("jwk", good.publicKey)), kid: "k1" };

async function jwt(claims = {}, { key = good.privateKey, kid = "k1", alg = "RS256" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = enc({ alg, kid, typ: "JWT" });
  const p = enc({ iss: TEAM, aud: [AUD], email: "friend@example.com", iat: now, nbf: now, exp: now + 3600, ...claims });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${Buffer.from(sig).toString("base64url")}`;
}

function fakeBucket(files) {
  const meta = (key, data) => ({
    key,
    size: data.length,
    uploaded: new Date("2026-12-01T00:00:00Z"),
    httpEtag: `"${key}-etag"`,
    writeHttpMetadata(h) {
      h.set("Content-Type", "application/zip");
    },
  });
  return {
    async list() {
      return { objects: Object.entries(files).map(([k, v]) => meta(k, v)), truncated: false };
    },
    async head(key) {
      return key in files ? meta(key, files[key]) : null;
    },
    async get(key, opts = {}) {
      if (!(key in files)) return null;
      const data = files[key];
      const m = meta(key, data);
      const range = opts.range?.get?.("Range");
      if (range) {
        const [, a, b] = /bytes=(\d+)-(\d+)/.exec(range);
        const slice = data.slice(Number(a), Number(b) + 1);
        return { ...m, range: { offset: Number(a), length: slice.length }, body: new Blob([slice]).stream() };
      }
      return { ...m, body: new Blob([data]).stream() };
    },
  };
}

let certFetches = 0;
beforeEach(() => {
  _resetCertsCache();
  certFetches = 0;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), `${TEAM}/cdn-cgi/access/certs`);
    certFetches++;
    return new Response(JSON.stringify({ keys: [goodJwk] }));
  };
});

const env = (over = {}) => ({
  TEAM_DOMAIN: TEAM,
  POLICY_AUD: `other-aud, ${AUD}`,
  BUCKET: fakeBucket({ "app-1.2.zip": "0123456789", "<script>.zip": "x" }),
  ...over,
});

async function call(path, { token, method = "GET", headers = {}, e = env() } = {}) {
  const h = new Headers(headers);
  if (token) h.set("Cf-Access-Jwt-Assertion", token);
  return worker.fetch(new Request(`https://software.example.workers.dev${path}`, { method, headers: h }), e);
}

test("no token is refused", async () => {
  assert.equal((await call("/software/")).status, 403);
});

test("valid token lists files, escaped, with signed-in email", async () => {
  const res = await call("/software/", { token: await jwt() });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  const html = await res.text();
  assert.match(html, /href="\/software\/app-1\.2\.zip"/);
  assert.match(html, /&lt;script&gt;\.zip/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /friend@example\.com/);
});

test("fails closed when not configured", async () => {
  const token = await jwt();
  assert.equal((await call("/software/", { token, e: env({ TEAM_DOMAIN: "" }) })).status, 403);
  assert.equal((await call("/software/", { token, e: env({ POLICY_AUD: " " }) })).status, 403);
  assert.equal(certFetches, 0);
});

test("rejects wrong audience, issuer, expiry, signature, alg, missing email", async () => {
  const now = Math.floor(Date.now() / 1000);
  const bad = [
    await jwt({ aud: ["someone-elses-app"] }),
    await jwt({ iss: "https://evil.cloudflareaccess.com" }),
    await jwt({ exp: now - 3600 }),
    await jwt({ nbf: now + 3600 }),
    await jwt({ email: "" }),
    await jwt({}, { key: rogue.privateKey }),
    await jwt({}, { kid: "unknown" }),
    await jwt({}, { alg: "HS256" }),
    "not.a.jwt",
    "garbage",
  ];
  for (const token of bad) {
    assert.equal((await call("/software/", { token })).status, 403, token.slice(0, 40));
  }
});

test("certs are cached across requests", async () => {
  const token = await jwt();
  await call("/software/", { token });
  await call("/software/", { token });
  assert.equal(certFetches, 1);
});

test("download is an attachment with length", async () => {
  const res = await call("/software/app-1.2.zip", { token: await jwt() });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Disposition"), "attachment; filename*=UTF-8''app-1.2.zip");
  assert.equal(res.headers.get("Content-Length"), "10");
  assert.equal(await res.text(), "0123456789");
});

test("range request returns 206", async () => {
  const res = await call("/software/app-1.2.zip", { token: await jwt(), headers: { Range: "bytes=2-5" } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("Content-Range"), "bytes 2-5/10");
  assert.equal(await res.text(), "2345");
});

test("HEAD, 404, redirects, method", async () => {
  const token = await jwt();
  const head = await call("/software/app-1.2.zip", { token, method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("Content-Length"), "10");
  assert.equal((await call("/software/missing.zip", { token })).status, 404);
  assert.equal((await call("/elsewhere", { token })).status, 404);
  assert.equal((await call("/software/%E0%A4%A", { token })).status, 400);
  for (const p of ["/", "/software"]) {
    const r = await call(p, { token });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("Location"), "https://software.example.workers.dev/software/");
  }
  assert.equal((await call("/software/", { token, method: "POST" })).status, 405);
});
