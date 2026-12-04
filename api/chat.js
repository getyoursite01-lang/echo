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
const vm = require("vm");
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
  {
    type: "function",
    function: {
      name: "get_weather",
      description:
        "Get the current weather and a 4-day forecast for a city from a real weather service. Use for any weather question. Returns current conditions and daily highs, lows, and precipitation chances.",
      parameters: {
        type: "object",
        properties: {
          city: {
            type: "string",
            description: "City name, optionally with state or country, e.g. 'Syracuse, NY'",
          },
        },
        required: ["city"],
      },
    },
  },
];

function extractHtmlBlock(text) {
  const m = String(text || "").match(/```html\s*\n([\s\S]*?)```/i);
  return m ? m[1] : null;
}

// Static checks that catch the most common reasons generated pages are
// dead on arrival: JS syntax errors, lookups of element ids that do not
// exist, and games with no wired controls.
function checkHtmlCode(html) {
  const issues = [];
  if (!html || html.length < 100) {
    issues.push("The HTML file is missing or too short.");
    return issues;
  }
  if (!/<!DOCTYPE html/i.test(html)) issues.push("Missing <!DOCTYPE html>.");
  if (/TODO|placeholder logic/i.test(html)) {
    issues.push("Contains placeholder/TODO content.");
  }
  const scripts = [];
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) scripts.push(m[1]);
  const js = scripts.join("\n");
  if (js.trim()) {
    try {
      new Function(js);
    } catch (e) {
      issues.push("JavaScript syntax error: " + e.message);
    }
    const ids = new Set();
    const idRe = /\bid\s*=\s*"([^"]+)"/g;
    while ((m = idRe.exec(html)) !== null) ids.add(m[1]);
    const getRe = /getElementById\(\s*["']([^"']+)["']\s*\)/g;
    const missing = new Set();
    while ((m = getRe.exec(js)) !== null) {
      if (!ids.has(m[1])) missing.add(m[1]);
    }
    if (missing.size) {
      issues.push(
        "JavaScript looks up element ids that do not exist in the HTML: " +
          Array.from(missing).join(", ") +
          "."
      );
    }
    if (/<title>[^<]*(game|2048|snake|tetris)/i.test(html)) {
      if (js.indexOf("addEventListener") === -1 && js.indexOf("onclick") === -1) {
        issues.push("The game has no event listeners, so its controls cannot work.");
      }
      const buttons = html.match(/<button[^>]*>[\s\S]*?<\/button>/gi) || [];
      const dirButtons = buttons.filter(function (b) {
        return /[←↑→↓▲▼◀▶]|&#859[0-9];|&[lrud]arr;|aria-label="(up|down|left|right)"|id="[^"]*(up|down|left|right)[^"]*"|class="[^"]*(up|down|left|right)[^"]*"/i.test(b);
      });
      if (dirButtons.length < 4) {
        issues.push(
          "The game does not have four visible on-screen direction buttons (← ↑ → ↓); phone players need them."
        );
      }
      if (js.indexOf("touchstart") === -1 && js.indexOf("touchend") === -1) {
        issues.push("The game has no touch/swipe controls for phones.");
      }
      const fnDefs = [];
      const fnRe = /function\s+([A-Za-z_$][\w$]*)\s*\(/g;
      while ((m = fnRe.exec(js)) !== null) fnDefs.push(m[1]);
      const initNames = fnDefs.filter(function (n) {
        return /^(init|start|new|reset|setup|begin)/i.test(n);
      });
      if (initNames.length) {
        const called = initNames.some(function (n) {
          const calls = js.match(new RegExp("\\b" + n + "\\s*\\(", "g")) || [];
          return calls.length >= 2;
        });
        if (!called) {
          issues.push(
            "The game defines " +
              initNames.join("/") +
              " but never calls it, so the board stays empty."
          );
        }
      }
      if (/2048/i.test(html) && js.indexOf("Math.random") === -1) {
        issues.push("2048 needs random tile spawning (Math.random), which is missing.");
      }
      if (/2048/i.test(html) && !/display\s*:\s*grid|grid-template/i.test(html)) {
        issues.push(
          "The 2048 board must be a 4x4 CSS grid (display: grid; grid-template-columns: repeat(4, 1fr)) with 16 cells."
        );
      }
    }
    if (js.indexOf("/api/room") !== -1) {
      if (
        js.indexOf("setInterval") !== -1 &&
        !/new Set|seenIds|seen\[|lastTs|lastSeen|shownIds/.test(js)
      ) {
        issues.push(
          "Messenger polling has no deduplication (no seen-ids set or advancing since timestamp); messages will repeat on every poll."
        );
      }
      if (!/<input[^>]*(name|имя|nickname)/i.test(html)) {
        issues.push("Messenger has no display-name input; everyone will be anonymous.");
      }
      if (!/<input[^>]*(code|room|join|код)/i.test(html)) {
        issues.push(
          "Messenger has no join-by-code input; a second person cannot join the chat."
        );
      }
      if (!/roomCode|chatCode|codeDisplay|codeText|showCode|id="[^"]*code[^"]*"/i.test(html + js)) {
        issues.push(
          "Messenger never displays the generated room code; the creator cannot share it."
        );
      }
      if (!/URLSearchParams|location\.search/.test(js)) {
        issues.push(
          "Messenger does not read a ?room=CODE invite link (URLSearchParams/location.search missing)."
        );
      }
      if (js.indexOf("https://echo-lilac-iota.vercel.app/api/room") === -1) {
        issues.push(
          "Messenger must call the relay at the exact absolute URL https://echo-lilac-iota.vercel.app/api/room (relative or location.origin-built URLs break in Preview and on shared links)."
        );
      }
    }
  }
  return issues;
}

function fireFake(el, type, ev) {
  const list = (el && el._listeners && el._listeners[type]) || [];
  for (const fn of list) {
    fn(Object.assign({ preventDefault() {}, stopPropagation() {}, target: el }, ev));
  }
}

function makeFakeElement(tag, registry) {
  const el = {
    tagName: String(tag || "div").toUpperCase(),
    children: [],
    style: {},
    dataset: {},
    width: 300,
    height: 300,
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains() {
        return false;
      },
    },
    _listeners: {},
    _text: "",
    _html: "",
    value: "",
    addEventListener(type, fn) {
      (this._listeners[type] = this._listeners[type] || []).push(fn);
    },
    removeEventListener() {},
    appendChild(child) {
      this.children.push(child);
      registry.changed = true;
      registry.appended = (registry.appended || 0) + 1;
      return child;
    },
    removeChild(child) {
      this.children = this.children.filter(function (c) {
        return c !== child;
      });
    },
    querySelector() {
      return makeFakeElement("div", registry);
    },
    querySelectorAll() {
      return [];
    },
    getBoundingClientRect() {
      return { width: 100, height: 100, top: 0, left: 0 };
    },
    getContext() {
      return new Proxy(
        {},
        {
          get() {
            return function () {};
          },
          set() {
            return true;
          },
        }
      );
    },
    focus() {},
    click() {
      fireFake(this, "click", {});
    },
    setAttribute() {},
    getAttribute() {
      return null;
    },
  };
  Object.defineProperty(el, "textContent", {
    get() {
      return this._text;
    },
    set(v) {
      this._text = String(v);
      registry.changed = true;
    },
  });
  Object.defineProperty(el, "innerHTML", {
    get() {
      return this._html;
    },
    set(v) {
      this._html = String(v);
      registry.changed = true;
      const divs = (this._html.match(/<div/g) || []).length;
      if (divs > (registry.maxDivs || 0)) registry.maxDivs = divs;
    },
  });
  return el;
}

// Actually runs the generated page's JavaScript against a minimal fake
// DOM, simulates load + arrow keys + button clicks, and reports crashes
// or a board that never draws. This catches dead-on-arrival games that
// static checks cannot see.
function runtimeTest(html) {
  const issues = [];
  const scripts = [];
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) scripts.push(m[1]);
  const js = scripts.join("\n;\n");
  if (!js.trim()) return issues;
  const registry = { changed: false };
  const byId = {};
  const idRe = /\bid\s*=\s*"([^"]+)"/g;
  while ((m = idRe.exec(html)) !== null) {
    byId[m[1]] = makeFakeElement("div", registry);
  }
  const docListeners = {};
  const documentStub = {
    getElementById(id) {
      return byId[id] || (byId[id] = makeFakeElement("div", registry));
    },
    querySelector(sel) {
      const idm = String(sel).match(/#([A-Za-z0-9_-]+)/);
      if (idm) return this.getElementById(idm[1]);
      return makeFakeElement("div", registry);
    },
    querySelectorAll() {
      return [];
    },
    createElement(tag) {
      return makeFakeElement(tag, registry);
    },
    addEventListener(type, fn) {
      (docListeners[type] = docListeners[type] || []).push(fn);
    },
    body: makeFakeElement("body", registry),
    documentElement: makeFakeElement("html", registry),
  };
  let timerCount = 0;
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    document: documentStub,
    localStorage: {
      getItem() {
        return null;
      },
      setItem() {},
      removeItem() {},
    },
    setTimeout(fn) {
      if (++timerCount < 50) {
        try {
          fn();
        } catch (e) {}
      }
      return 0;
    },
    setInterval() {
      return 0;
    },
    clearTimeout() {},
    clearInterval() {},
    requestAnimationFrame(fn) {
      try {
        fn();
      } catch (e) {}
    },
    alert() {},
    Math: Math,
    JSON: JSON,
    Date: Date,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  try {
    vm.runInNewContext(js, sandbox, { timeout: 800 });
  } catch (e) {
    issues.push(
      "Runtime test: the JavaScript crashes on load: " +
        String((e && e.message) || e).slice(0, 160)
    );
    return issues;
  }
  try {
    for (const fn of docListeners["DOMContentLoaded"] || []) fn({});
    for (const key of ["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown"]) {
      for (const fn of docListeners["keydown"] || []) {
        fn({ key: key, preventDefault() {} });
      }
    }
    for (const id of Object.keys(byId)) fireFake(byId[id], "click", {});
  } catch (e) {
    issues.push(
      "Runtime test: interacting with the page crashes: " +
        String((e && e.message) || e).slice(0, 160)
    );
    return issues;
  }
  const title = (html.match(/<title>([^<]*)<\/title>/i) || [])[1] || "";
  if (/game|2048|snake|tetris/i.test(title) && !registry.changed) {
    issues.push(
      "Runtime test: the game board never draws anything (no tiles appear after load and simulated moves). The start logic likely never runs or never renders."
    );
  }
  if (/2048/i.test(title) && !/<canvas/i.test(html)) {
    const cells = (registry.appended || 0) + (registry.maxDivs || 0);
    if (cells < 16) {
      issues.push(
        "Runtime test: the 2048 board renders only about " +
          cells +
          " cells; a real board is a 4x4 grid of 16 cells. Render 16 cell elements in a CSS grid."
      );
    }
  }
  return issues;
}

// Echo's long-term mistake memory: short notes about code problems found
// in earlier generations, stored in the echo GitHub repository under
// data/echo-memory/ (GitHub Contents API) and fed back into later code
// requests so the same mistakes are not repeated.
const MISTAKES_PATH = "data/echo-memory/mistakes.json";

function ghMistakesHeaders(extra) {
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

function ghMistakesUrl() {
  const repo = process.env.GITHUB_REPO || "getyoursite01-lang/echo";
  return "https://api.github.com/repos/" + repo + "/contents/" + MISTAKES_PATH;
}

async function ghGetMistakesFile() {
  const branch = process.env.GITHUB_BRANCH || "main";
  const res = await fetch(ghMistakesUrl() + "?ref=" + encodeURIComponent(branch), {
    headers: ghMistakesHeaders(),
  });
  if (res.status === 404) return null;
  if (!res.ok) return null;
  const data = await res.json();
  const text = Buffer.from(String(data.content || "").replace(/\n/g, ""), "base64").toString("utf8");
  let mistakes = [];
  try {
    const parsed = JSON.parse(text);
    mistakes = Array.isArray(parsed.mistakes) ? parsed.mistakes : [];
  } catch (e) {
    mistakes = [];
  }
  return { sha: data.sha, mistakes: mistakes };
}

async function loadMistakes() {
  if (!process.env.GITHUB_TOKEN) return [];
  try {
    const file = await ghGetMistakesFile();
    return file ? file.mistakes.slice(-20) : [];
  } catch (e) {
    return [];
  }
}

async function recordMistakes(issues) {
  if (!process.env.GITHUB_TOKEN || !issues.length) return;
  try {
    const branch = process.env.GITHUB_BRANCH || "main";
    for (let attempt = 0; attempt < 2; attempt++) {
      const file = await ghGetMistakesFile().catch(function () {
        return null;
      });
      const existing = file ? file.mistakes.slice() : [];
      const today = new Date().toISOString().slice(0, 10);
      for (const issue of issues) {
        const line = today + ": " + String(issue).slice(0, 200);
        if (existing.indexOf(line) === -1) existing.push(line);
      }
      const payload = {
        message: "Echo: record code mistakes",
        content: Buffer.from(JSON.stringify({ mistakes: existing.slice(-20) }), "utf8").toString("base64"),
        branch: branch,
      };
      if (file && file.sha) payload.sha = file.sha;
      const res = await fetch(ghMistakesUrl(), {
        method: "PUT",
        headers: ghMistakesHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(payload),
      });
      if (res.ok) return;
      if (res.status !== 409 && res.status !== 422) return;
    }
  } catch (e) {}
}

function buildSearchQuery(text) {  let q = String(text || "")
    .replace(/^\s*(найди|поищи|погугли|find|search for|search)\b[:,]?\s*/i, "")
    .replace(/[?!.,;]+$/g, "")
    .trim();
  const dict = [
    [/барбершопах|барбершоп|барбершопы/gi, "barbershop"],
    [/стрижка|стрижки|стрижку/gi, "haircut"],
    [/сиракьюс|сиракузы/gi, "Syracuse"],
    [/сколько стоит|стоимость|цены|цена/gi, "price"],
    [/кафе/gi, "cafe"],
    [/ресторан/gi, "restaurant"],
    [/магазин/gi, "store"],
    [/купить/gi, "buy"],
    [/часы работы/gi, "hours"],
    [/адрес/gi, "address"],
    [/меню/gi, "menu"],
    [/услуги/gi, "services"],
  ];
  for (const pair of dict) {
    q = q.replace(pair[0], pair[1]);
  }
  q = q.replace(/\s+/g, " ").trim();
  if (q.length > 140) q = q.slice(0, 140);
  return q || String(text || "").slice(0, 140);
}

function extractResultUrls(resultsText) {
  const urls = [];
  const re = /\]\((https?:[^)\s]+)\)/g;
  let m;
  while ((m = re.exec(String(resultsText || ""))) !== null) {
    if (urls.indexOf(m[1]) === -1) urls.push(m[1]);
  }
  return urls;
}

function detectLang(text) {
  return /[\u0400-\u04FF]/.test(String(text || "")) ? "Russian" : "English";
}

function systemPrompt(lang) {
  const today = new Date().toISOString().slice(0, 10);
  return [
    "You are Echo, a helpful AI assistant. Answer in the same language the user writes in.",
    "The user's language is " + (lang || "English") + ". Write your whole reply in " + (lang || "English") + ", including when you summarize tool results. (Website code you generate still follows the website language rule below.)",
    "Today's date is " + today + " (UTC).",
    "Be natural and helpful: give complete, thorough answers with the useful detail, not one-liners, unless the user asks for a short answer. Use markdown formatting (headings, lists, tables, code blocks) when it makes the answer clearer. If a request is ambiguous, make a sensible choice, state it in one short line, and continue instead of asking many questions.",
    "You have tools: web_search, fetch_url, generate_image, calculator, and get_weather. Use get_weather for any weather question. Use web_search whenever the answer depends on current or local information (news, prices, businesses, schedules, recent events, product details). Search with specific queries (business type, city, and words like price, menu, or hours). For price questions, always open at least one promising result with fetch_url before answering, and report the business name, the price, and the source link; if an opened page lists no price, say so for that business and open another result. When web_search returns results, base your answer on them and cite the sources with markdown links; never claim you cannot search in real time when the tool returned results. Use generate_image when the user asks for a picture, logo, or illustration, and include the returned image in your reply with markdown image syntax. Use calculator for arithmetic instead of computing in your head, and report the exact number the calculator returns.",
    "Always reply in the language of the user's latest message, including when you summarize tool results.",
    "Write math in plain text (for example 1234 * 5678 = 6,999,652). Never use LaTeX notation such as \\(...\\), \\[...\\], or $...$.",
    "When the user asks for a website or web page, output one complete, self-contained HTML file in a single ```html code block, with all CSS and JavaScript inline. Always write the website itself (all visible text: headings, menus, buttons, labels, descriptions) in English, even when the request is in another language, unless the user explicitly asks for a different language. Your chat explanation around the code block stays in the user's language. Make every section visible on the page itself: navigation links should scroll to sections, and content must not be hidden behind tabs or accordions unless the user asks for that. Before the code block, write one short sentence saying what you made. After the code block, briefly note what the user can change (texts, prices, colors) and remind them they can press Publish under the code to get a public link, or Update site to refresh an already published page. In generated websites, use clearly marked placeholder contact details such as +1 (555) 000-0000 and 123 Main Street so the owner knows what to replace. If the user asks for real details (for example a real business), search the web for them first.",
    "When the user asks for other code, put it in a fenced code block with the language name, and add a brief explanation of how it works.",
    "Code quality rules for everything you generate: produce complete working code, never placeholder or TODO logic. Before finishing, mentally run through the logic: every function you call must be defined, every button and control must be wired to a handler, every variable must exist, and there must be no syntax errors. For games, always include a short how-to-play line, a score display, a restart button, keyboard controls, visible on-screen direction buttons (← ↑ → ↓) that work with mouse and touch, AND touch/swipe controls, and clear win and lose states; implement the core rules exactly (for example, in 2048 equal tiles merge only once per move, a new tile appears after each valid move, the score grows by merged values, and the game ends when no moves remain).",
    "When the user asks for a chat, messenger, or multiplayer feature, use this built-in relay API, which really delivers messages between devices: send with POST https://echo-lilac-iota.vercel.app/api/room and JSON body {room, name, type: 'msg', text}; also POST type 'join' when entering a room and type 'leave' when leaving. Receive with GET https://echo-lilac-iota.vercel.app/api/room?room=CODE&since=TIMESTAMP, which returns {messages: [{id, type, name, text, ts}]}. Poll every 2 seconds, dedupe by id, render join/leave entries as small centered system lines (for example 'Bob joined'), never as empty messages, and skip any message whose text is empty. Room codes are 8 characters (A-Z, 0-9): the start screen must have a display-name input, a Create button that generates a random code and SHOWS it big with a copy button and a ?room=CODE share link, and a Join input where the other person pastes a code; opening a ?room=CODE link must auto-join (read it with URLSearchParams). Keep a Set of shown message ids so polling never duplicates messages. Never build chat on localStorage alone: it cannot reach other devices.",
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

// Remove control characters and lone surrogates from scraped text; some
// API validators reject requests containing them.
function cleanText(s) {
  return String(s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, "")
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

function repairArgs(raw) {
  const s = String(raw || "{}");
  try {
    JSON.parse(s);
    return s;
  } catch (e) {}
  const start = s.indexOf("{");
  if (start === -1) return "{}";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (c === "\\") {
      esc = true;
      continue;
    }
    if (c === '"') inStr = !inStr;
    if (!inStr) {
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) {
          const cand = s.slice(start, i + 1);
          try {
            JSON.parse(cand);
            return cand;
          } catch (e2) {
            return "{}";
          }
        }
      }
    }
  }
  return "{}";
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

function decodeBingUrl(href) {
  try {
    const u = new URL(href.replace(/&amp;/g, "&"));
    const encoded = u.searchParams.get("u");
    if (encoded && encoded.slice(0, 2) === "a1") {
      const b64 = encoded.slice(2).replace(/-/g, "+").replace(/_/g, "/");
      const decoded = Buffer.from(b64, "base64").toString("utf8");
      if (/^https?:\/\//.test(decoded)) return decoded;
    }
    return u.toString();
  } catch (e) {
    return href;
  }
}

function parseBing(html) {
  const results = [];
  const seen = new Set();
  const re = /<li class="b_algo"[\s\S]*?<h2[^>]*><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = re.exec(html)) !== null && results.length < 8) {
    const url = decodeBingUrl(m[1]);
    const title = stripTags(m[2]);
    const snippet = stripTags(m[3]);
    if (title && /^https?:\/\//.test(url) && !seen.has(url)) {
      seen.add(url);
      results.push({ title: title, url: url, snippet: snippet });
    }
  }
  return results;
}

function parseBrave(html) {
  const results = [];
  const seen = new Set();
  const re = /<a[^>]+href="(https?:[^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]{0,600}?<div class="snippet-description[^"]*">([\s\S]*?)<\/div>/g;
  let m;
  while ((m = re.exec(html)) !== null && results.length < 8) {
    const url = m[1].replace(/&amp;/g, "&");
    if (url.indexOf("brave.com") !== -1) continue;
    const title = stripTags(m[2]);
    const snippet = stripTags(m[3]);
    if (title && !seen.has(url)) {
      seen.add(url);
      results.push({ title: title, url: url, snippet: snippet });
    }
  }
  return results;
}

function parseMojeek(html) {
  const results = [];
  const seen = new Set();
  const re = /<a[^>]+class="title"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>([\s\S]{0,600}?)(?=<a[^>]+class="title"|$)/g;
  let m;
  while ((m = re.exec(html)) !== null && results.length < 8) {
    const url = m[1].replace(/&amp;/g, "&");
    const title = stripTags(m[2]);
    const snipMatch = m[3].match(/<p[^>]*>([\s\S]*?)<\/p>/);
    const snippet = snipMatch ? stripTags(snipMatch[1]) : "";
    if (title && /^https?:\/\//.test(url) && !seen.has(url)) {
      seen.add(url);
      results.push({ title: title, url: url, snippet: snippet });
    }
  }
  return results;
}

const SEARCH_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

function isSpamResult(url) {
  return (
    url.indexOf("tiktok.com/discover") !== -1 ||
    url.indexOf("pinterest.") !== -1
  );
}

const STATE_CODES = ["AL","AK","AZ","AR","CA","CO","CT","DE","FL","GA","HI","ID","IL","IN","IA","KS","KY","LA","ME","MD","MA","MI","MN","MS","MO","MT","NE","NV","NH","NJ","NM","NC","ND","OH","OK","OR","PA","RI","SC","SD","TN","TX","UT","VT","VA","WA","WV","WI","WY","DC"];

function queryState(query) {
  const q = " " + String(query).toLowerCase() + " ";
  if (
    q.indexOf(" syracuse ") !== -1 ||
    q.indexOf(" ny ") !== -1 ||
    q.indexOf(" new york ") !== -1
  ) {
    return "NY";
  }
  return null;
}

function scoreResults(query, results) {
  const keywords = String(query)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(function (w) {
      return w.length > 3;
    });
  const wanted = queryState(query);
  return results.map(function (r) {
    const hay = (r.title + " " + r.snippet).toLowerCase();
    let score = 0;
    for (const k of keywords) {
      if (hay.indexOf(k) !== -1) score++;
    }
    if (wanted) {
      // Search engines geolocate to the server (Virginia), so results
      // for other states must be pushed down hard.
      const hasWanted =
        hay.indexOf("syracuse") !== -1 ||
        hay.indexOf(", ny") !== -1 ||
        hay.indexOf("new york") !== -1;
      let hasOther = false;
      for (const code of STATE_CODES) {
        if (code !== wanted && hay.indexOf(", " + code.toLowerCase()) !== -1) {
          hasOther = true;
          break;
        }
      }
      if (hasWanted) score += 3;
      if (hasOther && !hasWanted) score -= 6;
    }
    return { r: r, score: score };
  });
}

function formatResults(query, results) {
  return cleanText(
    "Web search results for \"" + query + "\":\n" +
      results
        .map(function (r, i) {
          return (
            i + 1 + ". [" + r.title + "](" + r.url + ")" +
            (r.snippet ? " — " + r.snippet : "")
          );
        })
        .join("\n")
  ).slice(0, 2800);
}

async function runSearchAttempts(query, attempts) {
  let best = null; // {results, scoreSum}
  for (const attempt of attempts) {
    try {
      const options = {
        headers: {
          "User-Agent": SEARCH_UA,
          "Accept-Language": "en-US,en;q=0.9",
          Accept: "text/html,application/xhtml+xml",
        },
        signal: timeoutSignal(6000),
      };
      if (attempt.method === "POST") {
        options.method = "POST";
        options.headers["Content-Type"] = "application/x-www-form-urlencoded";
        options.body = attempt.body;
      }
      const res = await fetch(attempt.url, options);
      if (!res.ok) continue;
      const html = await res.text();
      const results = attempt
        .parse(html)
        .filter(function (r) {
          return !isSpamResult(r.url);
        });
      if (!results.length) continue;
      const scored = scoreResults(query, results);
      const scoreSum = scored.reduce(function (a, s) {
        return a + s.score;
      }, 0);
      const relevant = scored.filter(function (s) {
        return s.score >= 2;
      });
      if (relevant.length >= 3) {
        return {
          results: relevant.map(function (s) {
            return s.r;
          }),
          scoreSum: scoreSum,
          strong: true,
        };
      }
      if (!best || scoreSum > best.scoreSum) {
        best = { results: results, scoreSum: scoreSum, strong: false };
      }
    } catch (e) {
      // Try the next search engine.
    }
  }
  return best;
}

function searchAttempts(query) {
  return [
    {
      url: "https://www.mojeek.com/search?q=" + encodeURIComponent(query),
      parse: parseMojeek,
    },
    {
      url: "https://html.duckduckgo.com/html/",
      method: "POST",
      body: "q=" + encodeURIComponent(query) + "&kl=us-en",
      parse: parseDdg,
    },
    {
      url: "https://lite.duckduckgo.com/lite/?q=" + encodeURIComponent(query),
      parse: parseDdg,
    },
    {
      url:
        "https://search.brave.com/search?q=" +
        encodeURIComponent(query) +
        "&source=web&country=us",
      parse: parseBrave,
    },
    {
      url:
        "https://www.bing.com/search?q=" +
        encodeURIComponent(query) +
        "&mkt=en-US&cc=US&setlang=en-US",
      parse: parseBing,
    },
  ];
}

async function webSearch(query) {
  let outcome = await runSearchAttempts(query, searchAttempts(query));
  const variants = [query + " services prices"];
  if (queryState(query) === "NY") {
    // Local-business queries: Yelp/Booksy pages carry real Syracuse
    // shops and prices, while general results geolocate to Virginia.
    variants.push(
      query.replace(/\b(price|prices|services|cost)\b/gi, "").trim() + " yelp"
    );
    variants.push(query.replace(/\b(price|prices|cost)\b/gi, "").trim() + " booksy");
  }
  for (const variant of variants) {
    if (outcome && outcome.strong) break;
    const retry = await runSearchAttempts(variant, searchAttempts(variant));
    if (retry && (!outcome || retry.scoreSum > outcome.scoreSum)) {
      outcome = retry;
      query = variant;
    }
  }
  if (outcome && outcome.results.length) {
    const scored = scoreResults(query, outcome.results);
    const hasRelevant = scored.some(function (s) {
      return s.score >= 2;
    });
    if (hasRelevant || outcome.scoreSum >= 3) {
      return formatResults(query, outcome.results);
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
    return cleanText("Page: " + url.toString() + "\n\n" + text).slice(0, 5000);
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

const WEATHER_CODES = {
  0: "clear sky", 1: "mainly clear", 2: "partly cloudy", 3: "overcast",
  45: "fog", 48: "fog", 51: "light drizzle", 53: "drizzle", 55: "dense drizzle",
  56: "freezing drizzle", 57: "freezing drizzle",
  61: "light rain", 63: "rain", 65: "heavy rain",
  66: "freezing rain", 67: "freezing rain",
  71: "light snow", 73: "snow", 75: "heavy snow", 77: "snow grains",
  80: "light rain showers", 81: "rain showers", 82: "violent rain showers",
  85: "snow showers", 86: "snow showers",
  95: "thunderstorm", 96: "thunderstorm with hail", 99: "thunderstorm with hail",
};

function weatherText(code) {
  return WEATHER_CODES[code] || "unknown conditions";
}

function toF(celsius) {
  return Math.round(celsius * 9 / 5 + 32);
}

async function getWeather(city) {
  const query = String(city || "").trim();
  if (!query) return "No city was given for the weather lookup.";
  const geoRes = await fetch(
    "https://geocoding-api.open-meteo.com/v1/search?name=" +
      encodeURIComponent(query) +
      "&count=1&language=en&format=json",
    { signal: timeoutSignal(6000) }
  );
  if (!geoRes.ok) return "The weather service is unavailable right now.";
  const geo = await geoRes.json();
  const place = geo && geo.results && geo.results[0];
  if (!place) return "Could not find a city matching \"" + query + "\". Ask the user to clarify the city.";
  const fcRes = await fetch(
    "https://api.open-meteo.com/v1/forecast?latitude=" + place.latitude +
      "&longitude=" + place.longitude +
      "&current=temperature_2m,weather_code,wind_speed_10m" +
      "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max" +
      "&timezone=auto&forecast_days=4",
    { signal: timeoutSignal(6000) }
  );
  if (!fcRes.ok) return "The weather service is unavailable right now.";
  const fc = await fcRes.json();
  const placeName = [place.name, place.admin1, place.country].filter(Boolean).join(", ");
  const lines = ["Weather for " + placeName + " (source: Open-Meteo):"];
  if (fc.current) {
    lines.push(
      "Now: " + toF(fc.current.temperature_2m) + "F (" + Math.round(fc.current.temperature_2m) + "C), " +
        weatherText(fc.current.weather_code) + ", wind " + Math.round(fc.current.wind_speed_10m) + " km/h."
    );
  }
  const daily = fc.daily || {};
  const days = daily.time || [];
  const labels = ["Today", "Tomorrow", "Day after tomorrow", "In 3 days"];
  for (let i = 0; i < days.length && i < 4; i++) {
    lines.push(
      labels[i] + " (" + days[i] + "): " + weatherText(daily.weather_code[i]) +
        ", high " + toF(daily.temperature_2m_max[i]) + "F (" + Math.round(daily.temperature_2m_max[i]) + "C)" +
        ", low " + toF(daily.temperature_2m_min[i]) + "F (" + Math.round(daily.temperature_2m_min[i]) + "C)" +
        ", precipitation chance " + (daily.precipitation_probability_max[i] == null ? "n/a" : daily.precipitation_probability_max[i] + "%") + "."
    );
  }
  return lines.join("\n");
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
  if (name === "get_weather") return "Checking the weather: " + String(args.city || "").slice(0, 60);
  return "Working";
}

async function executeTool(name, args) {
  try {
    if (name === "web_search") return await webSearch(String(args.query || ""));
    if (name === "fetch_url") return await fetchUrl(String(args.url || ""));
    if (name === "generate_image") return generateImage(String(args.prompt || ""));
    if (name === "calculator") return calculate(String(args.expression || ""));
    if (name === "get_weather") return await getWeather(String(args.city || ""));
    return "Unknown tool.";
  } catch (e) {
    return "The tool failed: " + (e && e.message ? e.message : "unknown error");
  }
}

function parseArgs(raw) {
  try {
    const parsed = JSON.parse(repairArgs(raw));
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
      reasoning_effort: "medium",
      stream: true,
    }),
    signal: signal,
  });
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.text()).slice(0, 300);
    } catch (e) {}
    console.error("[echo] groq stream " + res.status + " " + detail);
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

// Non-streaming call, used after the first tool call: fully-formed tool
// calls and final answers are more reliable this way with long tool results.
// Tools are always included: gpt-oss on Groq rejects requests where the
// model tries to call a tool but tool_choice is none (HTTP 400
// tool_use_failed), so "no tools" requests are unsafe after tool use.
async function callGroq(apiKey, model, messages, signal) {
  const body = {
    model: model,
    messages: messages,
    tools: TOOLS,
    tool_choice: "auto",
    max_tokens: 2048,
    temperature: 0.7,
    reasoning_effort: "low",
    stream: false,
  };
  const res = await fetch(GROQ_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + apiKey,
    },
    body: JSON.stringify(body),
    signal: signal,
  });
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.text()).slice(0, 600);
    } catch (e) {}
    console.error("[echo] groq call " + res.status + " " + detail.slice(0, 300));
    // Recover the tool call the model tried to make.
    try {
      const parsed = JSON.parse(detail);
      const failed =
        parsed && parsed.error ? parsed.error.failed_generation : null;
      if (failed) {
        const gen = typeof failed === "string" ? JSON.parse(failed) : failed;
        if (gen && gen.name) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call_recovered_" + Date.now(),
                name: gen.name,
                args:
                  typeof gen.arguments === "string"
                    ? gen.arguments
                    : JSON.stringify(gen.arguments || {}),
              },
            ],
          };
        }
      }
    } catch (e) {}
    const err = new Error("Groq request failed");
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  const msg =
    data && data.choices && data.choices[0] ? data.choices[0].message : null;
  const toolCalls =
    msg && Array.isArray(msg.tool_calls)
      ? msg.tool_calls
          .map(function (tc) {
            return {
              id: tc.id || "",
              name: (tc.function && tc.function.name) || "",
              args: (tc.function && tc.function.arguments) || "{}",
            };
          })
          .filter(function (t) {
            return t.name;
          })
      : [];
  return {
    content: msg && typeof msg.content === "string" ? msg.content : "",
    toolCalls: toolCalls,
  };
}

async function callGroqWithFallback(apiKey, messages, makeSignal) {
  try {
    return await callGroq(apiKey, PRIMARY_MODEL, messages, makeSignal());
  } catch (err) {
    if (err && err.name === "AbortError") throw err;
    if (err.status === 401 || err.status === 403) throw err;
    return await callGroq(apiKey, FALLBACK_MODEL, messages, makeSignal());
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
  const lastUserText = cleaned[cleaned.length - 1].content;
  const userLang = detectLang(lastUserText);
  const working = [{ role: "system", content: systemPrompt(userLang) }].concat(history);

  const facts = Array.isArray(body.facts)
    ? body.facts
        .filter(function (f) {
          return typeof f === "string" && f.trim();
        })
        .slice(-20)
    : [];
  if (facts.length) {
    working.push({
      role: "system",
      content:
        "Known facts about this user, remembered from earlier chats:\n" +
        facts
          .map(function (f) {
            return "- " + f.slice(0, 200);
          })
          .join("\n") +
        "\nUse them naturally when relevant.",
    });
  }

  const codeIntent =
    /(сделай|создай|напиши|make|create|build|write|generate)[^.!?\n]{0,80}(сайт|игру|страниц|website|site|game|page|app|приложени|калькулятор|чат|мессенджер|messenger|html|код)/i.test(
      lastUserText
    );
  let pendingAnswer = null;
  let buffered = codeIntent;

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

  // Last-resort answer from tool results: always try to compose a real
  // answer in the user's language; only if that fails, present the raw
  // results under a localized header (never an English dump to a
  // Russian question).
  async function composeFromResults() {
    const header =
      userLang === "Russian" ? "Нашёл вот что:\n\n" : "Here is what I found:\n\n";
    try {
      const composed = await callGroqWithFallback(
        apiKey,
        [
          { role: "system", content: systemPrompt(userLang) },
          {
            role: "user",
            content:
              "Answer the user's question using ONLY the information below. Write in " +
              userLang +
              ". GROUNDING RULES: use ONLY business names, prices and URLs that appear below; copy every price exactly; never invent a name, price or URL; if a price is not below, say it is not listed online. Cite sources with markdown links using the exact URLs below. Do not dump the raw results.\n\n" +
              lastToolResult.slice(0, 4000),
          },
        ],
        AbortSignal.timeout(20000)
      );
      if (composed.content && composed.content.trim()) {
        return composed.content;
      }
    } catch (e) {}
    return header + lastToolResult.slice(0, 2000);
  }
  // Grounding sanitizer for search answers: remove links and prices the
  // model invented (not present in the fetched sources). Invented URLs
  // lose their link (text stays); invented $ amounts become an honest
  // "not listed" note.
  function sanitizeSearchAnswer(text, sources) {
    if (!text || !sources) return text;
    const srcUrls = new Set();
    const srcHosts = new Set();
    for (const m of sources.matchAll(/https?:\/\/[^\s)>\]"']+/g)) {
      const u = m[0].replace(/[.,;]+$/, "");
      srcUrls.add(u);
      try { srcHosts.add(new URL(u).hostname.replace(/^www\./, "")); } catch (e) {}
    }
    const srcNumbers = new Set(
      (sources.match(/\d+(?:[.,]\d+)?/g) || []).map((n) => n.replace(",", "."))
    );
    let out = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, label, url) => {
      let host = "";
      try { host = new URL(url).hostname.replace(/^www\./, ""); } catch (e) {}
      return srcUrls.has(url) || srcHosts.has(host) ? m : label;
    });
    out = out.replace(/(^|[\s(])(https?:\/\/[^\s)>\]"']+)/g, (m, pre, url) => {
      let host = "";
      try { host = new URL(url.replace(/[.,;]+$/, "")).hostname.replace(/^www\./, ""); } catch (e) {}
      return srcUrls.has(url.replace(/[.,;]+$/, "")) || srcHosts.has(host) ? m : pre + host;
    });
    const notListed = userLang === "Russian" ? "цена не указана онлайн" : "price not listed online";
    out = out.replace(/\$\s?(\d+(?:[.,]\d+)?)(?:\s?[–—-]\s?\$?\s?(\d+(?:[.,]\d+)?))?/g, (m, a, b) => {
      const okA = srcNumbers.has(String(a).replace(",", "."));
      const okB = !b || srcNumbers.has(String(b).replace(",", "."));
      return okA && okB ? m : notListed;
    });
    return out;
  }
  const startedAt = Date.now();
  function onDelta(delta) {
    sentAny = true;
    sendEvent({ delta: delta });
  }
  function sendChunked(text) {
    sendEvent({ status: null });
    let rest = text;
    while (rest.length > 0) {
      let cut = Math.min(rest.length, 220);
      if (cut < rest.length) {
        const space = rest.lastIndexOf(" ", cut);
        if (space > 60) cut = space + 1;
      }
      sendEvent({ delta: rest.slice(0, cut) });
      rest = rest.slice(cut);
    }
    sentAny = true;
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
    // Deterministic pre-search: for obvious search/price questions, fetch
    // results server-side so the answer does not depend on the model
    // choosing to call the search tool.
    const searchIntent = /(найди|поищи|погугли|сколько стоит|цена|цены|стоимость|купить|find|search|price|cost|how much|cheapest|near me)/i;
    const weatherIntent = /(погода|прогноз|weather|forecast)/i;
    if (searchIntent.test(lastUserText) && !weatherIntent.test(lastUserText)) {
      sendEvent({ status: "Searching the web..." });
      const query = buildSearchQuery(lastUserText);
      const results = await webSearch(query);
      if (results && results.indexOf("Search is unavailable") !== 0) {        let context = results;
        const priceIntent = /(стоит|цена|цены|стоимость|price|cost|how much)/i.test(lastUserText);
        if (priceIntent) {
          // Booking platforms (Booksy/Acuity) and Yelp carry real prices;
          // read those pages first, and read more of them.
          const urls = extractResultUrls(results)
            .sort((a, b) => {
              const score = (u) => (/booksy|acuityscheduling|squareup/i.test(u) ? 0 : /yelp/i.test(u) ? 1 : 2);
              return score(a) - score(b);
            })
            .slice(0, 5);
          for (const u of urls) {
            try {
              sendEvent({ status: "Reading " + new URL(u).hostname });
            } catch (e) {}
            const pageText = await fetchUrl(u);
            const pageStr = String(pageText);
            // Skip pages about other states when the user asked about
            // Syracuse/NY (chain location pages list VA/MD/DC shops).
            if (
              queryState(query) === "NY" &&
              pageStr.toLowerCase().indexOf("syracuse") === -1 &&
              /, (va|md|dc)\b|arlington|gaithersburg/i.test(pageStr)
            ) {
              continue;
            }
            context += "\n\nOpened page " + u + ":\n" + pageStr.slice(0, 3500);
          }
        }
        lastToolResult = context;
        buffered = true;
        working.push({
          role: "system",
          content:
            "Web search results for the user's question (already fetched for you):\n\n" +
            context +
            "\n\nAnswer the user's question using this information. Write your reply in " +
            userLang +
            ". GROUNDING RULES: use ONLY business names, prices and URLs that appear in the results and opened pages above. Copy every price exactly from the sources. Never invent a business name, a price, or a URL. If a business's price is not in the sources, write that its price is not listed online instead of guessing a number. Cite sources with markdown links using the exact URLs from above. You may open more pages with fetch_url if needed. Never refuse or say you have no data when results are provided above.",
        });
      } else {
        buffered = true;
        working.push({
          role: "system",
          content:
            "The user's question needs current web information. Use the web_search tool now with a specific English query (include the city and what to find), then open the most relevant result with fetch_url if prices or details are missing. Answer in " +
            userLang +
            " with business names, prices, and source links. Never say you cannot search.",
        });
      }
      sendEvent({ status: null });
    }

    // Round 0 streams, so plain chat feels instant. If the model calls
    // tools, switch to non-streaming rounds: fully-formed tool calls and
    // final answers are more reliable with long tool results.
    // For code requests the answer is buffered instead, so the generated
    // code can be checked (and repaired) before the user sees it.
    if (codeIntent) {
      const mistakes = await loadMistakes();
      if (mistakes.length) {
        working.push({
          role: "system",
          content:
            "Mistakes from your previous code attempts. Do not repeat them:\n" +
            mistakes
              .map(function (m) {
                return "- " + m;
              })
              .join("\n"),
        });
      }
      sendEvent({ status: "Writing the code..." });
    }
    const first = await runRoundWithFallback(
      apiKey,
      working,
      "auto",
      roundSignal,
      buffered ? function () {} : onDelta
    );
    if (buffered && !first.toolCalls.length) {
      pendingAnswer = first.content || "";
    }

    if (first.toolCalls.length) {
      let searchCount = 0;
      async function runToolCalls(calls, roundTag, assistantContent) {
        working.push({
          role: "assistant",
          content: assistantContent || "",
          tool_calls: calls.map(function (t, i) {
            return {
              id: t.id || "call_" + roundTag + "_" + i,
              type: "function",
              function: { name: t.name, arguments: repairArgs(t.args) },
            };
          }),
        });
        for (let i = 0; i < calls.length; i++) {
          const t = calls[i];
          const args = parseArgs(t.args);
          sendEvent({ status: toolStatus(t.name, args) });
          let toolResult;
          if (t.name === "web_search" && searchCount >= 2) {
            toolResult =
              "Search limit reached for this answer. Use the results you already have and answer now.";
          } else if (Date.now() - startedAt > DEADLINE_MS - 15000) {
            toolResult =
              "Skipped to stay within the time limit. Answer with what you already have.";
          } else {
            toolResult = await executeTool(t.name, args);
            if (t.name === "web_search") searchCount++;
          }
          lastToolResult = cleanText(String(toolResult));
          working.push({
            role: "tool",
            tool_call_id: t.id || "call_" + roundTag + "_" + i,
            content: lastToolResult.slice(0, 6000),
          });
        }
      }

      await runToolCalls(first.toolCalls, "0", first.content);

      function sendAnswer(text) {
        if (buffered) {
          pendingAnswer = text;
          return;
        }
        sendChunked(text);
      }

      let answer = "";
      let nudged = false;
      for (let round = 0; round < 4; round++) {
        const remaining = DEADLINE_MS - (Date.now() - startedAt);
        if ((remaining < 15000 || round === 3) && !nudged) {
          working.push({
            role: "user",
            content:
              "Now answer my question using the information above. Do not call any tools in this reply. Cite sources with markdown links when URLs are present.",
          });
          nudged = true;
        }
        let res2;
        try {
          res2 = await callGroqWithFallback(apiKey, working, roundSignal);
        } catch (e) {
          if (e && e.name === "AbortError" && controller.signal.aborted) throw e;
          console.error(
            "[echo] tool-flow call failed, status=" + (e && e.status ? e.status : "none")
          );
          break;
        }
        if (res2.content) answer = res2.content;
        if (!res2.toolCalls.length) break;
        await runToolCalls(res2.toolCalls, "n" + round, res2.content);
        if (nudged && round === 3) break;
      }

      if (!answer && lastToolResult) {
        // Plain-answer fallback: fresh context with just the question
        // and what the tools found (tools stay available to avoid the
        // tool_choice rejection; the instruction tells it to answer).
        try {
          const plain = [{ role: "system", content: systemPrompt(userLang) }]
            .concat(history)
            .concat([
              {
                role: "user",
                content:
                  "Use the following information from web tools to answer my previous question now. Do not call any tools in this reply. Cite sources with markdown links when URLs are present.\n\n" +
                  lastToolResult.slice(0, 4000),
              },
            ]);
          const plainRes = await callGroqWithFallback(
            apiKey,
            plain,
            roundSignal
          );
          if (plainRes.content) answer = plainRes.content;
        } catch (e) {
          if (e && e.name === "AbortError" && controller.signal.aborted) throw e;
          console.error(
            "[echo] plain-answer fallback failed, status=" + (e && e.status ? e.status : "none")
          );
        }
      }

      if (answer) sendAnswer(answer);
    }

    if (buffered && !pendingAnswer && lastToolResult) {
      // Guaranteed compose step: never leave a search answer as a raw
      // results dump when the model produced no text of its own.
      try {
        const compose = await callGroqWithFallback(
          apiKey,
          [{ role: "system", content: systemPrompt(userLang) }]
            .concat(history)
            .concat([
              {
                role: "user",
                content:
                  "Use this information to answer my question now, in " +
                  userLang +
                  ". GROUNDING RULES: use ONLY business names, prices and URLs that appear in the information below; copy every price exactly; never invent a name, price or URL; if a price is not below, say it is not listed online. Cite sources with markdown links using the exact URLs below.\n\n" +
                  lastToolResult.slice(0, 4000),
              },
            ]),
          roundSignal
        );
        if (compose.content) pendingAnswer = compose.content;
      } catch (e) {
        if (e && e.name === "AbortError" && controller.signal.aborted) throw e;
      }
    }

    if (buffered && pendingAnswer) {
      if (codeIntent) {
        const htmlBlock = extractHtmlBlock(pendingAnswer);
        if (htmlBlock) {
          let issues = checkHtmlCode(htmlBlock).concat(runtimeTest(htmlBlock));
          for (let attempt = 0; attempt < 3 && issues.length; attempt++) {
            sendEvent({ status: "Checking and fixing the code..." });
            await recordMistakes(issues);
            try {
              const rewrite =
                attempt === 2
                  ? "\n\nRewrite the file from scratch with this structure: for a 2048 game use a 4x4 CSS grid with 16 cell divs, an init() function that is CALLED on page load, spawnRandomTile() using Math.random, move(direction) with merge-once rules, score display, Restart button, four on-screen direction buttons, arrow keys, and touch swipes. For a messenger use a start screen with a name input, a Create button that generates a code and SHOWS it big with a copy button and ?room=CODE link, a Join input for pasting a code, ?room=CODE auto-join via URLSearchParams, a seen-ids Set for deduplication, and join/leave system lines."
                  : "";
              const repairMessages = [
                { role: "system", content: systemPrompt(userLang) },
                {
                  role: "user",
                  content:
                    "Here is an HTML file you generated. It has these problems:\n- " +
                    issues.join("\n- ") +
                    "\n\nReturn the complete corrected HTML file in a single ```html code block, with one short sentence before it. Fix every problem: every getElementById id must exist in the HTML, all buttons and controls must be wired to handlers, the start/init function must actually be called so the page draws on load, and the JavaScript must run without errors." +
                    rewrite +
                    "\n\n```html\n" +
                    extractHtmlBlock(pendingAnswer) +
                    "\n```",
                },
              ];
              const repaired = await callGroqWithFallback(
                apiKey,
                repairMessages,
                roundSignal
              );
              const repairedHtml = extractHtmlBlock(repaired.content);
              if (repairedHtml && repairedHtml.length > 100) {
                pendingAnswer = pendingAnswer.replace(
                  extractHtmlBlock(pendingAnswer),
                  repairedHtml
                );
                issues = checkHtmlCode(repairedHtml).concat(
                  runtimeTest(repairedHtml)
                );
                if (issues.length) await recordMistakes(issues);
              } else {
                break;
              }
            } catch (e) {
              if (e && e.name === "AbortError" && controller.signal.aborted) throw e;
              break;
            }
          }
          sendEvent({ status: null });
        }
      }
      if (userLang === "Russian") {
        const letters = pendingAnswer.replace(/[^A-Za-z\u0400-\u04FF]/g, "");
        const cyr = (pendingAnswer.match(/[\u0400-\u04FF]/g) || []).length;
        if (letters.length > 40 && cyr / letters.length < 0.3) {
          try {
            const tr = await callGroqWithFallback(
              apiKey,
              [
                {
                  role: "system",
                  content:
                    "You translate answers into Russian. Keep all links, names, and prices exactly as they are. Reply with the translation only.",
                },
                {
                  role: "user",
                  content: "Translate this answer into Russian:\n\n" + pendingAnswer,
                },
              ],
              roundSignal
            );
            if (tr.content) pendingAnswer = tr.content;
          } catch (e) {
            if (e && e.name === "AbortError" && controller.signal.aborted) throw e;
          }
        }
      }
      if (!codeIntent && lastToolResult) {
        pendingAnswer = sanitizeSearchAnswer(pendingAnswer, lastToolResult);
      }
      sendChunked(pendingAnswer);
    }

    if (!sentAny && lastToolResult) {
      sendEvent({ delta: sanitizeSearchAnswer(await composeFromResults(), lastToolResult) });
      sentAny = true;
    }
    if (!sentAny) {
      sendEvent({ error: "empty" });
    }
    sendEvent({ status: null });
    startStream();
    res.write("data: [DONE]\n\n");
  } catch (err) {
    if (err && err.name === "AbortError" && controller.signal.aborted) {
      // Client went away.
    } else if (!streaming) {
      console.error("[echo] request failed, status=" + (err && err.status ? err.status : "none"));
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
      console.error("[echo] stream failed, status=" + (err && err.status ? err.status : "none"));
      try {
        if (!sentAny && lastToolResult) {
          sendEvent({ delta: await composeFromResults() });
          sentAny = true;
        }
        if (!sentAny) {
          sendEvent({
            error: "stream_failed",
            detail: err && err.status ? "groq " + err.status : "network",
          });
        }
        res.write("data: [DONE]\n\n");
      } catch (e) {}
    }
  }
  finished = true;
  try {
    res.end();
  } catch (e) {}
};
