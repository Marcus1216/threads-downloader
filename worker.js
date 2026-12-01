/**
 * Threads Downloader — Cloudflare Worker (free plan is plenty)
 *
 * Endpoints
 *   GET /api?url=<threads post link>          -> JSON list of videos in the post
 *   GET /video?url=<threads post link>&i=1    -> the video file itself (for iPhone Shortcuts)
 *   GET /dl?u=<video cdn url>&name=<file.mp4> -> proxies a video file as a download
 *
 * Deploy: dash.cloudflare.com → Workers & Pages → Create → "Hello World" worker
 *         → Edit code → paste this file → Deploy.
 */

const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

const POST_RE = /threads\.(?:net|com)\/(?:@([\w.]+)\/post|t)\/([\w-]+)/i;

// Only these hosts can be proxied, so the worker can't be abused as an open proxy.
const ALLOWED_MEDIA = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Expose-Headers": "Content-Disposition, Content-Length",
};

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api") return json(await findVideos(url.searchParams.get("url")));
      if (url.pathname === "/video") {
        const info = await findVideos(url.searchParams.get("url"));
        const i = Math.max(1, parseInt(url.searchParams.get("i") || "1", 10)) - 1;
        const v = info.videos[i] || info.videos[0];
        return await proxyMedia(v.url, v.filename);
      }
      if (url.pathname === "/dl") {
        return await proxyMedia(url.searchParams.get("u"), url.searchParams.get("name") || "threads.mp4");
      }
      return json({ ok: true, usage: "/api?url=<threads link>" });
    } catch (err) {
      return json({ error: err.message || String(err) }, err.status || 400);
    }
  },
};

/* ------------------------------------------------------------------ core */

async function findVideos(link) {
  if (!link) throw httpError("Paste a Threads post link.", 400);
  link = link.trim();
  let m = link.match(POST_RE);
  const isShare = /threads\.(?:net|com)\/share\//i.test(link);
  if (!m && !isShare) throw httpError("That doesn't look like a Threads post link.", 400);
  let user = m && m[1];
  let code = m && m[2];

  // Short links (/share/XXXX or /t/CODE): follow them to the real post link.
  if (!user) {
    const real = await resolveShortLink(link);
    if (real) [, user, code] = real;
    if (!code) throw httpError("Couldn't open that share link. Try copying the link again.", 400);
  }
  user = user || "threads";

  let urls = await fromEmbed(user, code);
  if (!urls.length) urls = await fromPostPage(user, code);
  if (!urls.length) {
    throw httpError(
      "No video found. The post may be private, deleted, photo-only, or Threads changed its pages.",
      404
    );
  }

  const videos = urls.map((u, i) => ({
    url: u,
    filename: `threads_${user}_${code}${urls.length > 1 ? "_" + (i + 1) : ""}.mp4`,
  }));
  return { user, code, count: videos.length, videos };
}

async function resolveShortLink(link) {
  try {
    const r = await fetch(link, { headers: { "User-Agent": UA, Accept: "text/html" }, redirect: "follow" });
    const direct = r.url.match(POST_RE);
    if (direct && direct[1]) return direct;
    // Some short links redirect in the page itself: read the canonical post link.
    const page = await r.text();
    const tag = page.match(/<(?:link[^>]+rel="canonical"|meta[^>]+property="og:url")[^>]*>/i);
    const href = tag && tag[0].match(/(?:href|content)="([^"]+)"/i);
    const fromPage = href && href[1].match(POST_RE);
    if (fromPage && fromPage[1]) return fromPage;
    const any = page.match(/threads\.(?:net|com)\\?\/@([\w.]+)\\?\/post\\?\/([\w-]+)/i);
    if (any) return any;
  } catch (_) {}
  return null;
}

async function getPage(path) {
  for (const domain of ["www.threads.com", "www.threads.net"]) {
    try {
      const r = await fetch(`https://${domain}${path}`, {
        headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9", Accept: "text/html" },
      });
      if (r.ok) return await r.text();
    } catch (_) {}
  }
  return "";
}

// The /embed page shows just this post with plain <video>/<source> tags.
async function fromEmbed(user, code) {
  const page = await getPage(`/@${user}/post/${code}/embed`);
  const out = [];
  for (const tag of page.match(/<(?:video|source)\b[^>]*>/gi) || []) {
    const s = tag.match(/\bsrc="([^"]+)"/i);
    if (s && s[1].includes(".mp4")) out.push(cleanUrl(s[1]));
  }
  return dedupe(out);
}

// The normal post page carries JSON with "video_versions" arrays.
async function fromPostPage(user, code) {
  const page = await getPage(`/@${user}/post/${code}`);
  const at = page.indexOf(`"code":"${code}"`);
  const chunk = at === -1 ? page : page.slice(Math.max(0, at - 200000), at + 200000);
  const out = [];
  for (const block of chunk.matchAll(/"video_versions"\s*:\s*\[(.*?)\]/gs)) {
    const u = block[1].match(/"url"\s*:\s*"([^"]+)"/);
    if (u) out.push(cleanUrl(u[1]));
  }
  return dedupe(out);
}

async function proxyMedia(target, filename) {
  let u;
  try {
    u = new URL(target);
  } catch {
    throw httpError("Bad video link.", 400);
  }
  if (u.protocol !== "https:" || !ALLOWED_MEDIA.test(u.hostname)) {
    throw httpError("Only Threads/Instagram video links can be downloaded.", 403);
  }
  const r = await fetch(u.toString(), { headers: { "User-Agent": UA } });
  if (!r.ok) throw httpError(`Video server said ${r.status}. Try fetching the post again.`, 502);
  const safe = (filename || "threads.mp4").replace(/[^\w.-]/g, "_");
  const headers = new Headers(CORS);
  headers.set("Content-Type", r.headers.get("Content-Type") || "video/mp4");
  headers.set("Content-Disposition", `attachment; filename="${safe}"`);
  const len = r.headers.get("Content-Length");
  if (len) headers.set("Content-Length", len);
  return new Response(r.body, { headers });
}

/* ------------------------------------------------------------------ utils */

function cleanUrl(s) {
  try {
    s = JSON.parse(`"${s}"`);
  } catch {
    s = s.replace(/\\\//g, "/").replace(/\x5cu0026/g, "&");
  }
  return s.replace(/&amp;/g, "&");
}

function dedupe(list) {
  const seen = new Set();
  return list.filter((u) => {
    const k = u.split("?")[0];
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function httpError(message, status) {
  const e = new Error(message);
  e.status = status;
  return e;
}
