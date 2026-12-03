// Code Chat relay: stores room messages in Vercel Blob and serves them
// to anyone who knows the room code. Same-origin HTTPS polling, so it
// works on phones and networks that block WebSockets.

const BLOB_API = "https://blob.vercel-storage.com";
const MAX_MESSAGES = 100;
const MAX_TEXT = 500;
const MAX_NAME = 24;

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
  return "rooms/" + room + ".json";
}

async function readRoom(room, token) {
  const listRes = await fetch(
    BLOB_API + "/?prefix=" + encodeURIComponent(roomPath(room)) + "&limit=1",
    { headers: { Authorization: "Bearer " + token } }
  );
  if (!listRes.ok) return { messages: [] };
  const list = await listRes.json();
  const blob = list && list.blobs && list.blobs[0];
  if (!blob) return { messages: [] };
  const res = await fetch(blob.url + "?t=" + Date.now());
  if (!res.ok) return { messages: [] };
  try {
    const data = await res.json();
    return { messages: Array.isArray(data.messages) ? data.messages : [] };
  } catch (e) {
    return { messages: [] };
  }
}

async function writeRoom(room, data, token) {
  const res = await fetch(BLOB_API + "/" + roomPath(room), {
    method: "PUT",
    headers: {
      Authorization: "Bearer " + token,
      "x-add-random-suffix": "0",
      "x-content-type": "application/json",
      "x-cache-control-max-age": "0",
    },
    body: JSON.stringify(data),
  });
  return res.ok;
}

module.exports = async function handler(req, res) {
  setCors(req, res);
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) {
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
    const data = await readRoom(room, token);
    const messages = data.messages.filter(function (m) {
      return m.ts > since;
    });
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ room: room, messages: messages.slice(-50) });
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
    const data = await readRoom(room, token);
    const message = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      type: type,
      name: name,
      text: text,
      ts: Date.now(),
    };
    data.messages.push(message);
    if (data.messages.length > MAX_MESSAGES) {
      data.messages = data.messages.slice(-MAX_MESSAGES);
    }
    const ok = await writeRoom(room, data, token);
    if (!ok) {
      res.status(502).json({ error: "Could not save the message." });
      return;
    }
    res.status(200).json({ ok: true, message: message });
    return;
  }

  res.status(405).json({ error: "Method not allowed." });
};
