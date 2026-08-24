import type { NormalizedStatus, PlatformType } from "./types";

const FETCH_TIMEOUT_MS = 8_000;
const MAX_ATTEMPTS = 2; // 1 retry, only on network errors / 5xx

interface ParsedSummary {
  status: NormalizedStatus;
  description: string | null;
  raw: unknown;
}

/** Candidate API path suffixes, tried in order until one parses successfully. */
const CANDIDATES: ReadonlyArray<{ platform: "statuspage" | "instatus"; suffix: string }> = [
  { platform: "statuspage", suffix: "/api/v2/summary.json" },
  { platform: "instatus", suffix: "/summary.json" },
];

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "user-agent": "OutageRadarBot/1.0 (+https://outageradar.example; status-page reader)",
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url: string): Promise<unknown> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetchWithTimeout(url, FETCH_TIMEOUT_MS);
      if (res.status >= 500 && attempt < MAX_ATTEMPTS) {
        lastError = new Error(`HTTP ${res.status} from ${url}`);
        continue; // transient — worth one retry
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from ${url}`);
      }
      const contentType = res.headers.get("content-type") ?? "";
      if (!contentType.includes("json")) {
        throw new Error(`Non-JSON response (content-type: "${contentType}") from ${url}`);
      }
      return await res.json();
    } catch (err) {
      lastError = err;
      const isAbort = err instanceof DOMException && err.name === "AbortError";
      if (attempt < MAX_ATTEMPTS && isAbort) continue; // retry on timeout only, not on 4xx/parse errors
      if (attempt < MAX_ATTEMPTS && err instanceof TypeError) continue; // retry on network-level failure
      break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function parseAtlassian(payload: unknown): ParsedSummary | null {
  if (typeof payload !== "object" || payload === null) return null;
  const obj = payload as Record<string, unknown>;
  const status = obj.status as { indicator?: unknown; description?: unknown } | undefined;
  const page = obj.page as { name?: unknown } | undefined;
  if (!status || typeof status.indicator !== "string" || !page || typeof page.name !== "string") {
    return null; // doesn't match the shape we expect — let the caller try the next candidate
  }

  const indicatorMap: Record<string, NormalizedStatus> = {
    none: "operational",
    minor: "degraded",
    major: "partial_outage",
    critical: "major_outage",
    maintenance: "maintenance",
  };

  return {
    status: indicatorMap[status.indicator] ?? "unknown",
    description: typeof status.description === "string" ? status.description : null,
    raw: payload,
  };
}

function parseInstatus(payload: unknown): ParsedSummary | null {
  if (typeof payload !== "object" || payload === null) return null;
  const obj = payload as Record<string, unknown>;
  const page = obj.page as { name?: unknown; status?: unknown } | undefined;
  if (!page || typeof page.name !== "string") return null;

  const activeIncidents = obj.activeIncidents;
  const incidentCount = Array.isArray(activeIncidents) ? activeIncidents.length : 0;
  const statusText = typeof page.status === "string" ? page.status.toLowerCase() : "";

  // Instatus's public docs describe the summary endpoint's shape but don't fully
  // enumerate page.status's exact string values. This normalizes on keywords and
  // falls back to incident presence, which is defensive but not guaranteed
  // complete — confirm against a real Instatus-hosted page during integration
  // testing and tighten this mapping if you find values this doesn't catch.
  let status: NormalizedStatus;
  if (statusText.includes("outage") || statusText.includes("down")) {
    status = "major_outage";
  } else if (statusText.includes("degrad") || statusText.includes("partial") || statusText.includes("issue")) {
    status = "degraded";
  } else if (statusText.includes("maintenance")) {
    status = "maintenance";
  } else if (incidentCount === 0) {
    status = "operational";
  } else {
    status = "degraded";
  }

  return { status, description: typeof page.status === "string" ? page.status : null, raw: payload };
}

function parseSlack(payload: unknown): ParsedSummary | null {
  if (typeof payload !== "object" || payload === null) return null;
  const obj = payload as Record<string, unknown>;
  if (typeof obj.status !== "string") return null;

  const incidents = Array.isArray(obj.active_incidents) ? obj.active_incidents : [];

  // Slack's status API (https://slack-status.com/api/v2.0.0/current) only
  // exposes a binary ok/active signal — no severity level like Atlassian's
  // minor/major/critical indicator. Any active incident is reported as
  // "degraded" rather than guessed up to "major_outage": better to under-call
  // severity here than over-alert on something that turns out to be minor.
  const status: NormalizedStatus = obj.status === "ok" && incidents.length === 0 ? "operational" : "degraded";
  const firstIncident = incidents[0] as { title?: unknown } | undefined;
  const description = typeof firstIncident?.title === "string" ? firstIncident.title : null;

  return { status, description, raw: payload };
}

const PARSERS = {
  statuspage: parseAtlassian,
  instatus: parseInstatus,
  slack: parseSlack,
} as const;

export interface ResolveResult {
  platform: PlatformType;
  apiPath: string;
  parsed: ParsedSummary;
}

/**
 * Resolves a vendor's status. If a previously-successful platform + path is
 * known, tries that first (fast path, no probing). Otherwise — or if the
 * known path stops parsing, which happens when a vendor migrates platforms —
 * probes each candidate pattern in order and returns whichever one matches.
 */
export async function resolveVendorStatus(
  statusPageUrl: string,
  knownPlatform: PlatformType,
  knownApiPath: string | null,
): Promise<ResolveResult> {
  const base = statusPageUrl.replace(/\/+$/, "");

  if (knownApiPath && (knownPlatform === "statuspage" || knownPlatform === "instatus" || knownPlatform === "slack")) {
    try {
      const payload = await fetchJson(`${base}${knownApiPath}`);
      const parsed = PARSERS[knownPlatform](payload);
      if (parsed) return { platform: knownPlatform, apiPath: knownApiPath, parsed };
    } catch {
      // fall through to a full re-probe below
    }
  }

  const errors: string[] = [];
  for (const candidate of CANDIDATES) {
    try {
      const payload = await fetchJson(`${base}${candidate.suffix}`);
      const parsed = PARSERS[candidate.platform](payload);
      if (parsed) return { platform: candidate.platform, apiPath: candidate.suffix, parsed };
      errors.push(`${candidate.suffix}: response did not match the expected shape`);
    } catch (err) {
      errors.push(`${candidate.suffix}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(`no known status API pattern matched — tried: ${errors.join(" | ")}`);
}
