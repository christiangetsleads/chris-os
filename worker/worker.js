/* =====================================================================
   CHRIS·OS AI proxy — Cloudflare Worker
   ---------------------------------------------------------------------
   Holds the Anthropic API key as a Worker secret and proxies
   POST /v1/messages so the key never ships to the browser.

   Deploy:  see README.md in this folder.
   Secret:  wrangler secret put ANTHROPIC_API_KEY
   ===================================================================== */

const ALLOWED_ORIGINS = [
  "https://chris-os.com",
  "https://www.chris-os.com",
  "http://localhost:8000",   // local dev (python -m http.server)
  "http://127.0.0.1:8000",
];

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "access-control-allow-origin": allow,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    "vary": "origin",
  };
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get("origin") || "";
    const cors = corsHeaders(origin);

    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ error: { message: "POST only" } }), {
        status: 405, headers: { "content-type": "application/json", ...cors },
      });
    }
    if (!env.ANTHROPIC_API_KEY) {
      return new Response(JSON.stringify({ error: { message: "Worker missing ANTHROPIC_API_KEY secret" } }), {
        status: 500, headers: { "content-type": "application/json", ...cors },
      });
    }

    // Cap request body size (~200KB is far more than a day's schedule needs)
    const body = await req.text();
    if (body.length > 200_000) {
      return new Response(JSON.stringify({ error: { message: "Request too large" } }), {
        status: 413, headers: { "content-type": "application/json", ...cors },
      });
    }

    const upstream = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body,
    });

    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: { "content-type": "application/json", ...cors },
    });
  },
};
