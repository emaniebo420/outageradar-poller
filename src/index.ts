import type { Env, VendorRow, PollResult, NormalizedStatus } from "./types";
import { resolveVendorStatus } from "./statusParsers";

const DASHBOARD_URL = "https://outageradar-dashboard.vercel.app";

const CONCURRENCY = 10;

const MAX_SUPABASE_RETRIES = 4;
const RETRYABLE_STATUS = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 530]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(level: "info" | "warn" | "error", message: string, extra: Record<string, unknown> = {}): void {
  // One JSON line per event — greppable in `wrangler tail` and in the
  // dashboard's Workers Logs without pulling in a logging dependency.
  console.log(JSON.stringify({ level, message, ts: new Date().toISOString(), ...extra }));
}

async function supabaseRequest<T>(env: Env, path: string, init: RequestInit = {}): Promise<T> {
  let lastErr: Error = new Error("unreachable");
  for (let attempt = 1; attempt <= MAX_SUPABASE_RETRIES; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${env.SUPABASE_URL}/rest/v1${path}`, {
        ...init,
        // Cloudflare Workers fetches to another Cloudflare-proxied zone
        // (Supabase's own *.supabase.co is Cloudflare-fronted) occasionally
        // hit a 530/"Origin DNS error" at Cloudflare's edge, unrelated to
        // this origin's actual health — bypass any Workers-side response
        // caching that could be pinning a bad edge result.
        cache: "no-store",
        headers: {
          // Supabase's current secret-key format (sb_secret_...) must travel in
          // the `apikey` header ONLY. Also sending it as `authorization: Bearer`
          // makes the platform try to parse it as a JWT and reject the request —
          // that's how the legacy service_role key worked, not this one.
          apikey: env.SUPABASE_SECRET_KEY,
          "content-type": "application/json",
          ...(init.headers ?? {}),
        },
      });
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      if (attempt === MAX_SUPABASE_RETRIES) throw lastErr;
      await sleep(2 ** attempt * 150 + Math.random() * 150);
      continue;
    }

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      lastErr = new Error(`Supabase ${init.method ?? "GET"} ${path} failed: HTTP ${res.status} ${body.slice(0, 600)}`);
      if (RETRYABLE_STATUS.has(res.status) && attempt < MAX_SUPABASE_RETRIES) {
        log("warn", "supabase request got a retryable edge error, retrying", {
          path,
          status: res.status,
          attempt,
        });
        await sleep(2 ** attempt * 150 + Math.random() * 150);
        continue;
      }
      throw lastErr;
    }

    // Every write below sends "Prefer: return=minimal", which tells PostgREST to
    // send back an empty body — but not necessarily the same status code every
    // time (e.g. 201 for an insert vs. 204 elsewhere). Checking for an empty
    // body directly, instead of trusting one specific status code, means this
    // doesn't break if the status code differs across endpoints or versions.
    const text = await res.text();
    return text.length === 0 ? (undefined as T) : (JSON.parse(text) as T);
  }
  throw lastErr;
}

async function fetchAllVendors(env: Env): Promise<VendorRow[]> {
  return supabaseRequest<VendorRow[]>(
    env,
    "/vendors?select=id,slug,name,status_page_url,platform_type,resolved_api_path,current_status,current_status_description,last_changed_at,consecutive_failures",
  );
}

/** Runs `fn` over `items` with at most `limit` in flight at once. */
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const i = cursor++;
      // Safe: i < items.length was just checked, and items is never mutated
      // during the run, so this index is always populated.
      results[i] = await fn(items[i] as T);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function pollVendor(vendor: VendorRow): Promise<PollResult> {
  try {
    const resolved = await resolveVendorStatus(vendor.status_page_url, vendor.platform_type, vendor.resolved_api_path);
    return {
      vendorId: vendor.id,
      slug: vendor.slug,
      status: resolved.parsed.status,
      statusDescription: resolved.parsed.description,
      resolvedApiPath: resolved.apiPath,
      resolvedPlatform: resolved.platform,
      rawPayload: resolved.parsed.raw,
      error: null,
    };
  } catch (err) {
    return {
      vendorId: vendor.id,
      slug: vendor.slug,
      status: "unknown",
      statusDescription: null,
      resolvedApiPath: null,
      resolvedPlatform: "unverified",
      rawPayload: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function persistResults(env: Env, vendorsBySlug: Map<string, VendorRow>, results: PollResult[]): Promise<void> {
  const now = new Date().toISOString();
  const vendorUpdates: Record<string, unknown>[] = [];
  const events: Record<string, unknown>[] = [];

  for (const result of results) {
    const prior = vendorsBySlug.get(result.slug);
    if (!prior) continue; // vendor was deleted between the read and the write — skip, don't crash the batch

    const failed = result.error !== null;
    const changed = !failed && result.status !== prior.current_status;

    // Every NOT NULL column without a default must carry a real value on every
    // row. PostgREST turns this bulk POST into one INSERT ... ON CONFLICT (id)
    // DO UPDATE statement, and Postgres validates NOT NULL constraints against
    // the full candidate row *before* conflict resolution decides whether to
    // insert or update — so leaving slug/name/status_page_url out of the
    // payload fails the entire batch with a not-null violation, even though
    // every vendor here already exists and only its status fields are meant to
    // change (this is standard Postgres INSERT ... ON CONFLICT behavior, not a
    // PostgREST quirk — see PostgreSQL bug #16706 for related discussion).
    // last_changed_at is likewise always carried forward explicitly rather
    // than omitted when nothing changed.
    vendorUpdates.push({
      id: result.vendorId,
      slug: prior.slug,
      name: prior.name,
      status_page_url: prior.status_page_url,
      platform_type: failed ? prior.platform_type : result.resolvedPlatform,
      resolved_api_path: failed ? prior.resolved_api_path : result.resolvedApiPath,
      current_status: failed ? prior.current_status : result.status,
      current_status_description: failed ? prior.current_status_description : result.statusDescription,
      last_checked_at: now,
      last_changed_at: changed ? now : prior.last_changed_at,
      last_error: result.error,
      consecutive_failures: failed ? prior.consecutive_failures + 1 : 0,
    });

    if (changed) {
      events.push({
        vendor_id: result.vendorId,
        status: result.status,
        status_description: result.statusDescription,
        detected_at: now,
        raw_payload: result.rawPayload,
      });
    }
  }

  if (vendorUpdates.length > 0) {
    await supabaseRequest(env, "/vendors", {
      method: "POST",
      headers: { prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(vendorUpdates),
    });
  }
  if (events.length > 0) {
    await supabaseRequest(env, "/vendor_status_events", {
      method: "POST",
      headers: { prefer: "return=minimal" },
      body: JSON.stringify(events),
    });
  }
}

async function pingWatchdog(env: Env): Promise<void> {
  if (!env.HEALTHCHECK_PING_URL) return;
  try {
    await fetch(env.HEALTHCHECK_PING_URL);
  } catch (err) {
    // Best-effort: a failed ping should never fail the poll cycle itself.
    log("warn", "watchdog ping failed", { error: err instanceof Error ? err.message : String(err) });
  }
}

interface StatusChange {
  name: string;
  statusPageUrl: string;
  from: NormalizedStatus;
  to: NormalizedStatus;
  description: string | null;
}

/**
 * Sends one email covering every status change detected this cycle (usually
 * zero or one vendor, occasionally more). Best-effort and silent when
 * unconfigured: RESEND_API_KEY/ALERT_EMAIL_FROM/ALERT_EMAIL_TO are optional,
 * so a fresh deploy without them keeps polling exactly as before — this is
 * additive, not a required part of the poll cycle.
 */
async function sendChangeAlertEmail(env: Env, changes: StatusChange[]): Promise<void> {
  if (changes.length === 0) return;
  if (!env.RESEND_API_KEY || !env.ALERT_EMAIL_FROM || !env.ALERT_EMAIL_TO) return;

  const subject = `OutageRadar: ${changes.length} status change${changes.length === 1 ? "" : "s"}`;
  const body = changes
    .map((c) => `${c.name}: ${c.from} -> ${c.to}${c.description ? ` — ${c.description}` : ""}\n${c.statusPageUrl}`)
    .join("\n\n");
  const text = `${body}\n\nFull status: ${DASHBOARD_URL}`;

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ from: env.ALERT_EMAIL_FROM, to: env.ALERT_EMAIL_TO, subject, text }),
    });
    if (!res.ok) {
      const respBody = await res.text().catch(() => "");
      throw new Error(`Resend API failed: HTTP ${res.status} ${respBody.slice(0, 300)}`);
    }
  } catch (err) {
    // Best-effort: a failed alert email should never fail the poll cycle itself.
    log("warn", "status change alert email failed", { error: err instanceof Error ? err.message : String(err) });
  }
}

export interface CycleSummary {
  total: number;
  changed: number;
  failed: number;
  durationMs: number;
}

export async function runPollCycle(env: Env): Promise<CycleSummary> {
  const startedAt = Date.now();

  const vendors = await fetchAllVendors(env);
  const vendorsBySlug = new Map(vendors.map((v) => [v.slug, v]));

  const results = await mapWithConcurrency(vendors, CONCURRENCY, pollVendor);
  await persistResults(env, vendorsBySlug, results);

  let changed = 0;
  let failed = 0;
  const changes: StatusChange[] = [];
  for (const r of results) {
    if (r.error) {
      failed++;
      log("warn", "vendor poll failed", { slug: r.slug, error: r.error });
      continue;
    }
    const prior = vendorsBySlug.get(r.slug);
    if (prior && prior.current_status !== r.status) {
      changed++;
      log("info", "vendor status changed", { slug: r.slug, from: prior.current_status, to: r.status });
      changes.push({
        name: prior.name,
        statusPageUrl: prior.status_page_url,
        from: prior.current_status,
        to: r.status,
        description: r.statusDescription,
      });
    }
  }

  const summary: CycleSummary = { total: vendors.length, changed, failed, durationMs: Date.now() - startedAt };
  log("info", "poll cycle complete", { ...summary });

  await sendChangeAlertEmail(env, changes);
  await pingWatchdog(env);
  return summary;
}

export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runPollCycle(env).catch((err) => {
        log("error", "poll cycle threw", { error: err instanceof Error ? err.message : String(err) });
      }),
    );
  },

  // Manual trigger, so you don't have to wait up to 5 minutes to test a change:
  //   curl -H "authorization: Bearer <MANUAL_TRIGGER_TOKEN>" https://<worker>.<subdomain>.workers.dev/trigger
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/trigger") {
      return new Response("Not found", { status: 404 });
    }
    if (request.headers.get("authorization") !== `Bearer ${env.MANUAL_TRIGGER_TOKEN}`) {
      return new Response("Unauthorized", { status: 401 });
    }
    try {
      const summary = await runPollCycle(env);
      return Response.json(summary);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log("error", "manual trigger failed", { error: message });
      return Response.json({ error: message }, { status: 500 });
    }
  },
};
