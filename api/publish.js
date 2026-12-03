// Echo publish API (Vercel serverless function).
// Stores published HTML pages in the echo GitHub repository under data/pages/
// (GitHub Contents API; token from the GITHUB_TOKEN env var). Replaced the
// Vercel Blob storage on 2026-12-02 after the Blob Hobby operations limit
// blocked the store until 2027-01-01.
//   POST   { html, title? }            -> create a page, returns { id, url, token }
//   POST   { html, id, token, title? } -> update an existing page
//   DELETE { id, token }               -> delete a page
// The token is returned once at creation; only its SHA-256 hash is stored.

const crypto = require("crypto");

const MAX_HTML_CHARS = 300000;
const GH_REPO = process.env.GITHUB_REPO || "getyoursite01-lang/echo";
const GH_BRANCH = process.env.GITHUB_BRANCH || "main";
const DATA_PREFIX = "data/";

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

function ghToken() {
  return process.env.GITHUB_TOKEN || "";
}

function ghHeaders(extra) {
  return Object.assign(
    {
      Authorization: "Bearer " + ghToken(),
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "echo-storage",
    },
    extra || {}
  );
}

function ghContentsUrl(path) {
  return (
    "https://api.github.com/repos/" +
    GH_REPO +
    "/contents/" +
    path.split("/").map(encodeURIComponent).join("/")
  );
}

async function ghGetFile(path) {
  const res = await fetch(ghContentsUrl(path) + "?ref=" + encodeURIComponent(GH_BRANCH), {
    headers: ghHeaders(),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("GitHub get failed with status " + res.status);
  const data = await res.json();
  const text = Buffer.from(String(data.content || "").replace(/\n/g, ""), "base64").toString("utf8");
  return { sha: data.sha, text: text };
}

async function ghPutFile(path, text, message) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const cur = await ghGetFile(path).catch(function () {
      return null;
    });
    const payload = {
      message: message,
      content: Buffer.from(text, "utf8").toString("base64"),
      branch: GH_BRANCH,
    };
    if (cur && cur.sha) payload.sha = cur.sha;
    const res = await fetch(ghContentsUrl(path), {
      method: "PUT",
      headers: ghHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
    });
    if (res.ok) return true;
    if (res.status !== 409 && res.status !== 422) {
      throw new Error("GitHub put failed with status " + res.status);
    }
  }
  throw new Error("GitHub put conflict");
}

async function ghDeleteFile(path, message) {
  const cur = await ghGetFile(path).catch(function () {
    return null;
  });
  if (!cur) return true;
  const res = await fetch(ghContentsUrl(path), {
    method: "DELETE",
    headers: ghHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ message: message, sha: cur.sha, branch: GH_BRANCH }),
  });
  return res.ok || res.status === 404;
}

async function ghReadText(path) {
  try {
    const file = await ghGetFile(path);
    return file ? file.text : null;
  } catch (e) {
    return null;
  }
}

async function ghGetJson(path) {
  const text = await ghReadText(path);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

function pageHtmlPath(id) {
  return DATA_PREFIX + "pages/" + id + ".html";
}

function pageMetaPath(id) {
  return DATA_PREFIX + "pages/" + id + ".json";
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

  if (!ghToken()) {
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
      const meta = await ghGetJson(pageMetaPath(id));
      if (!meta || meta.tokenHash !== hashToken(token)) {
        res.status(403).json({ error: "Wrong token for this page." });
        return;
      }
      await ghDeleteFile(pageHtmlPath(id), "Echo: delete page " + id);
      await ghDeleteFile(pageMetaPath(id), "Echo: delete page meta " + id);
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
      const meta = await ghGetJson(pageMetaPath(id));
      if (!meta || meta.tokenHash !== hashToken(token)) {
        res.status(403).json({ error: "Wrong token for this page." });
        return;
      }
      await ghPutFile(pageHtmlPath(id), html, "Echo: update page " + id);
      meta.updatedAt = new Date().toISOString();
      if (title) meta.title = title;
      await ghPutFile(pageMetaPath(id), JSON.stringify(meta), "Echo: update page meta " + id);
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
      const existing = await ghReadText(pageMetaPath(newId));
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
    await ghPutFile(pageHtmlPath(newId), html, "Echo: publish page " + newId);
    await ghPutFile(pageMetaPath(newId), JSON.stringify(meta), "Echo: publish page meta " + newId);
    res.status(200).json({ ok: true, id: newId, url: publicUrl(req, newId), token: newToken });
  } catch (err) {
    res.status(502).json({ error: "Publishing failed. Please try again in a moment." });
  }
};
