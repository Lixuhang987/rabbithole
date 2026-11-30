# Local development and agent bridge

This installation uses `npm run dev` for the frontend and the existing launchd
bridge service for persistence and generation. See
[backend setup](../06-deploy.md) for operating details shared by all backends.

## Run the frontend

```bash
cd /Users/mu9/proj/rabbithole
npm run dev
```

Open `http://localhost:3000`. NGINX is no longer used. The development server binds
to loopback, builds into a temporary directory and reloads open pages after a
successful frontend build. Failed builds print errors and retain the previous
page. Stop it with Ctrl+C. Use `npm run dev -- --port 3001` to select another port.

Reloads replace page state, including unsent input; finish active answers before
editing frontend code. This is full page reload, not state-preserving module HMR.
Changes to the development server itself require restarting the command.
Run `npm run build` to generate static assets in `web/dist/`.

Keep the existing origin: `localhost:3000` and `127.0.0.1:3000` have separate
pairing/preferences. Changing a port also changes the origin and needs pairing.
Pairing to the same bridge exposes the same disk-backed documents.

## Import a local document

In **Paste text or Markdown**, choose **Import PDF or Word**. Export PowerPoint
presentations as PDF before importing; keep the original if you need notes,
hidden slides, or animations. PDF pages with complex graphics keep a page image
alongside any selectable text. Scanned pages keep a page image without OCR.
Identical text lines found on at least half of the pages (and at least two pages)
are omitted from the draft regardless of position. Page images are unchanged.
Parsing runs in the browser. Edit the draft before creating the article. Review
any extraction warnings: PDF figures are placed approximately in reading order,
and complex graphics can fall back to a page image. OCR and Office layout
reproduction are not supported.

The paired local Bridge automatically saves extracted images under
`~/.rabbithole/images/imports/` (or `$RABBITHOLE_DIR/images/imports/`). No ZIP or
confirmation is needed. Set the same absolute `RABBITHOLE_IMAGE_DIR` in the dev
server and Bridge environments to use a different root. `/docs/` paths are
relative to that root and work in both the local frontend and `read_image`.
Moving or deleting the files breaks those references; deleting a draft or
article does not remove the files. If saving fails, the existing draft is kept.

For local static serving, `npm run build -- --local-images` copies supported
regular files into the `/docs/` mount in `web/dist/`. Keep the image root outside build outputs
and serve `/docs/` as static files rather than falling back to the app page.
Rebuild after changing the directory. The default build omits these files.
Frozen HTML export rejects articles containing local image references.

## Keep the bridge running

The launch agent `~/Library/LaunchAgents/local.rabbithole.bridge.plist` runs this
checkout's `bin/rabbithole.js` with `bridge --no-open` on `127.0.0.1:41414`. It starts at
login and restarts on exit. Do not launch a duplicate on the same port. Without
that managed service, run `node bin/rabbithole.js bridge --no-open` separately.

Backend edits still require Restart Bridge in Model settings after active answers
finish. CLI launcher updates require restarting the launch agent:

```bash
launchctl kickstart -k "gui/$(id -u)/local.rabbithole.bridge"
```

The service needs explicit PATH, proxy and provider credential variables; it does
not inherit terminal exports. This installation uses proxy ports 7897 and excludes
`localhost,127.0.0.1,::1` through `NO_PROXY` and `no_proxy`. Keep the local proxy
running. Codex's provider `env_key` must also be supplied by the private plist,
which should remain mode `0600`. Never commit or share it. After changing the
plist's environment, unload and reload it; kickstart does not reread it:

```bash
launchctl bootout "gui/$(id -u)" ~/Library/LaunchAgents/local.rabbithole.bridge.plist
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/local.rabbithole.bridge.plist
```

## Pair and verify

Open Model settings, paste the pairing link or token, and click Connect. For this
installation, copy the token with `cat ~/.rabbithole/bridge-token | pbcopy`.
Pairing is separate from Codex authentication; providers requiring login use
`codex login`, `opencode auth login`, `copilot login`, `claude auth login`, or
launch `agy` and complete Google sign-in. Antigravity uses its official CLI
credentials and native conversation store.
Choose the backend in Model settings. See [Codex isolation](codex-ego-browser.md),
[OpenCode setup](opencode.md), [Copilot setup](copilot.md), [Claude Code setup](claude-code.md), and
[Antigravity setup](antigravity.md).

Ordinary restarts retain pairing and disk documents under `~/.rabbithole/`.
`--new-token` invalidates pairings. Preserve that data directory and native backend
history. The private log `~/.rabbithole/bridge-launchd.log` contains the pairing
token; redact it before sharing.

```bash
curl --noproxy '*' -I http://localhost:3000/
curl --noproxy '*' -fsS http://127.0.0.1:41414/bridge/ping
```

Confirm Connected and the selected backend is ready in the browser. An actual answer requiring
current information verifies backend/search connectivity; HTTP health and model
listing alone do not. If answers time out, check the managed bridge's proxy and
credential environment. If backend behavior is old, restart the bridge.
