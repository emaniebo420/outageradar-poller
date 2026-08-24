# OutageRadar poller — Phase 1

This is the foundation piece from the Playbook: a Cloudflare Worker that checks
every vendor in your Supabase `vendors` table every 5 minutes and records
status changes. No UI yet — Phase 2 is the dashboard that reads this data.

By the end of this README you'll have real rows updating in Supabase every 5
minutes, for $0.

## Prerequisites

- Node.js 18+ and npm
- A free [Supabase](https://supabase.com) account
- A free [Cloudflare](https://dash.cloudflare.com/sign-up) account

## 1. Create the Supabase project

1. [supabase.com/dashboard](https://supabase.com/dashboard) → **New project**. Pick any name/region, generate a database password (save it somewhere — you won't need it for this phase, but you will later).
2. Once it's provisioned: **SQL Editor** (left sidebar) → **New query** → paste the full contents of [`supabase/schema.sql`](./supabase/schema.sql) → **Run**.
3. New query again → paste [`supabase/seed.sql`](./supabase/seed.sql) → **Run**. It'll say "Success. No rows returned" — that's normal for a plain `INSERT` with no `RETURNING` clause, not a sign it did nothing. Confirm the real result in **Table Editor → vendors**: you should see 11 rows.
4. **Project Settings → API Keys**. Copy two values, you'll need them in step 3:
   - **Project URL** (looks like `https://xxxxxxxxxxxx.supabase.co`) — top of the API Keys page, or Project Settings → General.
   - The **Secret key** (`sb_secret_...`, under "Secret keys" — click the eye icon to reveal it, then copy). Supabase renamed the old `service_role` key to this; it's the same idea — full backend access, bypasses row-level security. ⚠️ Never put it in frontend code or commit it — it's only ever used server-side, which is exactly what this Worker is.

## 2. Create the Cloudflare Worker project

```bash
cd poller
npm install
npx wrangler login   # opens a browser tab to authorize
```

## 3. Set secrets

Secrets are stored encrypted on Cloudflare, not in a committed file. Run each command and paste the value when prompted:

```bash
npx wrangler secret put SUPABASE_URL
# paste the Project URL from step 1.4

npx wrangler secret put SUPABASE_SECRET_KEY
# paste the Secret key (sb_secret_...) from step 1.4

npx wrangler secret put MANUAL_TRIGGER_TOKEN
# paste any random string — e.g. run `openssl rand -hex 24` and paste that
```

`HEALTHCHECK_PING_URL` is optional for now — skip it until Phase 1.5 (the watchdog). The Worker checks `if (!env.HEALTHCHECK_PING_URL) return;` before pinging, so leaving it unset is safe.

## 4. Deploy

```bash
npm run deploy
```

Wrangler prints a URL like `https://outageradar-poller.<your-subdomain>.workers.dev`. That's your Worker's `fetch` handler — the cron trigger runs independently on Cloudflare's schedule and isn't reached via that URL.

## 5. Verify it actually works

Don't wait 5 minutes for the first cron tick — trigger a cycle manually:

```bash
curl -H "authorization: Bearer <the MANUAL_TRIGGER_TOKEN you set>" \
  https://outageradar-poller.<your-subdomain>.workers.dev/trigger
```

You should get back something like:

```json
{ "total": 11, "changed": 11, "failed": 1, "durationMs": 2140 }
```

`changed: 11` on the *first* run is expected — every vendor starts at `unknown`, so the first real status counts as a change for all of them. `failed: 1` is also expected right now — that's Stripe (see the note at the bottom of `seed.sql`).

Then confirm in Supabase: **Table Editor → vendors**. You should see `current_status` populated (`operational` for most), `last_checked_at` just now, and for the 3 pre-verified vendors (openai, cloudflare, github) `platform_type = statuspage`. For the `auto` ones, check whether `resolved_api_path` got filled in — that's the poller confirming which pattern worked for each, live.

Watch structured logs in real time with:

```bash
npm run tail
```

## 6. Confirm the schedule is live

Cloudflare dashboard → **Workers & Pages** → `outageradar-poller` → **Triggers** tab → you should see `*/5 * * * *` listed under Cron Triggers. Come back in 5–10 minutes and check `last_checked_at` in Supabase again — it should have moved forward without you doing anything.

## Troubleshooting

- **`failed` is higher than 1**: run `npm run tail`, trigger again, and read the `"vendor poll failed"` log lines — each one includes the exact error and which candidate paths were tried.
- **`Supabase ... failed: HTTP 401`**: the Secret key is wrong, or wasn't saved — re-run `npx wrangler secret put SUPABASE_SECRET_KEY`. Make sure you copied the **Secret key**, not the **Publishable key** — they're both on the same page and easy to mix up.
- **`Supabase ... failed: HTTP 404` on `/vendors`**: `schema.sql` wasn't run, or ran against the wrong project.
- **Everything stays `unknown`**: check that `seed.sql` actually inserted rows (Table Editor → vendors should show 11 rows) — an empty table polls zero vendors and "succeeds" with `total: 0`.

## What's next

This is Phase 1 of the roadmap: data foundation only. Phase 2 is a public,
no-auth Next.js dashboard that reads straight from the `vendors` table you
just populated — say the word when this is polling cleanly and we'll build it.
