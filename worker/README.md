# CHRIS·OS AI proxy (Cloudflare Worker)

A ~60-line proxy that holds your Anthropic API key server-side and forwards
`POST /v1/messages` to Anthropic. The browser never sees the key.

## One-time deploy (free tier, ~3 minutes)

```bash
# 1. Install wrangler (Cloudflare's CLI) and log in
npm install -g wrangler
wrangler login

# 2. From this folder, deploy the worker
cd worker
wrangler deploy

# 3. Store your Anthropic API key as a secret (paste it when prompted)
#    Get a key at https://console.anthropic.com/settings/keys
wrangler secret put ANTHROPIC_API_KEY
```

`wrangler deploy` prints your Worker URL, e.g.

```
https://chris-os-ai.<your-subdomain>.workers.dev
```

## Point the app at it

Open **chris-os.com → AI tab → AI settings**, paste the Worker URL into
**"Worker endpoint"**, and hit **Save settings**. That's it — the Rearrange,
Fill-with-AI, and Weekly Review features are live.

## Notes

- CORS is locked to `chris-os.com` (+ localhost for dev). To serve another
  domain, edit `ALLOWED_ORIGINS` in `worker.js` and redeploy.
- Models are chosen client-side in AI settings (Sonnet 5 for rearrange/review,
  Haiku 4.5 for fill-block by default).
- Free tier limits (100k requests/day) are far beyond personal use.
