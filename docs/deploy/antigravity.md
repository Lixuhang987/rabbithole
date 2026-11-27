# Antigravity setup

Install Google's Antigravity CLI and sign in once:

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy
```

Select **Antigravity** in Model settings after pairing the bridge. The bridge
discovers model and reasoning choices from `agy models`. Images are not
available in this backend yet.

The bridge finds `agy` on its PATH. Set `RABBITHOLE_BRIDGE_ANTIGRAVITY_BIN` if
the bridge service needs an explicit executable path. Credentials and native
conversation history remain in Antigravity's normal Gemini home (`GEMINI_HOME`,
default `~/.gemini`). A background bridge service must receive the same PATH,
Gemini home, and credential access as the shell where Antigravity is signed in.

## Native conversations

Generation uses the official CLI's headless stream format. For an article Ask,
the bridge opens its native conversation and issues `/fork`, then verifies that
the child conversation was written to Antigravity's local conversation store
before sending the Ask. Fork operations serialize so sibling Asks cannot claim
each other's session IDs. A completed child remains available after bridge
restart.

Antigravity does not currently expose native fork in headless mode or ACP. The
interactive `/fork` command and local conversation database are therefore the
fork integration seam; a CLI update can change it. Missing or unrecognized
history fails explicitly rather than replaying transcript text. Keep the
Antigravity conversation store when reopening saved Rabbithole articles.

This backend sends text and supports read-only local file access within the
canvas folder, `read_image` for `/docs/` images, configured haiku.rag tools, and
the explicitly configured Ego browser skill. Rabbithole writes its MCP allowlist
to a bridge-owned workspace profile; the user's global MCP configuration stays
unchanged, and known global/plugin MCP servers receive explicit deny rules.
Shell commands, writes, and URL tools remain denied. The CLI still loads its
own non-MCP plugins and hooks; review those in Antigravity because they may
contribute behavior outside Rabbithole's MCP allowlist. Restart Bridge after
changing the executable, authentication, MCP setup, or Gemini home.
See [Local operation](local-dev.md).
