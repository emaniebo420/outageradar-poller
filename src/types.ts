export interface Env {
  SUPABASE_URL: string;
  /** A Supabase "Secret key" (sb_secret_... prefix) — Project Settings → API Keys → Secret keys. */
  SUPABASE_SECRET_KEY: string;
  /** Optional: a Healthchecks.io-style ping URL, pinged after every successful cycle. */
  HEALTHCHECK_PING_URL?: string;
  /** Bearer token required to hit the manual /trigger endpoint. */
  MANUAL_TRIGGER_TOKEN: string;
  /** Resend API key (re_...) — resend.com/api-keys. Alert emails are skipped (not an error) if any of the three ALERT_/RESEND_ vars below are unset. */
  RESEND_API_KEY?: string;
  /** Sender address for status-change alert emails, e.g. "OutageRadar <onboarding@resend.dev>". The resend.dev domain can only deliver to the email address the Resend account itself was created with. */
  ALERT_EMAIL_FROM?: string;
  /** Recipient for status-change alert emails. */
  ALERT_EMAIL_TO?: string;
}

export type PlatformType = "statuspage" | "instatus" | "slack" | "auto" | "unverified";

export type NormalizedStatus =
  | "operational"
  | "degraded"
  | "partial_outage"
  | "major_outage"
  | "maintenance"
  | "unknown";

/** Shape returned by Supabase for each row the poller needs to act on. */
export interface VendorRow {
  id: string;
  slug: string;
  name: string;
  status_page_url: string;
  platform_type: PlatformType;
  resolved_api_path: string | null;
  current_status: NormalizedStatus;
  current_status_description: string | null;
  last_changed_at: string | null;
  consecutive_failures: number;
}

/** Outcome of polling one vendor — always produced, even on failure. */
export interface PollResult {
  vendorId: string;
  slug: string;
  status: NormalizedStatus;
  statusDescription: string | null;
  resolvedApiPath: string | null;
  resolvedPlatform: PlatformType;
  rawPayload: unknown;
  /** Non-null means the poll failed; every other field above is a safe default. */
  error: string | null;
}
