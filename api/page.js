// Echo published-page server (Vercel serverless function).
// Serves pages stored by api/publish.js at /p/<id> (see vercel.json rewrite).
// Pages live in the echo GitHub repository under data/pages/ and are read
// through the GitHub Contents API (token from the GITHUB_TOKEN env var).

const GH_REPO = process.env.GITHUB_REPO || "getyoursite01-lang/echo";
const GH_BRANCH = process.env.GITHUB_BRANCH || "main";

async function ghReadText(path) {
  const token = process.env.GITHUB_TOKEN || "";
  if (!token) return null;
  try {
    const url =
      "https://api.github.com/repos/" +
      GH_REPO +
      "/contents/" +
      path.split("/").map(encodeURIComponent).join("/") +
      "?ref=" +
      encodeURIComponent(GH_BRANCH);
    const res = await fetch(url, {
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "echo-storage",
      },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return Buffer.from(String(data.content || "").replace(/\n/g, ""), "base64").toString("utf8");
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
  if (!/^[a-z0-9]{4,16}$/.test(id) || !process.env.GITHUB_TOKEN) {
    notFound(res);
    return;
  }
  try {
    const html = await ghReadText("data/pages/" + id + ".html");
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
