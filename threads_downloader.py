#!/usr/bin/env python3
"""
Threads Video Downloader
------------------------
Download videos from public Threads posts.

Usage:
    python3 threads_downloader.py                      # asks for links one by one
    python3 threads_downloader.py <link> [<link> ...]  # download straight away

Videos are saved to:  ~/Downloads/Threads/
No extra installs needed (Python 3.8+ standard library only).
If yt-dlp is installed it is used as a last-resort fallback.
"""

import html
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

SAVE_DIR = Path.home() / "Downloads" / "Threads"

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Sec-Fetch-Mode": "navigate",
}

POST_RE = re.compile(
    r"threads\.(?:net|com)/(?:@(?P<user>[\w.]+)/post|t)/(?P<code>[\w-]+)", re.I
)


# ---------------------------------------------------------------- helpers
def parse_link(link):
    m = POST_RE.search(link.strip())
    if not m:
        return None
    return m.group("user") or "unknown", m.group("code")


def fetch(url, timeout=20):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", errors="replace")


def clean_url(u):
    """Undo JSON / HTML escaping on a media URL."""
    try:
        u = json.loads(f'"{u}"')          # handles \/ and &
    except Exception:
        u = u.replace("\\/", "/").replace("\\u0026", "&")
    return html.unescape(u)


def dedupe(urls):
    seen, out = set(), []
    for u in urls:
        key = u.split("?")[0]
        if key not in seen:
            seen.add(key)
            out.append(u)
    return out


# ---------------------------------------------------------------- extractors
def from_embed_page(user, code):
    """The /embed page shows only this one post, with plain <video> tags."""
    found = []
    for domain in ("www.threads.com", "www.threads.net"):
        try:
            page = fetch(f"https://{domain}/@{user}/post/{code}/embed")
        except Exception:
            continue
        for tag in re.findall(r"<(?:video|source)\b[^>]*>", page, re.I):
            m = re.search(r'\bsrc="([^"]+)"', tag)
            if m and ".mp4" in m.group(1):
                found.append(clean_url(m.group(1)))
        if found:
            break
    return dedupe(found)


def from_post_page(user, code):
    """The normal post page embeds JSON with "video_versions" lists."""
    for domain in ("www.threads.com", "www.threads.net"):
        try:
            page = fetch(f"https://{domain}/@{user}/post/{code}")
        except Exception:
            continue
        # Only look at the part of the page belonging to this post's code,
        # so videos from replies further down aren't grabbed.
        start = page.find(f'"code":"{code}"')
        chunk = page if start == -1 else page[max(0, start - 200000): start + 200000]
        urls = []
        for block in re.findall(r'"video_versions"\s*:\s*\[(.*?)\]', chunk, re.S):
            m = re.search(r'"url"\s*:\s*"([^"]+)"', block)   # first = best quality
            if m:
                urls.append(clean_url(m.group(1)))
        if urls:
            # The main post appears first; replies come later.
            return dedupe(urls)
    return []


def with_ytdlp(link, user, code):
    exe = shutil.which("yt-dlp")
    if not exe:
        return False
    print("  Trying yt-dlp...")
    out = str(SAVE_DIR / f"threads_{user}_{code}_%(autonumber)s.%(ext)s")
    return subprocess.call([exe, "-o", out, link]) == 0


# ---------------------------------------------------------------- download
def download(url, dest):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=60) as r, open(dest, "wb") as f:
        total = int(r.headers.get("Content-Length") or 0)
        done = 0
        while True:
            buf = r.read(1 << 16)
            if not buf:
                break
            f.write(buf)
            done += len(buf)
            if total:
                pct = done * 100 // total
                print(f"\r  Downloading... {pct:3d}%  ({done/1e6:.1f} MB)", end="")
    print()


def resolve_share(link):
    """Turn a /share/XXXX short link into the real post link."""
    try:
        req = urllib.request.Request(link.strip(), headers=HEADERS)
        with urllib.request.urlopen(req, timeout=20) as r:
            parsed = parse_link(r.geturl())
            if parsed and parsed[0] != "unknown":
                return parsed
            page = r.read().decode("utf-8", errors="replace")
        m = re.search(r"threads\.(?:net|com)\\?/@([\w.]+)\\?/post\\?/([\w-]+)", page)
        if m:
            return m.group(1), m.group(2)
    except Exception:
        pass
    return None


def handle(link):
    parsed = parse_link(link)
    if not parsed and re.search(r"threads\.(?:net|com)/share/", link):
        parsed = resolve_share(link)
    if not parsed:
        print("  That doesn't look like a Threads post link.")
        return False
    user, code = parsed
    if user == "unknown":                      # short /t/CODE link: follow redirect
        try:
            req = urllib.request.Request(link.strip(), headers=HEADERS)
            with urllib.request.urlopen(req, timeout=20) as r:
                user, code = parse_link(r.geturl()) or (user, code)
        except Exception:
            pass
    print(f"  Post {code} by @{user}")

    urls = from_embed_page(user, code) or from_post_page(user, code)
    if not urls:
        if with_ytdlp(link, user, code):
            print(f"  Saved to {SAVE_DIR}")
            return True
        print("  No video found. The post may be private, deleted, image-only,\n"
              "  or Threads changed its page layout.")
        return False

    for i, u in enumerate(urls, 1):
        suffix = f"_{i}" if len(urls) > 1 else ""
        dest = SAVE_DIR / f"threads_{user}_{code}{suffix}.mp4"
        try:
            download(u, dest)
            print(f"  Saved: {dest}")
        except urllib.error.HTTPError as e:
            print(f"  Download failed (HTTP {e.code}).")
            return False
    return True


def main():
    SAVE_DIR.mkdir(parents=True, exist_ok=True)
    links = sys.argv[1:]
    if links:
        for link in links:
            handle(link)
        return
    print("Threads Video Downloader — paste a link and press Enter "
          "(empty line to quit)\n")
    while True:
        try:
            link = input("Link: ").strip()
        except (EOFError, KeyboardInterrupt):
            break
        if not link:
            break
        handle(link)
        print()


if __name__ == "__main__":
    main()
