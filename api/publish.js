// Echo publish API (Vercel serverless function).
// Stores published HTML pages in Vercel Blob storage.
//   POST   { html, title? }            -> create a page, returns { id, url, token }
//   POST   { html, id, token, title? } -> update an existing page
//   DELETE { id, token }               -> delete a page
// The token is returned once at creation; only its SHA-256 hash is stored.

const crypto = require("crypto");

const BLOB_API = "https://blob.vercel-storage.com";
const MAX_HTML_CHARS = 300000;

const createLog = new Map(); // ip -> [timestamps], best-effort rate limit

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (origin === "https://getyoursite01-lang.github.io") return true;
  try {
    const host = new URL(origin).hostname;
    return host.endsWith(".vercel.app") || host === "localhost";
  } catch (e) {
    return false;
  }
}

function setCors(req, res) {
  const origin = req.headers.origin || "";
  res.setHeader("Vary", "Origin");
  if (isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
}

function blobToken() {
  return process.env.BLOB_READ_WRITE_TOKEN || "";
}

function blobHeaders(extra) {
  return Object.assign(
    {
      Authorization: "Bearer " + blobToken(),
      "x-api-version": "7",
    },
    extra || {}
  );
}

async function blobPut(pathname, body, contentType) {
  const res = await fetch(BLOB_API + "/" + pathname, {
    method: "PUT",
    headers: blobHeaders({
      "x-content-type": contentType,
      "x-add-random-suffix": "0",
      "x-allow-overwrite": "1",
      "x-cache-control-max-age": "60",
    }),
    body: body,
  });
  if (!res.ok) {
    throw new Error("Blob put failed with status " + res.status);
  }
  return res.json();
}

async function blobFind(pathname) {
  const res = await fetch(
    BLOB_API + "?prefix=" + encodeURIComponent(pathname),
    { headers: blobHeaders() }
  );
  if (!res.ok) throw new Error("Blob list failed with status " + res.status);
  const data = await res.json();
  const blobs = (data && data.blobs) || [];
  for (const b of blobs) {
    if (b.pathname === pathname) return b;
  }
  return null;
}

async function blobGetJson(pathname) {
  const blob = await blobFind(pathname);
  if (!blob) return null;
  const res = await fetch(blob.url + "?v=" + Date.now());
  if (!res.ok) return null;
  try {
    return await res.json();
  } catch (e) {
    return null;
  }
}

async function blobDelete(urls) {
  if (!urls.length) return;
  await fetch(BLOB_API + "/delete", {
    method: "POST",
    headers: blobHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ urls: urls }),
  });
}

function randomId() {
  return crypto.randomBytes(6).toString("base64url").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8) || "page";
}

function randomToken() {
  return crypto.randomBytes(24).toString("base64url");
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function rateLimited(ip) {
  const now = Date.now();
  const hourAgo = now - 3600000;
  const list = (createLog.get(ip) || []).filter(function (t) { return t > hourAgo; });
  if (list.length >= 20) {
    createLog.set(ip, list);
    return true;
  }
  list.push(now);
  createLog.set(ip, list);
  return false;
}

function publicUrl(req, id) {
  const host = req.headers["x-forwarded-host"] || req.headers.host || "echo-lilac-iota.vercel.app";
  const proto = req.headers["x-forwarded-proto"] || "https";
  return proto + "://" + host + "/p/" + id;
}

module.exports = async function handler(req, res) {
  setCors(req, res);

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  if (!blobToken()) {
    res.status(500).json({ error: "Publishing is not configured yet (storage missing)." });
    return;
  }

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch (e) {
      res.status(400).json({ error: "Invalid JSON body." });
      return;
    }
  }
  body = body || {};

  try {
    if (req.method === "DELETE") {
      const id = String(body.id || "");
      const token = String(body.token || "");
      if (!/^[a-z0-9]{4,16}$/.test(id) || !token) {
        res.status(400).json({ error: "Missing page id or token." });
        return;
      }
      const meta = await blobGetJson("pages/" + id + ".json");
      if (!meta || meta.tokenHash !== hashToken(token)) {
        res.status(403).json({ error: "Wrong token for this page." });
        return;
      }
      const urls = [];
      const htmlBlob = await blobFind("pages/" + id + ".html");
      const metaBlob = await blobFind("pages/" + id + ".json");
      if (htmlBlob) urls.push(htmlBlob.url);
      if (metaBlob) urls.push(metaBlob.url);
      await blobDelete(urls);
      res.status(200).json({ ok: true });
      return;
    }

    if (req.method !== "POST") {
      res.status(405).json({ error: "Method not allowed." });
      return;
    }

    const html = typeof body.html === "string" ? body.html : "";
    if (html.length < 40 || html.length > MAX_HTML_CHARS) {
      res.status(400).json({ error: "The page HTML is empty or too large." });
      return;
    }
    const head = html.slice(0, 500).toLowerCase();
    if (head.indexOf("<html") === -1 && head.indexOf("<!doctype") === -1) {
      res.status(400).json({ error: "Only complete HTML pages can be published." });
      return;
    }
    const title = String(body.title || "").slice(0, 120);

    const id = String(body.id || "");
    const token = String(body.token || "");

    if (id && token) {
      if (!/^[a-z0-9]{4,16}$/.test(id)) {
        res.status(400).json({ error: "Invalid page id." });
        return;
      }
      const meta = await blobGetJson("pages/" + id + ".json");
      if (!meta || meta.tokenHash !== hashToken(token)) {
        res.status(403).json({ error: "Wrong token for this page." });
        return;
      }
      await blobPut("pages/" + id + ".html", html, "text/html; charset=utf-8");
      meta.updatedAt = new Date().toISOString();
      if (title) meta.title = title;
      await blobPut("pages/" + id + ".json", JSON.stringify(meta), "application/json");
      res.status(200).json({ ok: true, id: id, url: publicUrl(req, id) });
      return;
    }

    const ip =
      String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
      req.socket.remoteAddress ||
      "unknown";
    if (rateLimited(ip)) {
      res.status(429).json({ error: "Too many pages published from this address. Try again later." });
      return;
    }

    let newId = randomId();
    for (let attempt = 0; attempt < 5; attempt++) {
      const existing = await blobFind("pages/" + newId + ".json");
      if (!existing) break;
      newId = randomId();
    }
    const newToken = randomToken();
    const meta = {
      tokenHash: hashToken(newToken),
      title: title,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await blobPut("pages/" + newId + ".html", html, "text/html; charset=utf-8");
    await blobPut("pages/" + newId + ".json", JSON.stringify(meta), "application/json");
    res.status(200).json({ ok: true, id: newId, url: publicUrl(req, newId), token: newToken });
  } catch (err) {
    res.status(502).json({ error: "Publishing failed. Please try again in a moment." });
  }
};
