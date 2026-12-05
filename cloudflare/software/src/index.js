// Private downloads at /software, behind Cloudflare Access.
//
// Files live in a private R2 bucket (binding BUCKET). Cloudflare Access sits in
// front of this Worker and decides who may sign in. The Worker does not trust
// that on its own: every request must carry a valid Access JWT for one of the
// configured applications, or it gets a 403. If TEAM_DOMAIN or POLICY_AUD is
// not set, nothing is served — misconfiguration fails closed, not open.
//
// See docs/deploy-runbook.md, "Private downloads at /software".

const PREFIX = "/software";
const CERTS_TTL_MS = 60 * 60 * 1000;
const CLOCK_SKEW_S = 60;

const BASE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export default {
  async fetch(request, env) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return text(405, "Method not allowed", { Allow: "GET, HEAD" });
    }

    const identity = await verifyAccess(request, env);
    if (!identity) return text(403, "Forbidden");

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/" || path === PREFIX) {
      return redirect(new URL(`${PREFIX}/`, url));
    }
    if (!path.startsWith(`${PREFIX}/`)) return text(404, "Not found");

    let key;
    try {
      key = decodeURIComponent(path.slice(PREFIX.length + 1));
    } catch {
      return text(400, "Bad request");
    }

    if (key === "") return listing(env, identity, request.method);
    if (key.endsWith("/")) return text(404, "Not found");
    return download(env, key, request);
  },
};

// ---------------------------------------------------------------- Access JWT

let certsCache = { url: "", fetchedAt: 0, keys: new Map() };

export function _resetCertsCache() {
  certsCache = { url: "", fetchedAt: 0, keys: new Map() };
}

async function verifyAccess(request, env) {
  const teamDomain = (env.TEAM_DOMAIN || "").trim().replace(/\/+$/, "");
  const audiences = (env.POLICY_AUD || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!teamDomain.startsWith("https://") || audiences.length === 0) {
    console.error("software: TEAM_DOMAIN or POLICY_AUD not configured — refusing all requests");
    return null;
  }

  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return null;

  const parts = token.split(".");
  if (parts.length !== 3) return null;

  let header, claims;
  try {
    header = JSON.parse(b64urlText(parts[0]));
    claims = JSON.parse(b64urlText(parts[1]));
  } catch {
    return null;
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string") return null;

  const key = await signingKey(teamDomain, header.kid);
  if (!key) return null;

  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64urlBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
  );
  if (!ok) return null;

  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== teamDomain) return null;
  if (!aud.some((a) => audiences.includes(a))) return null;
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_S < now) return null;
  if (typeof claims.nbf === "number" && claims.nbf - CLOCK_SKEW_S > now) return null;
  if (typeof claims.email !== "string" || claims.email === "") return null;

  return { email: claims.email };
}

async function signingKey(teamDomain, kid) {
  const certsUrl = `${teamDomain}/cdn-cgi/access/certs`;
  const fresh = certsCache.url === certsUrl && Date.now() - certsCache.fetchedAt < CERTS_TTL_MS;
  if (fresh && certsCache.keys.has(kid)) return certsCache.keys.get(kid);

  // Unknown kid or stale cache: refetch once (Access rotates its keys).
  try {
    const res = await fetch(certsUrl);
    if (!res.ok) return null;
    const { keys = [] } = await res.json();
    const map = new Map();
    for (const jwk of keys) {
      if (jwk.kty !== "RSA" || typeof jwk.kid !== "string") continue;
      map.set(
        jwk.kid,
        await crypto.subtle.importKey(
          "jwk",
          { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
          { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
          false,
          ["verify"],
        ),
      );
    }
    certsCache = { url: certsUrl, fetchedAt: Date.now(), keys: map };
    return map.get(kid) || null;
  } catch (err) {
    console.error("software: could not load Access certs", err);
    return null;
  }
}

function b64urlBytes(s) {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlText(s) {
  return new TextDecoder().decode(b64urlBytes(s));
}

// ---------------------------------------------------------------- listing

async function listing(env, identity, method) {
  const objects = [];
  let cursor;
  do {
    const page = await env.BUCKET.list({ cursor, limit: 1000 });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  objects.sort((a, b) => a.key.localeCompare(b.key));

  const rows = objects
    .map((o) => {
      const href = `${PREFIX}/${o.key.split("/").map(encodeURIComponent).join("/")}`;
      const date = o.uploaded ? new Date(o.uploaded).toISOString().slice(0, 10) : "";
      return `<tr><td><a href="${esc(href)}">${esc(o.key)}</a></td><td class="n">${esc(size(o.size))}</td><td class="n">${esc(date)}</td></tr>`;
    })
    .join("\n");

  const body = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Software — Marius Nel</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 52rem; margin: 3rem auto; padding: 0 1.25rem; line-height: 1.5; }
  header { display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; flex-wrap: wrap; }
  h1 { margin: 0; font-size: 1.6rem; }
  .who { font-size: .9rem; opacity: .75; }
  table { width: 100%; border-collapse: collapse; margin-top: 1.5rem; }
  th, td { text-align: left; padding: .5rem .25rem; border-bottom: 1px solid color-mix(in srgb, currentColor 15%, transparent); }
  th { font-size: .8rem; text-transform: uppercase; letter-spacing: .04em; opacity: .7; }
  .n { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .empty { margin-top: 1.5rem; opacity: .75; }
</style>
</head>
<body>
<header>
  <h1>Software</h1>
  <span class="who">Signed in as ${esc(identity.email)} · <a href="/cdn-cgi/access/logout">Sign out</a></span>
</header>
${
  objects.length
    ? `<table>\n<thead><tr><th>File</th><th class="n">Size</th><th class="n">Uploaded</th></tr></thead>\n<tbody>\n${rows}\n</tbody>\n</table>`
    : `<p class="empty">No files yet.</p>`
}
</body>
</html>
`;

  return new Response(method === "HEAD" ? null : body, {
    headers: {
      ...BASE_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}

// ---------------------------------------------------------------- download

async function download(env, key, request) {
  const obj =
    request.method === "HEAD"
      ? await env.BUCKET.head(key)
      : await env.BUCKET.get(key, { range: request.headers, onlyIf: request.headers });
  if (!obj) return text(404, "Not found");

  const headers = new Headers(BASE_HEADERS);
  obj.writeHttpMetadata(headers);
  headers.set("ETag", obj.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  const name = key.split("/").pop();
  headers.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/octet-stream");

  if (request.method === "HEAD") {
    headers.set("Content-Length", String(obj.size));
    return new Response(null, { headers });
  }

  // A failed precondition returns the object's metadata without a body.
  if (!("body" in obj) || obj.body == null) {
    const status = request.headers.has("If-None-Match") || request.headers.has("If-Modified-Since") ? 304 : 412;
    return new Response(null, { status, headers });
  }

  if (request.headers.has("Range") && obj.range) {
    const r = obj.range;
    const offset = "suffix" in r ? obj.size - r.suffix : r.offset ?? 0;
    const length = "suffix" in r ? r.suffix : r.length ?? obj.size - offset;
    headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set("Content-Length", String(length));
    return new Response(obj.body, { status: 206, headers });
  }

  headers.set("Content-Length", String(obj.size));
  return new Response(obj.body, { headers });
}

// ---------------------------------------------------------------- helpers

function text(status, message, extra = {}) {
  return new Response(`${message}\n`, {
    status,
    headers: { ...BASE_HEADERS, "Content-Type": "text/plain; charset=utf-8", ...extra },
  });
}

function redirect(location) {
  return new Response(null, { status: 302, headers: { ...BASE_HEADERS, Location: location.toString() } });
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function size(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}
