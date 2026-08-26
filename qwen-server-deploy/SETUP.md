# Qwen fallback — persistent setup for the main server

Tonight's version used Cloudflare's **quick tunnel** (`cloudflared tunnel --url ...`),
which Cloudflare itself warns is not for lasting use — no uptime guarantee, and the
URL changes every time it restarts. That's almost certainly your "tunneling issue."

This guide sets up a **named tunnel** instead: a stable URL that survives restarts,
plus both pieces (the proxy and the tunnel) running as background services that
start automatically with Windows — no terminal window needs to stay open.

## What you need on this machine

- Node.js installed
- Ollama installed, with `qwen3:8b` already pulled (`ollama pull qwen3:8b`)
- A free Cloudflare account (cloudflare.com — no domain purchase required for this)

## Step 1 — Install cloudflared (if not already)

```powershell
winget install --id Cloudflare.cloudflared --accept-source-agreements --accept-package-agreements
```

## Step 2 — Generate a shared secret

This is what stops anyone who finds your tunnel URL from being able to use it —
Ollama itself has no login/password of its own.

```powershell
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

Save this value — you'll need it in Step 5 and again on the Vercel side.

## Step 3 — Log into Cloudflare and create a named tunnel

```powershell
cloudflared tunnel login
```

This opens a browser window — log into (or create) your free Cloudflare account
and authorize cloudflared. Then create the tunnel:

```powershell
cloudflared tunnel create galaxy-qwen
```

This prints a **Tunnel ID** — save it, you need it in Step 4.

## Step 4 — Route a hostname to the tunnel

If you have a domain on Cloudflare, route a subdomain to it:

```powershell
cloudflared tunnel route dns galaxy-qwen qwen.yourdomain.com
```

If you **don't** have a domain, Cloudflare can still give the tunnel a stable
`*.cfargotunnel.com`-style address — run this instead and note the printed URL:

```powershell
cloudflared tunnel info galaxy-qwen
```

Then create a config file so cloudflared knows what to serve. Save this as
`C:\Users\<you>\.cloudflared\config.yml` (replace `<TUNNEL_ID>` with the ID from
Step 3, and `<hostname>` with either your subdomain or the tunnel's own address):

```yaml
tunnel: <TUNNEL_ID>
credentials-file: C:\Users\<you>\.cloudflared\<TUNNEL_ID>.json
ingress:
  - hostname: <hostname>
    service: http://localhost:11500
  - service: http_status:404
```

## Step 5 — Install both pieces as Windows services

**The tunnel** (cloudflared has native service support):

```powershell
cloudflared service install
```

This makes the tunnel start automatically on boot and survive reboots.

**The proxy** — Windows doesn't have a built-in way to run a Node script as a
service, so use Task Scheduler (already on every Windows machine, nothing extra
to install):

1. Open Task Scheduler → Create Task
2. General tab: name it "Qwen Proxy", check "Run whether user is logged on or not"
3. Triggers tab: New → "At startup"
4. Actions tab: New → Program: `node`, Arguments:
   `"C:\path\to\qwen_proxy_server.mjs"`, Start in: the folder containing the script
5. Before saving, set the `QWEN_PROXY_SECRET` environment variable **system-wide**
   (System Properties → Environment Variables → System variables → New), using
   the secret from Step 2 — Task Scheduler won't inherit a variable set only in
   your terminal session.
6. Save, then right-click the task → Run, to start it immediately without a reboot.

## Step 6 — Point the deployed app at the new stable URL

Update the two Vercel environment variables to the new values (replace the old
quick-tunnel URL and, if you generated a new secret, that too):

```bash
vercel env rm QWEN_TUNNEL_URL production
vercel env add QWEN_TUNNEL_URL production
# paste: https://<hostname-from-step-4>

vercel env rm QWEN_PROXY_SECRET production
vercel env add QWEN_PROXY_SECRET production
# paste: the secret from Step 2
```

Then trigger a new deployment so the app picks up the updated values.

## Step 7 — Verify it all works

From ANY machine (not just this one), this should return `{"response":"OK",...}`:

```bash
curl -X POST https://<hostname-from-step-4> \
  -H "Authorization: Bearer <your-secret>" \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3:8b","prompt":"Reply with exactly: OK","stream":false,"think":false,"options":{"temperature":0,"num_predict":20}}'
```

If that works, restart the machine once to confirm both services actually
survive a reboot — that's the whole point of this setup versus tonight's version.

## Reality check, unchanged from before

This still only works while this machine is on and Ollama is running. A named
tunnel and Windows services make it *reliable while the machine is up* — they
don't make the app independent of this machine. If it's ever off, the Qwen
fallback simply isn't available (the app still works normally through Groq).
