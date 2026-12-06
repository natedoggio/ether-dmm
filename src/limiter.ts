// The plugin's request budget, kept in plugin KV.
//
// DMM reports independent per-key limits of 20 feed calls and 25
// availability calls per minute. The plugin keeps one counters record across
// key changes. Key-refusal pauses use a fingerprint.
//
// A send is reserved (written to KV) before the request goes out, marked in
// flight. When the request completes, its time becomes the completion time, so
// a send leaves the window a full window after DMM could last have seen it,
// however slow KV or the request was. The completion is kept in memory and
// written with the next write. A send still marked in flight (the instance
// stopped before it completed or before that write) counts for a full window
// after the latest moment it could have reached DMM: its reservation plus
// INFLIGHT_MAX_MS. KV has no atomic update, so the counts are exact only while one plugin instance runs
// at a time: the manifest asks for a pool of 1, and nothing is sent unless the
// effective pool size reads 1. A KV failure or a damaged record sends nothing
// (fail closed); a damaged record is then rewritten closed for one window. A
// pause that cannot be written is kept in memory, enforced, and written again
// on the next request.
//
// 1.2.0 also reads DMM's own counters from its answers (observe): a key
// used by another tool spends the same budget, which the record cannot see.
// An answer's reading is only kept in memory; every read of the record takes
// the readings in (reconcile) and the next reservation's write keeps them, so
// no answer waits for KV. DMM's window slides over accepted calls (each frees its place 60 s
// after it), so a call DMM refused for lack of room sets no fixed pause there:
// the rows fill the lane and the oldest one frees the next place,
// TOKEN_MARGIN_MS late.

import { sha256Hex } from "./sha256.ts";

export type Lane = "feed" | "avail";

export const WINDOW_MS = 60_000;
/**
 * 1.2.0: a row frees its place in the minute this much after the window, for
 * the gap between this plugin's clock and the moment DMM counted the call.
 */
export const TOKEN_MARGIN_MS = 1_500;
export const BURST_WINDOW_MS = 10_000;
/** Feed: requests a minute per sponsorship (the owner may set fewer). */
export const FEED_PER_MINUTE = 20;
/** Feed: requests per 10 s per address. */
export const FEED_PER_BURST = 20;
/** Availability: calls a minute per address (the owner may set fewer). */
export const AVAIL_CALLS_PER_MINUTE = 25;
/** Availability: hashes a minute per address. */
export const AVAIL_HASHES_PER_MINUTE = 2500;
/** A refused key is not tried again for an hour (the settings test still checks it). */
export const KEY_ERROR_BACKOFF_MS = 60 * 60_000;
/** Used when DMM answers 429 without a usable Retry-After. */
export const DEFAULT_RETRY_MS = 60_000;
/**
 * The longest a reserved request can still reach DMM after its reservation:
 * the longest call deadline among 1.0.0's and 1.1.0's routes (the settings
 * test, 15 s). Ether ends a call's requests at its deadline. 1.0.1's and
 * 1.2.0's routes have longer deadlines, but every request they send has its
 * own timeout of at most 8 s (feed.ts ADDON_TIMING; 1.2.0's availability
 * requests at most 1.8 s, hints.ts), so 15 s covers them too.
 */
export const INFLIGHT_MAX_MS = 15_000;

export const COUNTERS_KV_KEY = "dmm:limit";

/** A lane's most rows: DMM's documented limit, the most any setting allows. */
const LANE_CAPACITY: Record<Lane, number> = { feed: FEED_PER_MINUTE, avail: AVAIL_CALLS_PER_MINUTE };

/** One answer's x-ratelimit-* headers: DMM's limit for the lane, what is left of it, and its window's end (epoch ms). */
export interface RateReading {
  limit: number;
  remaining: number;
  reset: number;
}

/** DMM's count for a lane from one answer or several parallel ones (1.2.0): the highest use, and when it was read. */
interface Observation {
  lane: Lane;
  used: number;
  at: number;
  /** The rows it adds, fixed when it is first taken in. */
  add?: number;
}

/**
 * What a key refusal pauses: "all" (credentials or sponsorship, errors 100
 * and 101: every request with that key) or "tb" (error 102, no TorBox key
 * linked at DMM: only feed requests that name TorBox).
 */
export type KeyScope = "all" | "tb";

export interface LimiterHost {
  kv: {
    get(key: string): unknown;
    put(key: string, value: string): unknown;
  };
  runtime?: { limits(): unknown };
}

/** 1 while the request may still be on its way, 0 once it completed. */
export type InFlight = 0 | 1;

/** The shared record. */
export interface Counters {
  v: 3;
  /** Feed sends still counted: [time ms, in flight]. The time is the reservation's while in flight, then the completion's. */
  f: Array<[number, InFlight]>;
  /** Availability calls still counted: [time ms, hashes, in flight]. */
  a: Array<[number, number, InFlight]>;
  /** Feed closed until (ms). */
  fb: number;
  /** Availability closed until (ms). */
  ab: number;
  /** Why fb/ab are set: "rate" (DMM's 429) or "state" (a damaged record was reset). */
  why?: "rate" | "state";
}

/** The per-key record. */
export interface KeyPause {
  v: 1;
  until: number;
  /** DMM's error code ("100", "101", "102", or an HTTP status). */
  code: string;
  scope: KeyScope;
}

export type Refusal =
  | { ok: false; reason: "pool" | "kv" | "state" }
  | { ok: false; reason: "key"; code: string; scope: KeyScope; until: number; retryAfterSec: number }
  | { ok: false; reason: "rate"; until: number; retryAfterSec: number }
  | { ok: false; reason: "full"; until: number; retryAfterSec: number };

/** `at` names the reservation for `complete`. */
export type Admission = { ok: true; granted: number; at: number } | Refusal;

export interface LimiterStatus {
  keyPause?: KeyPause;
  feedPause?: { until: number; why: string };
  availPause?: { until: number; why: string };
  /** When the feed window has room again, if it is full now. */
  feedFullUntil?: number;
  broken?: "kv" | "state";
}

export function keyId(sponsorKey: string): string {
  return sha256Hex("dmm-limiter/v1\n" + sponsorKey).slice(0, 32);
}

export function keyPauseKvKey(id: string): string {
  return `dmm:pause:${id}`;
}

class Damaged extends Error {}

function finite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

function emptyCounters(): Counters {
  return { v: 3, f: [], a: [], fb: 0, ab: 0 };
}

const flag = (n: unknown): n is InFlight => n === 0 || n === 1;

/** When an entry stops counting in a window of `win` ms. */
function expiry(t: number, inFlight: InFlight, win: number): number {
  return t + win + (inFlight ? INFLIGHT_MAX_MS : 0);
}

/** Reads the shared record; throws Damaged for anything not exactly its shape. Only a missing record is empty. */
export function decodeCounters(raw: unknown, now: number): Counters {
  if (raw === null || raw === undefined) return emptyCounters();
  if (typeof raw !== "string") throw new Damaged("counters");
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Damaged("counters");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || doc.v !== 3) throw new Damaged("counters");
  const { f, a, fb, ab, why } = doc;
  if (!Array.isArray(f) || !f.every((e) => Array.isArray(e) && e.length === 2 && finite(e[0]) && flag(e[1]))) throw new Damaged("counters");
  if (
    !Array.isArray(a) ||
    !a.every((e) => Array.isArray(e) && e.length === 3 && finite(e[0]) && Number.isInteger(e[1]) && e[1] >= 0 && flag(e[2]))
  ) {
    throw new Damaged("counters");
  }
  if (!finite(fb) || !finite(ab)) throw new Damaged("counters");
  if (why !== undefined && why !== "rate" && why !== "state") throw new Damaged("counters");
  // A send time ahead of the clock by more than a window is not one this plugin wrote.
  const ahead = now + WINDOW_MS;
  if (f.some((e) => (e as number[])[0] > ahead) || a.some((e) => (e as number[])[0] > ahead)) throw new Damaged("counters");
  const c: Counters = { v: 3, f: f as Array<[number, InFlight]>, a: a as Array<[number, number, InFlight]>, fb, ab };
  if (why !== undefined) c.why = why;
  return c;
}

export function decodeKeyPause(raw: unknown): KeyPause | undefined {
  if (raw === null || raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string") throw new Damaged("pause");
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Damaged("pause");
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc) || doc.v !== 1) throw new Damaged("pause");
  if (!finite(doc.until) || typeof doc.code !== "string" || !/^\d{1,4}$/.test(doc.code)) throw new Damaged("pause");
  if (doc.scope !== "all" && doc.scope !== "tb") throw new Damaged("pause");
  return { v: 1, until: doc.until, code: doc.code, scope: doc.scope };
}

function prune(c: Counters, now: number, win: number): void {
  c.f = c.f.filter((e) => expiry(e[0], e[1], win) > now);
  c.a = c.a.filter((e) => expiry(e[0], e[2], win) > now);
  if (c.fb <= now && c.ab <= now) delete c.why;
}

/** Effective instance pool size is exactly 1. Anything else, or an error, is false. */
export async function poolIsOne(host: LimiterHost): Promise<boolean> {
  try {
    const lim = (await host.runtime?.limits()) as { poolSize?: unknown } | undefined;
    return lim?.poolSize === 1;
  } catch {
    return false;
  }
}

/** Milliseconds from a Retry-After header (seconds or an HTTP date), else the default. Never capped. */
export function retryAfterMs(headers: Record<string, string> | undefined, now: number): number {
  let raw = "";
  for (const [k, v] of Object.entries(headers ?? {})) if (k.toLowerCase() === "retry-after") raw = String(v).trim();
  if (/^\d+$/.test(raw)) {
    const n = Number(raw) * 1000;
    return Number.isFinite(n) ? Math.max(1000, n) : DEFAULT_RETRY_MS;
  }
  const at = raw ? Date.parse(raw) : NaN;
  if (Number.isFinite(at)) return Math.max(1000, at - now);
  return DEFAULT_RETRY_MS;
}

/**
 * DMM's x-ratelimit-limit, -remaining and -reset (names in any case), or null
 * unless all three are whole numbers, the limit at least 1, no more left than
 * the limit, and the reset (epoch ms, the answer's time plus the 60 s window)
 * within a window before now and two after.
 */
export function readRateHeaders(headers: Record<string, string> | undefined, now: number): RateReading | null {
  const got: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) got[k.toLowerCase()] = String(v).trim();
  const num = (name: string): number => {
    const raw = got[`x-ratelimit-${name}`] ?? "";
    return /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
  };
  const limit = num("limit");
  const remaining = num("remaining");
  const reset = num("reset");
  if (!(limit >= 1) || !(remaining >= 0) || remaining > limit) return null;
  if (!(reset >= now - WINDOW_MS && reset <= now + 2 * WINDOW_MS)) return null;
  return { limit, remaining, reset };
}

const secs = (ms: number) => Math.max(1, Math.ceil(ms / 1000));

/** Feed room now: when the window that is full clears, or 0 when there is room. */
/** With `limit` entries allowed, when the window has room again (0: room now). */
function fullUntil(expiries: number[], now: number, limit: number): number {
  const live = expiries.filter((e) => e > now).sort((x, y) => x - y);
  return live.length >= limit ? live[live.length - limit] : 0;
}

function feedFullUntil(c: Counters, now: number, perMinute: number, win: number): number {
  return Math.max(
    fullUntil(c.f.map((e) => expiry(e[0], e[1], win)), now, perMinute),
    fullUntil(c.f.map((e) => expiry(e[0], e[1], BURST_WINDOW_MS)), now, FEED_PER_BURST),
  );
}

/**
 * The limiter. One per plugin instance; its memory only holds what is not
 * written yet: pauses, completions, unsent calls and DMM's readings (1.2.0).
 */
export class Limiter {
  private pendingCounters: { fb: number; ab: number; why?: "rate" | "state" } | null = null;
  private pendingKeys = new Map<string, KeyPause>();
  /** Completed requests whose completion time is not written yet. */
  private pendingDone: Array<{ lane: Lane; at: number; done: number }> = [];
  /** Availability calls reserved but never sent (`h`: the call's hash count), to drop from the record; written with the next write. */
  private pendingCancel: Array<{ at: number; h: number }> = [];
  /** DMM's readings (1.2.0, observe) not written yet; each is kept until a write that carries it succeeds. */
  private pendingSeen: Observation[] = [];
  /**
   * The limit DMM last reported per lane (1.2.0, observe). Kept in memory:
   * the record has no field for it. Admission uses the lower of it and the
   * configured limit.
   */
  private reported: Partial<Record<Lane, number>> = {};
  /** How long a row counts in the minute: the window, plus `marginMs` (1.2.0: TOKEN_MARGIN_MS). */
  private readonly win: number;

  constructor(opts: { marginMs?: number } = {}) {
    this.win = WINDOW_MS + (opts.marginMs ?? 0);
  }

  /** Drops one unsent in-flight availability row; false when there is none (already written, or the record was reset). */
  private drop(c: Counters, p: { at: number; h: number }): boolean {
    const i = c.a.findIndex((x) => x[2] === 1 && x[0] === p.at && x[1] === p.h);
    if (i < 0) return false;
    c.a.splice(i, 1);
    return true;
  }

  /** Gives an in-flight entry its completion time; false when there is none (already written, or the record was reset). */
  private settle(c: Counters, p: { lane: Lane; at: number; done: number }): boolean {
    if (p.lane === "feed") {
      const e = c.f.find((x) => x[1] === 1 && x[0] === p.at);
      if (!e) return false;
      e[0] = Math.max(p.at, p.done);
      e[1] = 0;
      return true;
    }
    const e = c.a.find((x) => x[2] === 1 && x[0] === p.at);
    if (!e) return false;
    e[0] = Math.max(p.at, p.done);
    e[2] = 0;
    return true;
  }

  /**
   * Takes all of DMM's readings (both lanes) into `c`, oldest first, before
   * anything is pruned. The first time, a reading's rows are counted as of
   * the moment it was read: every row its lane counted then (this request,
   * others in flight, earlier added rows) already stands for a call DMM may
   * have seen, so only the difference is added, never past the lane's
   * capacity; that number is kept with the reading and added again as it is
   * if its write fails. Added rows are completed calls stamped with the
   * reading's time (availability rows with no hashes); nothing is removed
   * when DMM counts less, and no pause is set. Returns the readings taken in.
   */
  private reconcile(c: Counters): Observation[] {
    const seen = [...this.pendingSeen].sort((x, y) => x.at - y.at);
    for (const o of seen) {
      if (o.add === undefined) {
        const rows =
          o.lane === "feed"
            ? c.f.filter((e) => expiry(e[0], e[1], this.win) > o.at).length
            : c.a.filter((e) => expiry(e[0], e[2], this.win) > o.at).length;
        o.add = Math.max(0, Math.min(o.used, LANE_CAPACITY[o.lane]) - rows);
      }
      for (let i = 0; i < o.add; i++) {
        if (o.lane === "feed") c.f.push([o.at, 0]);
        else c.a.push([o.at, 0, 0]);
      }
    }
    return seen;
  }

  /** The record as it stands with what memory holds, DMM's readings included (returned, to drop once written). */
  private async readCounters(host: LimiterHost, now: number): Promise<{ c: Counters; seen: Observation[] }> {
    const c = decodeCounters(await host.kv.get(COUNTERS_KV_KEY), now);
    // Kept until a write carries them; one that finds no in-flight entry is done with.
    this.pendingCancel = this.pendingCancel.filter((p) => this.drop(c, p));
    this.pendingDone = this.pendingDone.filter((p) => this.settle(c, p));
    // A reading whose rows would already have left the window is done with.
    this.pendingSeen = this.pendingSeen.filter((o) => o.at + this.win > now);
    const seen = this.reconcile(c);
    prune(c, now, this.win);
    const p = this.pendingCounters;
    if (p) {
      if (p.fb > c.fb) c.fb = p.fb;
      if (p.ab > c.ab) c.ab = p.ab;
      if (p.why && (p.fb > now || p.ab > now) && c.why !== "state") c.why = p.why;
    }
    return { c, seen };
  }

  private async readKeyPause(host: LimiterHost, id: string): Promise<KeyPause | undefined> {
    const stored = decodeKeyPause(await host.kv.get(keyPauseKvKey(id)));
    const p = this.pendingKeys.get(id);
    return p ?? stored;
  }

  private async writeCounters(host: LimiterHost, c: Counters, seen: Observation[] = []): Promise<boolean> {
    try {
      await host.kv.put(COUNTERS_KV_KEY, JSON.stringify(c));
      this.pendingCounters = null;
      this.pendingDone = [];
      this.pendingCancel = [];
      if (seen.length) this.pendingSeen = this.pendingSeen.filter((o) => !seen.includes(o));
      return true;
    } catch {
      return false;
    }
  }

  private async flushKey(host: LimiterHost, id: string): Promise<void> {
    const p = this.pendingKeys.get(id);
    if (!p) return;
    try {
      await host.kv.put(keyPauseKvKey(id), JSON.stringify(p));
      this.pendingKeys.delete(id);
    } catch {
      // Still pending; enforced from memory and written on a later request.
    }
  }

  /** Reads both records; a damaged one is rewritten (counters closed for a window) and refuses this request. */
  private async load(
    host: LimiterHost,
    id: string,
    now: number,
  ): Promise<{ c: Counters; seen: Observation[]; k: KeyPause | undefined } | Refusal> {
    let c: Counters;
    let seen: Observation[];
    try {
      ({ c, seen } = await this.readCounters(host, now));
    } catch (e) {
      if (!(e instanceof Damaged)) return { ok: false, reason: "kv" };
      const reset = emptyCounters();
      reset.fb = reset.ab = now + WINDOW_MS;
      reset.why = "state";
      const p = this.pendingCounters;
      if (p) {
        reset.fb = Math.max(reset.fb, p.fb);
        reset.ab = Math.max(reset.ab, p.ab);
      }
      if (!(await this.writeCounters(host, reset))) this.pendingCounters = { fb: reset.fb, ab: reset.ab, why: "state" };
      return { ok: false, reason: "state" };
    }
    let k: KeyPause | undefined;
    try {
      k = await this.readKeyPause(host, id);
    } catch (e) {
      if (!(e instanceof Damaged)) return { ok: false, reason: "kv" };
      // Rewritten as a pause for one window (a longer unwritten pause wins), kept in memory if the write fails.
      const held = this.pendingKeys.get(id);
      const reset: KeyPause = held && held.until >= now + WINDOW_MS ? held : { v: 1, until: now + WINDOW_MS, code: "0", scope: "all" };
      this.pendingKeys.set(id, reset);
      await this.flushKey(host, id);
      return { ok: false, reason: "state" };
    }
    if (this.pendingKeys.has(id)) await this.flushKey(host, id);
    return { c, seen, k };
  }

  private keyRefusal(k: KeyPause | undefined, now: number, applies: (s: KeyScope) => boolean): Refusal | null {
    if (!k || k.until <= now || !applies(k.scope)) return null;
    return { ok: false, reason: "key", code: k.code, scope: k.scope, until: k.until, retryAfterSec: secs(k.until - now) };
  }

  /**
   * Reserves one feed request now, without waiting. `torbox` says whether the
   * request names TorBox (so a missing-TorBox pause applies). The settings
   * test passes `ignoreKeyPause` to check a refused key again.
   */
  async reserveFeed(
    host: LimiterHost,
    id: string,
    now: number,
    ask: { perMinute: number; torbox: boolean; ignoreKeyPause?: boolean },
  ): Promise<Admission> {
    if (!(await poolIsOne(host))) return { ok: false, reason: "pool" };
    const got = await this.load(host, id, now);
    if ("ok" in got) return got;
    const { c, seen, k } = got;
    const pending = this.pendingCounters !== null || seen.length > 0;
    const refuse = async (r: Refusal): Promise<Refusal> => {
      if (pending) await this.writeCounters(host, c, seen);
      return r;
    };
    if (!ask.ignoreKeyPause) {
      const kr = this.keyRefusal(k, now, (s) => s === "all" || (s === "tb" && ask.torbox));
      if (kr) return refuse(kr);
    }
    if (c.fb > now) return refuse({ ok: false, reason: "rate", until: c.fb, retryAfterSec: secs(c.fb - now) });
    const full = feedFullUntil(c, now, this.cap("feed", ask.perMinute), this.win);
    if (full) return refuse({ ok: false, reason: "full", until: full, retryAfterSec: secs(full - now) });
    c.f.push([now, 1]);
    if (!(await this.writeCounters(host, c, seen))) return { ok: false, reason: "kv" };
    return { ok: true, granted: 1, at: now };
  }

  /**
   * Reserves availability calls now, in order, for as many as fit the call
   * and hash windows (`hashes[i]` is call i's hash count). Never waits.
   */
  async reserveAvail(host: LimiterHost, id: string, now: number, perMinute: number, hashes: number[]): Promise<Admission> {
    if (!(await poolIsOne(host))) return { ok: false, reason: "pool" };
    const got = await this.load(host, id, now);
    if ("ok" in got) return got;
    const { c, seen, k } = got;
    const pending = this.pendingCounters !== null || seen.length > 0;
    const refuse = async (r: Refusal): Promise<Refusal> => {
      if (pending) await this.writeCounters(host, c, seen);
      return r;
    };
    const kr = this.keyRefusal(k, now, (s) => s === "all");
    if (kr) return refuse(kr);
    if (c.ab > now) return refuse({ ok: false, reason: "rate", until: c.ab, retryAfterSec: secs(c.ab - now) });
    let used = c.a.reduce((n, e) => n + e[1], 0);
    let granted = 0;
    const calls = this.cap("avail", perMinute);
    for (const h of hashes) {
      if (c.a.length >= calls || used + h > AVAIL_HASHES_PER_MINUTE) break;
      c.a.push([now, h, 1]);
      used += h;
      granted++;
    }
    if (granted === 0) {
      const until = c.a.length > 0 ? Math.min(...c.a.map((e) => expiry(e[0], e[2], this.win))) : now + this.win;
      return refuse({ ok: false, reason: "full", until, retryAfterSec: secs(until - now) });
    }
    if (!(await this.writeCounters(host, c, seen))) return { ok: false, reason: "kv" };
    return { ok: true, granted, at: now };
  }

  /**
   * The requests of reservation `at` completed (or were not sent) at `done`:
   * from then they count a full window. Kept in memory and written with the
   * next write; until then KV keeps them in flight, which counts longer.
   */
  complete(lane: Lane, at: number, count: number, done: number): void {
    for (let i = 0; i < count; i++) this.pendingDone.push({ lane, at, done });
  }

  /**
   * Gives back availability calls of reservation `at` that were never sent
   * (`hashes[i]`: call i's hash count, as reserved): they stop counting at
   * once, here, and leave the record with the next write. Only in-flight
   * rows with that reservation time and hash count are dropped, one per call; a row already gone is skipped. Until written, KV keeps them in
   * flight, which counts longer. (1.2.0's search-time hints only.)
   */
  cancelAvail(at: number, hashes: number[]): void {
    for (const h of hashes) this.pendingCancel.push({ at, h });
  }

  /** A lane's limit for admission: the configured one, or DMM's reported one when lower. */
  private cap(lane: Lane, configured: number): number {
    return Math.min(configured, this.reported[lane] ?? Infinity);
  }

  /**
   * Keeps DMM's own count for one lane from the headers of one or several
   * answers, a 429 included (parallel answers are one reading: the highest
   * use, the smallest limit). DMM's use is limit − remaining; with nothing
   * left it is the whole limit. Memory only, no KV: the next read of the
   * record takes it in (reconcile) as of `now`, and the next write keeps it.
   * The limit reported is used for admission from now on. Answers without a
   * valid reading change nothing.
   */
  observe(lane: Lane, answers: Array<Record<string, string> | undefined>, now: number): void {
    let used = -1;
    let limit = Infinity;
    for (const h of answers) {
      const r = readRateHeaders(h, now);
      if (!r) continue;
      used = Math.max(used, r.limit - r.remaining);
      limit = Math.min(limit, r.limit);
    }
    if (used < 0) return;
    this.reported[lane] = limit;
    this.pendingSeen.push({ lane, used, at: now });
  }

  /** Closes lanes until `until` (DMM's 429) in memory only, in force at once; the next counters write carries it. */
  holdRate(lanes: Lane[], until: number): void {
    const p = this.pendingCounters ?? { fb: 0, ab: 0 };
    if (lanes.includes("feed")) p.fb = Math.max(p.fb, until);
    if (lanes.includes("avail")) p.ab = Math.max(p.ab, until);
    p.why = "rate";
    this.pendingCounters = p;
  }

  /** Closes lanes for everyone until `until` (DMM's 429) and writes it now. Kept in memory until written. */
  async pauseRate(host: LimiterHost, lanes: Lane[], until: number, now: number): Promise<void> {
    this.holdRate(lanes, until);
    let c: Counters;
    let seen: Observation[];
    try {
      ({ c, seen } = await this.readCounters(host, now));
    } catch {
      return; // Unreadable or damaged: the next reservation refuses, rewrites, and carries the pause.
    }
    if (c.why !== "state") c.why = "rate";
    await this.writeCounters(host, c, seen);
  }

  /** Pauses a refused key (replacing an earlier pause for it) in memory only, in force at once; the next reservation with that key writes it. */
  holdKey(id: string, until: number, code: string, scope: KeyScope): void {
    this.pendingKeys.set(id, { v: 1, until, code, scope });
  }

  /** Pauses a refused key and writes it now. Kept in memory until written. */
  async pauseKey(host: LimiterHost, id: string, until: number, code: string, scope: KeyScope): Promise<void> {
    this.holdKey(id, until, code, scope);
    await this.flushKey(host, id);
  }

  /** Ends a key pause after the key worked again (the settings test). */
  async clearKeyPause(host: LimiterHost, id: string): Promise<void> {
    this.pendingKeys.delete(id);
    try {
      await host.kv.put(keyPauseKvKey(id), "");
    } catch {
      // Best effort: the stored pause then runs out on its own.
    }
  }

  /**
   * How many feed requests could be reserved now (1.3.0's season reserve):
   * the minute's and the burst's room left, 0 while DMM's pause holds.
   * Reads only; never writes. Throws when the record cannot be read.
   */
  async feedRoom(host: LimiterHost, now: number, perMinute: number): Promise<number> {
    const { c } = await this.readCounters(host, now);
    if (c.fb > now) return 0;
    const left = (win: number, limit: number) => limit - c.f.filter((e) => expiry(e[0], e[1], win) > now).length;
    return Math.max(0, Math.min(left(this.win, this.cap("feed", perMinute)), left(BURST_WINDOW_MS, FEED_PER_BURST)));
  }

  /** What health reports, DMM's unwritten readings included. Reads only; never writes. */
  async status(host: LimiterHost, id: string, now: number, feedPerMinute: number): Promise<LimiterStatus> {
    let c: Counters;
    let k: KeyPause | undefined;
    try {
      ({ c } = await this.readCounters(host, now));
      k = await this.readKeyPause(host, id);
    } catch (e) {
      return { broken: e instanceof Damaged ? "state" : "kv" };
    }
    const out: LimiterStatus = {};
    if (k && k.until > now) out.keyPause = k;
    if (c.fb > now) out.feedPause = { until: c.fb, why: c.why ?? "rate" };
    if (c.ab > now) out.availPause = { until: c.ab, why: c.why ?? "rate" };
    const full = feedFullUntil(c, now, this.cap("feed", feedPerMinute), this.win);
    if (full) out.feedFullUntil = full;
    return out;
  }
}
