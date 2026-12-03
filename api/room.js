// Code Chat relay: stores room messages in the echo GitHub repository
// under data/rooms/ (GitHub Contents API) and serves them to anyone who
// knows the room code. Same-origin HTTPS polling, so it works on phones
// and networks that block WebSockets. Reads use ETag conditional requests
// when a warm instance has a cached copy, so polling stays cheap.

const MAX_MESSAGES = 100;
const MAX_TEXT = 500;
const MAX_NAME = 24;
const GH_REPO = process.env.GITHUB_REPO || "getyoursite01-lang/echo";
const GH_BRANCH = process.env.GITHUB_BRANCH || "main";

const roomCache = new Map(); // room -> { etag, messages }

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
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
}

function validRoom(room) {
  return typeof room === "string" && /^[A-Z0-9]{4,12}$/.test(room);
}

function roomPath(room) {
  return "data/rooms/" + room + ".json";
}

function ghHeaders(extra) {
  return Object.assign(
    {
      Authorization: "Bearer " + (process.env.GITHUB_TOKEN || ""),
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

// Returns { sha, messages } or null when the room file does not exist yet.
async function ghGetRoom(room) {
  const cached = roomCache.get(room);
  const headers = ghHeaders();
  if (cached && cached.etag) headers["If-None-Match"] = cached.etag;
  const res = await fetch(ghContentsUrl(roomPath(room)) + "?ref=" + encodeURIComponent(GH_BRANCH), {
    headers: headers,
  });
  if (res.status === 304 && cached) {
    return { sha: cached.sha, messages: cached.messages };
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("GitHub get failed with status " + res.status);
  const data = await res.json();
  const text = Buffer.from(String(data.content || "").replace(/\n/g, ""), "base64").toString("utf8");
  let messages = [];
  try {
    const parsed = JSON.parse(text);
    messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  } catch (e) {
    messages = [];
  }
  roomCache.set(room, { etag: res.headers.get("etag") || "", sha: data.sha, messages: messages });
  return { sha: data.sha, messages: messages };
}

async function ghPutRoom(room, messages, sha) {
  const payload = {
    message: "Echo relay: room " + room,
    content: Buffer.from(JSON.stringify({ messages: messages }), "utf8").toString("base64"),
    branch: GH_BRANCH,
  };
  if (sha) payload.sha = sha;
  const res = await fetch(ghContentsUrl(roomPath(room)), {
    method: "PUT",
    headers: ghHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
  return res.status;
}

// Appends one message with read-modify-write retries on sha conflicts.
async function appendMessage(room, message) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await ghGetRoom(room).catch(function () {
      return null;
    });
    const messages = cur ? cur.messages.slice() : [];
    messages.push(message);
    const trimmed = messages.length > MAX_MESSAGES ? messages.slice(-MAX_MESSAGES) : messages;
    const status = await ghPutRoom(room, trimmed, cur ? cur.sha : null);
    if (status >= 200 && status < 300) {
      roomCache.set(room, { etag: "", sha: "", messages: trimmed });
      return true;
    }
    if (status !== 409 && status !== 422) return false;
    roomCache.delete(room);
  }
  return false;
}

module.exports = async function handler(req, res) {
  setCors(req, res);
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  if (!process.env.GITHUB_TOKEN) {
    res.status(500).json({ error: "Chat storage is not configured." });
    return;
  }

  if (req.method === "GET") {
    const room = String(req.query.room || "").toUpperCase();
    const since = Number(req.query.since || 0) || 0;
    if (!validRoom(room)) {
      res.status(400).json({ error: "Invalid room code." });
      return;
    }
    let messages = [];
    try {
      const data = await ghGetRoom(room);
      messages = data ? data.messages : [];
    } catch (e) {
      messages = [];
    }
    const fresh = messages.filter(function (m) {
      return m.ts > since;
    });
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ room: room, messages: fresh.slice(-50) });
    return;
  }

  if (req.method === "POST") {
    let body = req.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch (e) {
        body = {};
      }
    }
    body = body || {};
    const room = String(body.room || "").toUpperCase();
    const name = String(body.name || "Guest").trim().slice(0, MAX_NAME) || "Guest";
    const text = String(body.text || "").trim().slice(0, MAX_TEXT);
    const type = body.type === "join" || body.type === "leave" ? body.type : "msg";
    if (!validRoom(room)) {
      res.status(400).json({ error: "Invalid room code." });
      return;
    }
    if (type === "msg" && !text) {
      res.status(400).json({ error: "Message text is required." });
      return;
    }
    const message = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      type: type,
      name: name,
      text: text,
      ts: Date.now(),
    };
    let ok = false;
    try {
      ok = await appendMessage(room, message);
    } catch (e) {
      ok = false;
    }
    if (!ok) {
      res.status(502).json({ error: "Could not save the message." });
      return;
    }
    res.status(200).json({ ok: true, message: message });
    return;
  }

  res.status(405).json({ error: "Method not allowed." });
};
