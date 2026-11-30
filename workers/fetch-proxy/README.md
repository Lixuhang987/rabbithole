# Rabbithole Fetch Proxy

Stateless GET-only proxy for the static web app's URL-open flow.

The frontend uses the upstream link relay by default for academic pages
that block direct browser requests. Set `RABBITHOLE_PROXY_URL` at build time
to use a different relay, or set it to an empty string to disable the build
default. The app sends requests in this form.

```text
https://your-worker.example/?url=https%3A%2F%2Farxiv.org%2Fabs%2F1706.03762
```

Users can still edit the link relay under Settings → Advanced; clearing the field disables
relayed fetches for that browser.

## Allowlist Rationale

The proxy exists only for academic-reading sources that often block browser CORS:

- `arxiv.org`, `www.arxiv.org`: canonical arXiv pages.
- `ar5iv.labs.arxiv.org`, `ar5iv.org`: HTML renderings of arXiv papers.
- `openreview.net`: paper pages commonly used for ML research. Note: OpenReview currently
  fronts requests with a browser-verification challenge, so relayed fetches usually fail
  with an interstitial or 403 — allowlisted in case that changes, but not advertised in
  the app's copy.

It is deliberately not a general web proxy. The handler accepts only GET, strips cookies/auth headers in both directions, caps responses at 25 MB while streaming, passes through only `content-type`, and never logs request or response bodies.
