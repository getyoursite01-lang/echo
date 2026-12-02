# Echo

**A free AI chat website that anyone can open and use. No sign-up, no accounts.**

👉 Try it: **https://echo-lilac-iota.vercel.app/**
Mirror: https://getyoursite01-lang.github.io/echo/

Echo is a small Claude-style chat app with agent tools. It runs entirely on free tiers: a static page plus serverless functions, powered by free Groq models.

## What Echo can do

- **Chat** in any language, with answers streaming in as they are written
- **Search the web** and read pages, then answer with source links, so it can handle current prices, news, and local questions
- **Build websites**: ask for a site and Echo writes one complete HTML file with inline CSS and JavaScript
- **Publish websites**: press **Publish** under the code and get a real public link (`/p/<id>`). You can update or delete your published pages later; your published sites are listed in the sidebar
- **Preview and download code**: preview generated pages in the chat, open them full-screen, copy code, or download any code block as a file
- **Generate images** from a description, right in the chat
- **Calculate** exactly instead of guessing arithmetic
- **Keep multiple chats**: a sidebar with your conversations, saved in your browser. Chats and published-site keys never leave your device

## How it works

- **Frontend**: one static `index.html` (plus `config.js`), served by GitHub Pages and Vercel. Chat history lives in the browser's localStorage.
- **Backend**: Vercel serverless functions in `api/`:
  - `api/chat.js` streams replies from Groq (primary model `openai/gpt-oss-120b`, fallback `openai/gpt-oss-20b`) and runs the agent tools: web search (DuckDuckGo), page reading, image generation (Pollinations), and a calculator.
  - `api/publish.js` stores published pages in Vercel Blob. Each page gets a secret token; only its SHA-256 hash is stored, and updates/deletes require the token.
  - `api/page.js` serves published pages at `/p/<id>` with a small "Made with Echo" badge.
- **Secrets**: the Groq API key exists only as the `GROQ_API_KEY` environment variable in Vercel. It is never in this repo or in the browser.

## Free-tier limits (shared by all visitors)

The Groq free plan allows about 1,000 requests and 200K tokens per day across all visitors combined, so at busy times Echo may ask you to try again later. Published pages are capped at 300 KB of HTML each.

## Run your own copy

1. Fork this repo.
2. Get a free Groq API key at https://console.groq.com (no credit card needed).
3. Import the repo into Vercel (framework preset: Other).
4. In Vercel project settings, add the environment variable `GROQ_API_KEY` with your key.
5. For publishing, create a Blob store in the project's Storage tab and connect it to the project (this adds `BLOB_READ_WRITE_TOKEN` automatically).
6. Point `config.js` at your deployment's `/api/chat` URL if you also serve the page from somewhere else (for example GitHub Pages).

## Updates

Edit the files in this repo; Vercel and GitHub Pages redeploy automatically.

Built with Muse.
