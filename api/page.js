// Echo published-page server (Vercel serverless function).
// Serves pages stored by api/publish.js at /p/<id> (see vercel.json rewrite).

const BLOB_API = "https://blob.vercel-storage.com";

function blobBase() {
  const id = process.env.BLOB_STORE_ID;
  return id
    ? "https://" + String(id).toLowerCase() + ".public.blob.vercel-storage.com"
    : null;
}

async function blobReadText(pathname) {
  const base = blobBase();
  if (!base) return null;
  try {
    const res = await fetch(base + "/" + pathname + "?t=" + Date.now());
    if (!res.ok) return null;
    return await res.text();
  } catch (e) {
    return null;
  }
}

function addBadge(html) {
  const badge =
    '<a href="https://echo-lilac-iota.vercel.app/" target="_blank" rel="noopener" ' +
    'style="position:fixed;right:12px;bottom:12px;z-index:99999;background:#1f1e1c;color:#fff;' +
    'font:500 12.5px -apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif;padding:7px 12px;' +
    'border-radius:999px;text-decoration:none;box-shadow:0 4px 16px rgba(0,0,0,.25);opacity:.92">' +
    "Made with Echo</a>";
  const idx = html.toLowerCase().lastIndexOf("</body>");
  if (idx === -1) return html + badge;
  return html.slice(0, idx) + badge + html.slice(idx);
}

function notFound(res) {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("X-Robots-Tag", "noindex");
  res.status(404).send(
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
      "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
      "<title>Page not found - Echo</title></head>" +
      "<body style=\"font-family:-apple-system,Segoe UI,Arial,sans-serif;background:#faf9f7;color:#1f1e1c;" +
      "display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0\">" +
      "<div style=\"text-align:center;padding:24px\"><h1 style=\"font-weight:500\">Page not found</h1>" +
      "<p>This page does not exist or was deleted.</p>" +
      "<p><a href=\"https://echo-lilac-iota.vercel.app/\" style=\"color:#c05f3c\">Open Echo</a></p></div></body></html>"
  );
}

module.exports = async function handler(req, res) {
  const id = String((req.query && req.query.id) || "");
  if (!/^[a-z0-9]{4,16}$/.test(id) || !process.env.BLOB_READ_WRITE_TOKEN) {
    notFound(res);
    return;
  }
  try {
    const html = await blobReadText("pages/" + id + ".html");
    if (!html) {
      notFound(res);
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("X-Robots-Tag", "noindex");
    res.setHeader("Cache-Control", "public, max-age=60");
    res.status(200).send(addBadge(html));
  } catch (err) {
    notFound(res);
  }
};
