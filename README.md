# Threads, X & Instagram Video Saver

Save videos from public Threads, X (Twitter) and Instagram posts — from a clean web app, or in one tap from the iPhone share sheet.

- **Web app** (`index.html`) — hosted free on GitHub Pages
- **Worker** (`worker.js`) — tiny Cloudflare Worker that reads the Threads post (browsers can't read Threads directly)
- **iPhone Shortcuts** — share a post → video goes to Photos
- **Desktop script** (`threads_downloader.py`) — works on its own, no setup

---

## 1. Deploy the Worker (one time, ~3 min, free)

1. Go to **dash.cloudflare.com** and sign up / log in.
2. **Workers & Pages → Create → Create Worker** → name it `threads-saver` → **Deploy**.
3. Click **Edit code**, delete everything, paste the contents of `worker.js`, click **Deploy**.
4. Copy your Worker address, e.g. `https://threads-saver.mwongmanhei.workers.dev`.

Check: opening that address should show `{"ok":true,...}`.

## 2. Turn on the web app (GitHub Pages)

1. In this repo: **Settings → Pages → Source: Deploy from a branch → `main` / root → Save**.
2. After a minute the app is at `https://marcus1216.github.io/threads-downloader/`.
3. Open it, tap the **gear icon**, paste your Worker address, **Save**.
   *(Or edit `DEFAULT_API` near the top of the script in `index.html` so every device has it.)*

Tip: in Safari, **Share → Add to Home Screen** to make it look like an app.

## 3. iPhone Shortcuts

Open the **Shortcuts** app → **+** to create a new shortcut. Tap the **ⓘ** (or the shortcut name) → turn on **Show in Share Sheet**, and set it to receive **URLs** and **Text**.

### Shortcut A — "Save Threads Video" (straight to Photos, recommended)

| # | Action | Setting |
|---|--------|---------|
| 1 | **Receive** *URLs, Text* **from Share Sheet** | If there's no input: **Get Clipboard** |
| 2 | **URL Encode** | *Shortcut Input* |
| 3 | **Text** | `https://threads-saver.mwongmanhei.workers.dev/video?url=` then insert *URL Encoded Text* |
| 4 | **Get Contents of URL** | *Text* |
| 5 | **Save to Photo Album** | *Contents of URL* → Recents |
| 6 | **Show Notification** | `Saved to Photos ✓` |

Use it: in Threads tap **Share** (paper plane) → **More / Share via…** → **Save Threads Video**.
You can also copy a link and run the shortcut from the home screen — it uses the clipboard.
Posts with several videos: add `&i=2`, `&i=3` to the Text in step 3 for the others, or use Shortcut B.

### Shortcut B — "Open in Threads Saver" (opens the web app)

| # | Action | Setting |
|---|--------|---------|
| 1 | **Receive** *URLs, Text* **from Share Sheet** | If there's no input: **Get Clipboard** |
| 2 | **URL Encode** | *Shortcut Input* |
| 3 | **Text** | `https://marcus1216.github.io/threads-downloader/?url=` then insert *URL Encoded Text* |
| 4 | **Open URLs** | *Text* |

The app opens and fetches the video automatically; tap **Save to Photos**.

## 4. Desktop script (optional)

```bash
python3 threads_downloader.py            # paste links one by one
python3 threads_downloader.py <link>     # or pass links directly
```

Saves to `~/Downloads/Threads/`. No installs needed.

---

## Troubleshooting

- **"No video found"** — the post is private, deleted, photo-only, or Threads changed its pages.
- **"Couldn't reach your Worker"** — check the address in Settings (must start with `https://`).
- **Shortcut saves a tiny file / fails** — open the Worker link from step 3 in Safari to see the error message.

For personal use only. Respect creators — ask before reposting.
