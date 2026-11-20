const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const PRIMARY_MODEL = "llama-3.3-70b-versatile";
const FALLBACK_MODEL = "llama-3.1-8b-instant";
const SYSTEM_PROMPT = "You are a helpful AI assistant. Answer concisely and in the same language the user writes in. If asked who you are, say you are a free AI chat powered by Llama.";
const MAX_MESSAGES = 20;
const MAX_CHARS = 2000;
const ALLOWED_ORIGIN = "https://getyoursite01-lang.github.io";

function jsonResponse(status, obj, origin) {
  const headers = { "Content-Type": "application/json", Vary: "Origin" };
  if (origin === ALLOWED_ORIGIN) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return new Response(JSON.stringify(obj), { status, headers });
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
      max_tokens: 1024,
      temperature: 0.7,
    }),
  });
  const data = await res.json().catch(function () { return {}; });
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

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      const headers = { Vary: "Origin" };
      if (origin === ALLOWED_ORIGIN) {
        headers["Access-Control-Allow-Origin"] = origin;
        headers["Access-Control-Allow-Methods"] = "POST";
        headers["Access-Control-Allow-Headers"] = "Content-Type";
      }
      return new Response(null, { status: 204, headers });
    }

    if (request.method !== "POST") {
      return jsonResponse(405, { error: "Method not allowed. Use POST." }, origin);
    }

    const apiKey = env.GROQ_API_KEY;
    if (!apiKey) {
      return jsonResponse(
        500,
        { error: "Server is not configured yet. The site owner needs to set the GROQ_API_KEY secret." },
        origin
      );
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return jsonResponse(400, { error: "Invalid JSON body." }, origin);
    }

    if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
      return jsonResponse(400, { error: "Send a messages array with at least one message." }, origin);
    }
    if (body.messages.length > MAX_MESSAGES) {
      return jsonResponse(400, { error: "Too many messages. Send at most " + MAX_MESSAGES + " messages." }, origin);
    }

    const messages = [];
    for (const m of body.messages) {
      if (
        !m ||
        (m.role !== "user" && m.role !== "assistant") ||
        typeof m.content !== "string"
      ) {
        return jsonResponse(400, { error: "Each message needs a role (user or assistant) and text content." }, origin);
      }
      if (m.content.length > MAX_CHARS) {
        return jsonResponse(400, { error: "Each message must be at most " + MAX_CHARS + " characters." }, origin);
      }
      messages.push({ role: m.role, content: m.content });
    }

    try {
      const reply = await callGroq(apiKey, PRIMARY_MODEL, messages);
      return jsonResponse(200, { reply: reply }, origin);
    } catch (err) {
      if (err.status === 429) {
        try {
          const reply = await callGroq(apiKey, FALLBACK_MODEL, messages);
          return jsonResponse(200, { reply: reply }, origin);
        } catch (fallbackErr) {
          return jsonResponse(429, {
            error: "The free chat is busy right now (daily limit reached). Please try again later.",
          }, origin);
        }
      }
      return jsonResponse(502, {
        error: "The AI service is unavailable right now. Please try again in a moment.",
      }, origin);
    }
  },
};
