// Echo chat API (Vercel serverless function).
// The Groq API key lives only in the GROQ_API_KEY environment variable
// in Vercel project settings. Never put the key in this file.
//
// Echo is a small agent: it can search the web, read pages, generate
// images, and calculate, using Groq tool calling. Replies stream to
// the browser as SSE events:
//   data: {"status":"Searching the web..."}
//   data: {"delta":"..."}
//   data: [DONE]

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
// Groq retired the Llama 3.x chat models for free accounts in Aug 2026.
// Current free production chat models on Groq:
const PRIMARY_MODEL = "openai/gpt-oss-120b";
const FALLBACK_MODEL = "openai/gpt-oss-20b";

const MAX_TOTAL_CHARS = 18000;
const MAX_MESSAGE_CHARS = 12000;
const MAX_TOKENS = 4096;
const MAX_TOOL_ROUNDS = 3;
const DEADLINE_MS = 42000; // finish well inside the 60s function limit

const TOOLS = [
  {
    type: "function",
    function: {
      name: "web_search",
      description:
        "Search the web for current information. Use for news, prices, local businesses, schedules, recent events, or anything that may have changed. Returns titles, URLs, and snippets.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "The search query" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fetch_url",
      description:
        "Open a web page and read its text. Use to read a specific page found via web_search or given by the user.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "The full URL to open" },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "generate_image",
      description:
        "Generate an image from a text description. Returns an image URL. Include the URL in your reply as markdown image syntax ![description](url).",
      parameters: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description: "Detailed description of the image, in English",
          },
        },
        required: ["prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "calculator",
      description:
        "Calculate a math expression exactly. Supports + - * / % ^ parentheses and sqrt, sin, cos, tan, log, ln, abs, round, floor, ceil, min, max, pi, e.",
      parameters: {
        type: "object",
        properties: {
          expression: { type: "string", description: "The math expression" },
        },
        required: ["expression"],
      },
    },
  },
];

function systemPrompt() {
  const today = new Date().toISOString().slice(0, 10);
  return [
    "You are Echo, a helpful AI assistant. Answer in the same language the user writes in.",
    "Today's date is " + today + " (UTC).",
    "Be natural and helpful: give complete answers without unnecessary padding. Use markdown formatting (headings, lists, tables, code blocks) when it makes the answer clearer.",
    "You have tools: web_search, fetch_url, generate_image, and calculator. Use web_search whenever the answer depends on current or local information (news, prices, businesses, schedules, recent events, product details). After searching, use fetch_url to read the most relevant page when the snippets are not enough. When web_search returns results, base your answer on them and cite the sources with markdown links; never claim you cannot search in real time when the tool returned results. Use generate_image when the user asks for a picture, logo, or illustration, and include the returned image in your reply with markdown image syntax. Use calculator for arithmetic instead of computing in your head, and report the exact number the calculator returns.",
    "Write math in plain text (for example 1234 * 5678 = 6,999,652). Never use LaTeX notation such as \\(...\\), \\[...\\], or $...$.",
    "When the user asks for a website or web page, output one complete, self-contained HTML file in a single ```html code block, with all CSS and JavaScript inline. Always write the website itself (all visible text: headings, menus, buttons, labels, descriptions) in English, even when the request is in another language, unless the user explicitly asks for a different language. Your chat explanation around the code block stays in the user's language. Make every section visible on the page itself: navigation links should scroll to sections, and content must not be hidden behind tabs or accordions unless the user asks for that. Before the code block, write one short sentence saying what you made. After the code block, briefly note what the user can change (texts, prices, colors) and remind them they can press Publish under the code to get a public link, or Update site to refresh an already published page. In generated websites, use clearly marked placeholder contact details such as +1 (555) 000-0000 and 123 Main Street so the owner knows what to replace. If the user asks for real details (for example a real business), search the web for them first.",
    "When the user asks for other code, put it in a fenced code block with the language name, and add a brief explanation of how it works.",
  ].join("\n\n");
}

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

function timeoutSignal(ms) {
  const controller = new AbortController();
  setTimeout(function () {
    try {
      controller.abort();
    } catch (e) {}
  }, ms);
  return controller.signal;
}

function stripTags(html) {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeDdgUrl(href) {
  try {
    const u = new URL(href, "https://duckduckgo.com");
    const uddg = u.searchParams.get("uddg");
    if (uddg) return uddg;
    return u.toString();
  } catch (e) {
    return href;
  }
}

function parseDdg(html) {
  const results = [];
  const seen = new Set();
  // Main HTML endpoint: result__a links with result__snippet nearby.
  const mainRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]*?)(?=<a[^>]+class="result__a"|$)/g;
  let m;
  while ((m = mainRe.exec(html)) !== null && results.length < 6) {
    const url = decodeDdgUrl(m[1]);
    const title = stripTags(m[2]);
    const snipMatch = m[3].match(/class="result__snippet"[^>]*>([\s\S]*?)<\/a>/) || m[3].match(/class="result__snippet"[^>]*>([\s\S]*?)<\/td>/);
    const snippet = snipMatch ? stripTags(snipMatch[1]) : "";
    if (title && url && !seen.has(url)) {
      seen.add(url);
      results.push({ title: title, url: url, snippet: snippet });
    }
  }
  if (results.length) return results;
  // Lite endpoint: plain links with uddg= redirects.
  const liteRe = /<a[^>]+href="([^"]*uddg=[^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  while ((m = liteRe.exec(html)) !== null && results.length < 6) {
    const url = decodeDdgUrl(m[1]);
    const title = stripTags(m[2]);
    if (title && url && !seen.has(url)) {
      seen.add(url);
      results.push({ title: title, url: url, snippet: "" });
    }
  }
  return results;
}

function parseBing(html) {
  const results = [];
  const seen = new Set();
  const re = /<li class="b_algo"[\s\S]*?<h2[^>]*><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = re.exec(html)) !== null && results.length < 6) {
    const url = m[1].replace(/&amp;/g, "&");
    const title = stripTags(m[2]);
    const snippet = stripTags(m[3]);
    if (title && /^https?:\/\//.test(url) && !seen.has(url)) {
      seen.add(url);
      results.push({ title: title, url: url, snippet: snippet });
    }
  }
  return results;
}

const SEARCH_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

async function webSearch(query) {
  const attempts = [
    {
      url: "https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query),
      parse: parseDdg,
    },
    {
      url: "https://www.bing.com/search?q=" + encodeURIComponent(query) + "&setlang=en",
      parse: parseBing,
    },
    {
      url: "https://lite.duckduckgo.com/lite/?q=" + encodeURIComponent(query),
      parse: parseDdg,
    },
  ];
  for (const attempt of attempts) {
    try {
      const res = await fetch(attempt.url, {
        headers: {
          "User-Agent": SEARCH_UA,
          "Accept-Language": "en-US,en;q=0.9",
          Accept: "text/html,application/xhtml+xml",
        },
        signal: timeoutSignal(6000),
      });
      if (!res.ok) continue;
      const html = await res.text();
      const results = attempt.parse(html);
      if (results.length) {
        return (
          "Web search results for \"" + query + "\" (base your answer on these and cite the sources with markdown links):\n\n" +
          results
            .map(function (r, i) {
              return (
                i + 1 + ". " + r.title + "\n" + r.url + (r.snippet ? "\n" + r.snippet : "")
              );
            })
            .join("\n\n")
        ).slice(0, 3500);
      }
    } catch (e) {
      // Try the next search engine.
    }
  }
  return "Search is unavailable right now. Answer from your knowledge and mention that you could not search the web.";
}

function isBlockedHost(host) {
  host = String(host || "").toLowerCase();
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (host.charAt(0) === "[") return true;
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

function htmlToText(html) {
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|header|footer)>/gi, "\n");
  text = stripTags(text);
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

async function readCapped(res, cap) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (out.length < cap) {
    const chunk = await reader.read();
    if (chunk.done) break;
    out += decoder.decode(chunk.value, { stream: true });
  }
  try {
    await reader.cancel();
  } catch (e) {}
  return out;
}

async function fetchUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl || ""));
  } catch (e) {
    return "Invalid URL.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return "Only http and https URLs can be opened.";
  }
  for (let hop = 0; hop < 4; hop++) {
    if (isBlockedHost(url.hostname)) return "That address cannot be opened.";
    let res;
    try {
      res = await fetch(url.toString(), {
        redirect: "manual",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
          "Accept-Language": "en-US,en;q=0.9",
        },
        signal: timeoutSignal(6000),
      });
    } catch (e) {
      return "Could not open that page (network error or timeout).";
    }
    if ([301, 302, 303, 307, 308].indexOf(res.status) !== -1) {
      const loc = res.headers.get("location");
      if (!loc) return "The page redirected without a destination.";
      try {
        url = new URL(loc, url);
      } catch (e) {
        return "The page redirected to an invalid address.";
      }
      continue;
    }
    if (!res.ok) return "The page returned status " + res.status + ".";
    const contentType = res.headers.get("content-type") || "";
    const raw = await readCapped(res, 1500000);
    if (contentType.indexOf("application/json") !== -1) {
      return raw.slice(0, 8000);
    }
    const text = htmlToText(raw);
    if (!text) return "The page had no readable text.";
    return ("Page: " + url.toString() + "\n\n" + text).slice(0, 9000);
  }
  return "Too many redirects.";
}

function generateImage(prompt) {
  const clean = String(prompt || "").trim().slice(0, 500);
  if (!clean) return "No image description was given.";
  const seed = Math.floor(Math.random() * 1000000);
  const url =
    "https://image.pollinations.ai/prompt/" +
    encodeURIComponent(clean) +
    "?width=1024&height=1024&seed=" + seed + "&nologo=true";
  return (
    "Image URL: " + url + "\n" +
    "Include the image in your reply exactly as markdown: ![Generated image](" + url + ")"
  );
}

function calculate(expression) {
  const cleaned = String(expression || "")
    .replace(/\^/g, "**")
    .replace(/,/g, ".");
  const withoutNames = cleaned.replace(
    /\b(sqrt|sin|cos|tan|asin|acos|atan|log|ln|abs|round|floor|ceil|min|max|pi|e)\b/g,
    ""
  );
  if (!/^[0-9+\-*/().%\s*]*$/.test(withoutNames) || !cleaned.trim()) {
    return "The expression contains unsupported characters.";
  }
  try {
    const fn = new Function(
      "sqrt", "sin", "cos", "tan", "asin", "acos", "atan", "log", "ln",
      "abs", "round", "floor", "ceil", "min", "max", "pi", "e",
      "return (" + cleaned + ");"
    );
    const value = fn(
      Math.sqrt, Math.sin, Math.cos, Math.tan, Math.asin, Math.acos, Math.atan,
      Math.log10, Math.log, Math.abs, Math.round, Math.floor, Math.ceil,
      Math.min, Math.max, Math.PI, Math.E
    );
    if (typeof value !== "number" || !isFinite(value)) return "The calculation did not produce a finite number.";
    const rounded = Math.round(value * 1e10) / 1e10;
    return (
      "Result: " + String(expression).trim() + " = " + rounded +
      ". Report this exact number in your reply; do not recompute it."
    );
  } catch (e) {
    return "The expression could not be calculated.";
  }
}

function toolStatus(name, args) {
  if (name === "web_search") return "Searching the web: " + String(args.query || "").slice(0, 80);
  if (name === "fetch_url") {
    try {
      return "Reading " + new URL(String(args.url || "")).hostname;
    } catch (e) {
      return "Reading a web page";
    }
  }
  if (name === "generate_image") return "Generating an image";
  if (name === "calculator") return "Calculating";
  return "Working";
}

async function executeTool(name, args) {
  try {
    if (name === "web_search") return await webSearch(String(args.query || ""));
    if (name === "fetch_url") return await fetchUrl(String(args.url || ""));
    if (name === "generate_image") return generateImage(String(args.prompt || ""));
    if (name === "calculator") return calculate(String(args.expression || ""));
    return "Unknown tool.";
  } catch (e) {
    return "The tool failed: " + (e && e.message ? e.message : "unknown error");
  }
}

function parseArgs(raw) {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (e) {
    return {};
  }
}

// One streaming round against Groq. Forwards content deltas via onDelta
// and returns { content, toolCalls }.
async function runRound(apiKey, model, messages, toolChoice, signal, onDelta) {
  const res = await fetch(GROQ_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + apiKey,
    },
    body: JSON.stringify({
      model: model,
      messages: messages,
      tools: TOOLS,
      tool_choice: toolChoice,
      max_tokens: MAX_TOKENS,
      temperature: 0.7,
      reasoning_effort: "low",
      stream: true,
    }),
    signal: signal,
  });
  if (!res.ok) {
    const err = new Error("Groq request failed");
    err.status = res.status;
    throw err;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  const toolCalls = {};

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
      let parsed;
      try {
        parsed = JSON.parse(data);
      } catch (e) {
        continue;
      }
      const delta =
        parsed && parsed.choices && parsed.choices[0] ? parsed.choices[0].delta : null;
      if (!delta) continue;
      if (typeof delta.content === "string" && delta.content) {
        content += delta.content;
        onDelta(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const index = typeof tc.index === "number" ? tc.index : 0;
          if (!toolCalls[index]) toolCalls[index] = { id: "", name: "", args: "" };
          if (tc.id) toolCalls[index].id = tc.id;
          if (tc.function && tc.function.name) toolCalls[index].name += tc.function.name;
          if (tc.function && tc.function.arguments) toolCalls[index].args += tc.function.arguments;
        }
      }
    }
  }

  return {
    content: content,
    toolCalls: Object.keys(toolCalls)
      .map(function (k) { return toolCalls[k]; })
      .filter(function (t) { return t.name; }),
  };
}

async function runRoundWithFallback(apiKey, messages, toolChoice, makeSignal, onDelta) {
  try {
    return await runRound(apiKey, PRIMARY_MODEL, messages, toolChoice, makeSignal(), onDelta);
  } catch (err) {
    if (err && err.name === "AbortError") throw err;
    if (err.status === 401 || err.status === 403) throw err;
    return await runRound(apiKey, FALLBACK_MODEL, messages, toolChoice, makeSignal(), onDelta);
  }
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

  const history = budgetMessages(cleaned);
  const working = [{ role: "system", content: systemPrompt() }].concat(history);

  const controller = new AbortController();
  let finished = false;
  res.on("close", function () {
    if (!finished) {
      try {
        controller.abort();
      } catch (e) {}
    }
  });

  let streaming = false;
  function startStream() {
    if (streaming) return;
    streaming = true;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
  }
  function sendEvent(obj) {
    startStream();
    res.write("data: " + JSON.stringify(obj) + "\n\n");
  }

  let sentAny = false;
  let lastToolResult = "";
  const startedAt = Date.now();
  function onDelta(delta) {
    sentAny = true;
    sendEvent({ delta: delta });
  }
  function roundSignal() {
    const remaining = DEADLINE_MS - (Date.now() - startedAt);
    const budget = Math.max(8000, Math.min(25000, remaining));
    try {
      return AbortSignal.any([controller.signal, AbortSignal.timeout(budget)]);
    } catch (e) {
      return controller.signal;
    }
  }
  try {
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const remaining = DEADLINE_MS - (Date.now() - startedAt);
      const toolChoice =
        round === MAX_TOOL_ROUNDS || remaining < 15000 ? "none" : "auto";
      const result = await runRoundWithFallback(
        apiKey,
        working,
        toolChoice,
        roundSignal,
        onDelta
      );

      if (!result.toolCalls.length) break;

      working.push({
        role: "assistant",
        content: result.content || null,
        tool_calls: result.toolCalls.map(function (t, i) {
          return {
            id: t.id || "call_" + round + "_" + i,
            type: "function",
            function: { name: t.name, arguments: t.args || "{}" },
          };
        }),
      });

      for (let i = 0; i < result.toolCalls.length; i++) {
        const t = result.toolCalls[i];
        const args = parseArgs(t.args);
        sendEvent({ status: toolStatus(t.name, args) });
        let toolResult;
        if (Date.now() - startedAt > DEADLINE_MS - 15000) {
          toolResult = "Skipped to stay within the time limit. Answer with what you already have.";
        } else {
          toolResult = await executeTool(t.name, args);
        }
        lastToolResult = String(toolResult);
        working.push({
          role: "tool",
          tool_call_id: t.id || "call_" + round + "_" + i,
          content: lastToolResult.slice(0, 9000),
        });
      }
    }

    if (!sentAny) {
      // The model produced no visible text (can happen after tool rounds).
      // Try once more with tools disabled, then fall back to the raw
      // tool result so the user still gets an answer.
      try {
        await runRoundWithFallback(apiKey, working, "none", roundSignal, onDelta);
      } catch (e) {
        if (e && e.name === "AbortError" && controller.signal.aborted) throw e;
      }
    }
    if (!sentAny && lastToolResult) {
      sendEvent({
        delta:
          "Here is what I found:\n\n" + lastToolResult.slice(0, 3000),
      });
      sentAny = true;
    }
    if (!sentAny) {
      sendEvent({ error: "empty" });
    }
    sendEvent({ status: null });
    startStream();
    res.write("data: [DONE]\n\n");
  } catch (err) {
    if (err && err.name === "AbortError") {
      // Client went away.
    } else if (!streaming) {
      if (err.status === 429) {
        res.status(429).json({
          error:
            "The free chat is busy right now (daily limit reached). Please try again later.",
        });
      } else {
        res.status(502).json({
          error:
            "The AI service is unavailable right now. Please try again in a moment.",
          groqStatus: err.status || null,
        });
      }
    } else {
      try {
        sendEvent({ error: "stream_failed" });
        res.write("data: [DONE]\n\n");
      } catch (e) {}
    }
  }
  finished = true;
  try {
    res.end();
  } catch (e) {}
};
