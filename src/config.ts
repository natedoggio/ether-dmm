// Settings: what the owner configures, normalized for every request.

export const DMM_HOST = "debridmediamanager.com";
export const DEFAULT_FEED_URL = `https://${DMM_HOST}`;
export const SECRET_KEY = "sponsorKey";

/** Services DMM's cached feeds know, in the order a feed path names them. */
export const SERVICES = ["rd", "ad", "tb"] as const;
export type Service = (typeof SERVICES)[number];

export const DEFAULT_SERVICES: Service[] = ["rd", "ad"];
export const MIN_RESULT_CAP = 10;
export const MAX_RESULT_CAP = 200;
export const DEFAULT_RESULT_CAP = 100;
/** DMM's feed budget a minute; the owner may keep part of it for other tools. */
export const MAX_FEED_PER_MINUTE = 20;
/** DMM's availability calls a minute; the owner may keep part of it for other tools (1.1.0). */
export const MAX_AVAIL_PER_MINUTE = 25;

export interface DmmSettings {
  feedUrl: string;
  services: Service[];
  resultCap: number;
  /** Feed requests a minute this plugin may send, 1 to 20. */
  feedPerMinute: number;
  /** Availability calls a minute this plugin may send, 1 to 25 (1.1.0 only). */
  availabilityPerMinute: number;
  /** "Send other sources' hashes to DMM" (1.1.0 only; off by default). */
  shareHashes: boolean;
  /** "Include private tracker torrents" (1.1.0 only; off by default). */
  includePrivate: boolean;
}

export const DEFAULT_SETTINGS: DmmSettings = {
  feedUrl: DEFAULT_FEED_URL,
  services: [...DEFAULT_SERVICES],
  resultCap: DEFAULT_RESULT_CAP,
  feedPerMinute: MAX_FEED_PER_MINUTE,
  availabilityPerMinute: MAX_AVAIL_PER_MINUTE,
  shareHashes: false,
  includePrivate: false,
};

/**
 * Returns the feed origin when raw is an https URL on DMM's host with no
 * credentials, port, path, query or fragment; otherwise "".
 */
export function feedOrigin(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  const m = /^https:\/\/([^/?#@:\s]+)\/?$/i.exec(s);
  if (!m) return "";
  const host = m[1].toLowerCase().replace(/\.$/, "");
  return host === DMM_HOST ? `https://${host}` : "";
}

function servicesOf(raw: unknown): Service[] | null {
  if (!Array.isArray(raw)) return null;
  const want = new Set(raw.map((v) => String(v).trim().toLowerCase()));
  const out = SERVICES.filter((s) => want.has(s));
  for (const v of want) if (!(SERVICES as readonly string[]).includes(v)) return null;
  return out;
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

export function normalizeSettings(raw: Record<string, unknown> | undefined): DmmSettings {
  const r = raw ?? {};
  const services = servicesOf(r.services);
  return {
    feedUrl: feedOrigin(r.feedUrl ?? DEFAULT_FEED_URL),
    services: services && services.length > 0 ? services : [...DEFAULT_SERVICES],
    resultCap: clampInt(r.resultCap, MIN_RESULT_CAP, MAX_RESULT_CAP, DEFAULT_RESULT_CAP),
    feedPerMinute: clampInt(r.feedPerMinute, 1, MAX_FEED_PER_MINUTE, MAX_FEED_PER_MINUTE),
    availabilityPerMinute: clampInt(r.availabilityPerMinute, 1, MAX_AVAIL_PER_MINUTE, MAX_AVAIL_PER_MINUTE),
    shareHashes: r.shareHashes === true,
    includePrivate: r.includePrivate === true,
  };
}

/** Field errors for /ether/configure, keyed by JSON pointer. Never mentions the key. */
export function validateSettings(raw: Record<string, unknown> | undefined): Record<string, string> {
  const r = raw ?? {};
  const errors: Record<string, string> = {};
  if (r.feedUrl !== undefined && r.feedUrl !== "" && !feedOrigin(r.feedUrl)) {
    errors["/feedUrl"] = `Use https://${DMM_HOST} with no path.`;
  }
  if (r.services !== undefined) {
    const s = servicesOf(r.services);
    if (!s || s.length === 0) errors["/services"] = "Choose Real-Debrid, AllDebrid, TorBox or more than one.";
  }
  const whole = (k: string, min: number, max: number) => {
    if (r[k] === undefined || r[k] === "") return;
    const n = Number(r[k]);
    if (!Number.isInteger(n) || n < min || n > max) errors[`/${k}`] = `Choose a whole number from ${min} to ${max}.`;
  };
  whole("resultCap", MIN_RESULT_CAP, MAX_RESULT_CAP);
  whole("feedPerMinute", 1, MAX_FEED_PER_MINUTE);
  whole("availabilityPerMinute", 1, MAX_AVAIL_PER_MINUTE);
  for (const k of ["shareHashes", "includePrivate"]) {
    if (r[k] !== undefined && typeof r[k] !== "boolean") errors[`/${k}`] = "Must be on or off.";
  }
  return errors;
}
