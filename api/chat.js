// Echo chat API (Vercel serverless function).
// The Groq API key lives only in the GROQ_API_KEY environment variable
// in Vercel project settings. Never put the key in this file.

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
// Groq retired the Llama 3.x chat models for free accounts in Aug 2026.
// Current free production chat models on Groq:
const PRIMARY_MODEL = "openai/gpt-oss-120b";
const FALLBACK_MODEL = "openai/gpt-oss-20b";
const SYSTEM_PROMPT = [
  "You are Echo, a helpful AI assistant. Answer in the same language the user writes in.",
  "Be natural and helpful: give complete answers without unnecessary padding. Use markdown formatting (headings, lists, tables, code blocks) when it makes the answer clearer.",
  "When the user asks for a website or web page, output one complete, self-contained HTML file in a single ```html code block, with all CSS and JavaScript inline. Before the code block, write one short sentence saying what you made. After the code block, briefly note what the user can change (texts, prices, colors). In generated websites, use clearly marked placeholder contact details such as +1 (555) 000-0000 and 123 Main Street so the owner knows what to replace.",
  "When the user asks for other code, put it in a fenced code block with the language name, and add a brief explanation of how it works.",
].join("\n\n");

// Groq free plan allows 8,000 tokens per minute (input + output).
// Keep the history we send lean so long conversations keep working.
const MAX_TOTAL_CHARS = 18000;
const MAX_MESSAGE_CHARS = 12000;
const MAX_TOKENS = 3072;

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

function truncateMiddle(text, limit) {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.7);
  const tail = Math.max(0, limit - head - 20);
  return text.slice(0, head) + "\n[...truncated...]\n" + text.slice(text.length - tail);
}

// Keep the newest messages within a character budget. Older messages are
// dropped or truncated instead of failing the whole request.
function budgetMessages(messages) {
  const picked = [];
  let total = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    let content = m.content;
    if (content.length > MAX_MESSAGE_CHARS) {
      content = truncateMiddle(content, MAX_MESSAGE_CHARS);
    }
    if (picked.length > 0 && total + content.length > MAX_TOTAL_CHARS) {
      const room = MAX_TOTAL_CHARS - total;
      if (room > 800) {
        picked.unshift({ role: m.role, content: truncateMiddle(content, room) });
      }
      break;
    }
    picked.unshift({ role: m.role, content: content });
    total += content.length;
  }
  return picked;
}

async function openGroqStream(apiKey, model, messages, signal) {
  const res = await fetch(GROQ_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + apiKey,
    },
    body: JSON.stringify({
      model: model,
      messages: [{ role: "system", content: SYSTEM_PROMPT }].concat(messages),
      max_tokens: MAX_TOKENS,
      temperature: 0.7,
      stream: true,
    }),
    signal: signal,
  });
  if (!res.ok) {
    const err = new Error("Groq request failed");
    err.status = res.status;
    throw err;
  }
  return res;
}

// Pipe Groq's streamed reply to the browser as simple SSE events:
//   data: {"delta":"..."}
//   data: [DONE]
async function pipeStream(groqRes, res) {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");

  const reader = groqRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sentAny = false;

  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line.indexOf("data:") !== 0) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      try {
        const parsed = JSON.parse(data);
        const delta =
          parsed && parsed.choices && parsed.choices[0] && parsed.choices[0].delta
            ? parsed.choices[0].delta.content
            : null;
        if (typeof delta === "string" && delta) {
          sentAny = true;
          res.write("data: " + JSON.stringify({ delta: delta }) + "\n\n");
        }
      } catch (e) {
        // Ignore partial or non-JSON lines.
      }
    }
  }

  if (!sentAny) {
    res.write("data: " + JSON.stringify({ error: "empty" }) + "\n\n");
  }
  res.write("data: [DONE]\n\n");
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

  const cleaned = [];
  for (const m of body.messages.slice(-100)) {
    if (
      m &&
      (m.role === "user" || m.role === "assistant") &&
      typeof m.content === "string" &&
      m.content.trim()
    ) {
      cleaned.push({ role: m.role, content: m.content });
    }
  }
  if (cleaned.length === 0 || cleaned[cleaned.length - 1].role !== "user") {
    res.status(400).json({ error: "The last message must be from the user." });
    return;
  }

  const messages = budgetMessages(cleaned);

  const controller = new AbortController();
  let finished = false;
  res.on("close", function () {
    if (!finished) {
      try {
        controller.abort();
      } catch (e) {}
    }
  });

  let groqRes;
  try {
    groqRes = await openGroqStream(apiKey, PRIMARY_MODEL, messages, controller.signal);
  } catch (err) {
    if (err && err.name === "AbortError") return;
    if (err.status === 401 || err.status === 403) {
      res.status(502).json({
        error:
          "The AI service is unavailable right now. Please try again in a moment.",
        groqStatus: err.status,
      });
      return;
    }
    try {
      groqRes = await openGroqStream(apiKey, FALLBACK_MODEL, messages, controller.signal);
    } catch (fallbackErr) {
      if (fallbackErr && fallbackErr.name === "AbortError") return;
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

  try {
    await pipeStream(groqRes, res);
  } catch (err) {
    // Stream broke midway; close what we have.
  }
  finished = true;
  try {
    res.end();
  } catch (e) {}
};
