// Echo chat API (Vercel serverless function).
// The Groq API key lives only in the GROQ_API_KEY environment variable
// in Vercel project settings. Never put the key in this file.

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
// Groq retired the Llama 3.x chat models for free accounts in Aug 2026.
// Current free production chat models on Groq:
const PRIMARY_MODEL = "openai/gpt-oss-120b";
const FALLBACK_MODEL = "openai/gpt-oss-20b";
const SYSTEM_PROMPT =
  "You are Echo, a helpful AI assistant. Answer concisely and in the same language the user writes in. If asked who you are, say you are Echo, a free AI chat.";
const MAX_MESSAGES = 20;
const MAX_CHARS = 2000;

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
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }
}

async function callGroq(apiKey, model, messages) {
  const res = await fetch(GROQ_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + apiKey,
    },
    body: JSON.stringify({
      model: model,
      messages: [{ role: "system", content: SYSTEM_PROMPT }].concat(messages),
      max_tokens: 2048,
      temperature: 0.7,
    }),
  });
  const data = await res.json().catch(function () {
    return {};
  });
  if (!res.ok) {
    const err = new Error("Groq request failed");
    err.status = res.status;
    throw err;
  }
  const reply =
    data && data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : null;
  if (typeof reply !== "string" || !reply.trim()) {
    throw new Error("Empty reply from model");
  }
  return reply;
}

module.exports = async function handler(req, res) {
  setCors(req, res);

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed. Use POST." });
    return;
  }

  const apiKey = (process.env.GROQ_API_KEY || "")
    .trim()
    .replace(/^["']|["']$/g, "");
  if (!apiKey) {
    res.status(500).json({
      error:
        "Server is not configured yet. The site owner needs to set the GROQ_API_KEY environment variable.",
    });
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

  if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
    res
      .status(400)
      .json({ error: "Send a messages array with at least one message." });
    return;
  }
  if (body.messages.length > MAX_MESSAGES) {
    res
      .status(400)
      .json({ error: "Too many messages. Send at most " + MAX_MESSAGES + " messages." });
    return;
  }

  const messages = [];
  for (const m of body.messages) {
    if (
      !m ||
      (m.role !== "user" && m.role !== "assistant") ||
      typeof m.content !== "string"
    ) {
      res.status(400).json({
        error: "Each message needs a role (user or assistant) and text content.",
      });
      return;
    }
    if (m.content.length > MAX_CHARS) {
      res.status(400).json({
        error: "Each message must be at most " + MAX_CHARS + " characters.",
      });
      return;
    }
    messages.push({ role: m.role, content: m.content });
  }

  try {
    const reply = await callGroq(apiKey, PRIMARY_MODEL, messages);
    res.status(200).json({ reply: reply });
  } catch (err) {
    // Fall back to the second model on rate limits, missing models, or
    // upstream failures. Auth errors (401/403) would fail the same way.
    if (err.status === 401 || err.status === 403) {
      res.status(502).json({
        error:
          "The AI service is unavailable right now. Please try again in a moment.",
        groqStatus: err.status,
      });
      return;
    }
    try {
      const reply = await callGroq(apiKey, FALLBACK_MODEL, messages);
      res.status(200).json({ reply: reply });
      return;
    } catch (fallbackErr) {
      if (fallbackErr.status === 429 || err.status === 429) {
        res.status(429).json({
          error:
            "The free chat is busy right now (daily limit reached). Please try again later.",
        });
        return;
      }
      res.status(502).json({
        error:
          "The AI service is unavailable right now. Please try again in a moment.",
        groqStatus: fallbackErr.status || err.status || null,
      });
      return;
    }
  }
};
