/**
 * Threads, X & Instagram Downloader — Cloudflare Worker (free plan is plenty)
 *
 * Endpoints
 *   GET /api?url=<Threads, X or Instagram link>  -> JSON list of videos in the post
 *   GET /video?url=<Threads, X or Instagram link>&i=1 -> the video file itself (for iPhone Shortcuts)
 *   GET /dl?u=<video cdn url>&name=<file.mp4> -> proxies a video file as a download
 *
 * Deploy: dash.cloudflare.com → Workers & Pages → Create → "Hello World" worker
 *         → Edit code → paste this file → Deploy.
 */

const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

const POST_RE = /threads\.(?:net|com)\/(?:@([\w.]+)\/post|t)\/([\w-]+)/i;
const IG_RE = /instagram\.com\/(?:[\w.]+\/)?(?:reels?|p|tv)\/([\w-]+)/i;
const X_RE = /(?:^|[/.])(?:x|twitter)\.com\/(?:([\w]+)\/status(?:es)?|i\/(?:web\/)?status)\/(\d+)/i;

// Only these hosts can be proxied, so the worker can't be abused as an open proxy.
const ALLOWED_MEDIA = /(^|\.)(cdninstagram\.com|fbcdn\.net|video\.twimg\.com)$/i;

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
      if (url.pathname === "/igdebug") return json(await igDebug(url.searchParams.get("code")));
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
      return json({ ok: true, usage: "/api?url=<Threads, X or Instagram link>" });
    } catch (err) {
      return json({ error: err.message || String(err) }, err.status || 400);
    }
  },
};

/* ------------------------------------------------------------------ core */

async function findVideos(link) {
  if (!link) throw httpError("Paste a Threads, X or Instagram link.", 400);
  link = link.trim();
  if (X_RE.test(link)) return findXVideos(link);
  if (IG_RE.test(link)) return findIgVideos(link);
  let m = link.match(POST_RE);
  const isShare = /threads\.(?:net|com)\/share\//i.test(link);
  if (!m && !isShare) throw httpError("That doesn't look like a Threads, X or Instagram link.", 400);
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

/* ------------------------------------------------------------------ X */

// Uses X's public embed service (what websites use to show embedded posts).
async function findXVideos(link) {
  const [, handle, id] = link.match(X_RE);
  const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
  const r = await fetch(
    `https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=${token}&lang=en`,
    { headers: { "User-Agent": UA, Accept: "application/json" } }
  );
  if (r.status === 404) throw httpError("Post not found. It may be deleted or from a private account.", 404);
  if (!r.ok) throw httpError(`X didn't answer (${r.status}). Try again in a moment.`, 502);
  const data = await r.json().catch(() => ({}));
  if (data.__typename === "TweetTombstone") {
    throw httpError("X won't show this post publicly (private, age-restricted or removed).", 404);
  }

  const media = [
    ...(data.mediaDetails || []),
    ...((data.quoted_tweet && data.quoted_tweet.mediaDetails) || []),
  ];
  const urls = [];
  for (const m of media) {
    const variants = ((m.video_info && m.video_info.variants) || [])
      .filter((v) => v.content_type === "video/mp4" && v.url);
    if (!variants.length) continue;
    variants.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0)); // best quality first
    urls.push(variants[0].url);
  }
  const list = dedupe(urls);
  if (!list.length) throw httpError("No video found in this X post.", 404);

  const user = (data.user && data.user.screen_name) || handle || "x";
  const videos = list.map((u, i) => ({
    url: u,
    filename: `x_${user}_${id}${list.length > 1 ? "_" + (i + 1) : ""}.mp4`,
  }));
  return { source: "x", user, code: id, count: videos.length, videos };
}

/* ------------------------------------------------------------------ Instagram */

const DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function findIgVideos(link) {
  const code = link.match(IG_RE)[1];
  let found = await igFromGraphql(code);
  if (!found.urls.length) found = await igFromEmbed(code);
  if (!found.urls.length) {
    throw httpError(
      "No video found. The post may be private, a photo, or Instagram blocked the request — try again in a minute.",
      404
    );
  }
  const user = found.user || "instagram";
  const videos = found.urls.map((u, i) => ({
    url: u,
    filename: `ig_${user}_${code}${found.urls.length > 1 ? "_" + (i + 1) : ""}.mp4`,
  }));
  return { source: "instagram", user, code, count: videos.length, videos };
}

// Instagram's own web API for a single post (works without login for public posts).
async function igFromGraphql(code) {
  try {
    const variables = JSON.stringify({
      shortcode: code,
      fetch_tagged_user_count: null,
      hoisted_comment_id: null,
      hoisted_reply_id: null,
    });
    const r = await fetch("https://www.instagram.com/graphql/query", {
      method: "POST",
      headers: {
        "User-Agent": DESKTOP_UA,
        "Content-Type": "application/x-www-form-urlencoded",
        "X-IG-App-ID": "936619743392459",
        "X-FB-Friendly-Name": "PolarisPostActionLoadPostQueryQuery",
        "X-ASBD-ID": "129477",
        Referer: `https://www.instagram.com/reel/${code}/`,
        Accept: "*/*",
      },
      body:
        "variables=" + encodeURIComponent(variables) + "&doc_id=8845758582119845&server_timestamps=true",
    });
    if (!r.ok) return { urls: [] };
    const data = await r.json().catch(() => ({}));
    const media = (data.data && (data.data.xdt_shortcode_media || data.data.shortcode_media)) || null;
    if (!media) return { urls: [] };
    const urls = [];
    const kids = (media.edge_sidecar_to_children && media.edge_sidecar_to_children.edges) || [];
    if (kids.length) {
      for (const k of kids) if (k.node && k.node.video_url) urls.push(k.node.video_url);
    } else if (media.video_url) {
      urls.push(media.video_url);
    }
    return { urls: dedupe(urls), user: media.owner && media.owner.username };
  } catch (_) {
    return { urls: [] };
  }
}

// Fallback: the public embed page sometimes includes the video address.
async function igFromEmbed(code) {
  try {
    const r = await fetch(`https://www.instagram.com/p/${code}/embed/captioned/`, {
      headers: { "User-Agent": DESKTOP_UA, Accept: "text/html" },
    });
    if (!r.ok) return { urls: [] };
    const page = await r.text();
    const urls = [];
    // video_url inside (possibly double-escaped) JSON
    for (const m of page.matchAll(/video_url\\*"\s*:\s*\\*"(https?:[^"]+?)\\*"/g)) urls.push(unescapeDeep(m[1]));
    // or a plain <video src="...">
    for (const m of page.matchAll(/<video[^>]+src="([^"]+)"/g)) urls.push(unescapeDeep(m[1]));
    const um = page.match(/"username\\*"\s*:\s*\\*"([\w.]+)/) || page.match(/class="UsernameText"[^>]*>([\w.]+)</);
    return { urls: dedupe(urls.filter((u) => /^https:\/\//.test(u))), user: um && um[1] };
  } catch (_) {
    return { urls: [] };
  }
}

async function igDebug(code) {
  const out = {};
  const variables = JSON.stringify({ shortcode: code, fetch_tagged_user_count: null, hoisted_comment_id: null, hoisted_reply_id: null });
  let r = await fetch("https://www.instagram.com/graphql/query", {
    method: "POST",
    headers: { "User-Agent": DESKTOP_UA, "Content-Type": "application/x-www-form-urlencoded", "X-IG-App-ID": "936619743392459",
      "X-FB-Friendly-Name": "PolarisPostActionLoadPostQueryQuery", "X-ASBD-ID": "129477", Referer: `https://www.instagram.com/reel/${code}/`, Accept: "*/*" },
    body: "variables=" + encodeURIComponent(variables) + "&doc_id=8845758582119845&server_timestamps=true",
  });
  let t = await r.text();
  out.gql = { status: r.status, len: t.length, head: t.slice(0, 600) };
  r = await fetch(`https://www.instagram.com/p/${code}/embed/captioned/`, { headers: { "User-Agent": DESKTOP_UA, Accept: "text/html" } });
  t = await r.text();
  const i = t.indexOf("video_url"); const j = t.indexOf("<video");
  out.embed = { status: r.status, len: t.length, title: (t.match(/<title>[^<]*/) || [""])[0], videoUrlAt: i, videoUrlCtx: i > -1 ? t.slice(i - 40, i + 260) : "", videoTagAt: j, videoTagCtx: j > -1 ? t.slice(j, j + 300) : "", hasMp4: (t.match(/\.mp4/g) || []).length };
  r = await fetch(`https://www.instagram.com/api/v1/media/${code}/info/`, { headers: { "User-Agent": DESKTOP_UA, "X-IG-App-ID": "936619743392459" } });
  t = await r.text();
  out.v1 = { status: r.status, head: t.slice(0, 200) };
  return out;
}

function unescapeDeep(s) {
  for (let i = 0; i < 3; i++) {
    s = s.replace(/\\+\//g, "/").replace(/\\+u0026/g, "&").replace(/&amp;/g, "&");
  }
  return s;
}

/* ------------------------------------------------------------------ Threads helpers */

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
    throw httpError("Only Threads, X or Instagram video links can be downloaded.", 403);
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
