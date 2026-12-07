// Test harness: the plugin against the SDK's mock host, with a settable
// clock, live settings and a recorded HTTP handler. Nothing leaves the process.

import manifest10 from "../packages/1.0.0/manifest.json";
import schema10 from "../packages/1.0.0/settings.schema.json";
import manifest11 from "../packages/1.1.0/manifest.json";
import schema11 from "../packages/1.1.0/settings.schema.json";
import manifest101 from "../packages/1.0.1/manifest.json";
import schema101 from "../packages/1.0.1/settings.schema.json";
import manifest120 from "../packages/1.2.0/manifest.json";
import schema120 from "../packages/1.2.0/settings.schema.json";
import manifest130 from "../packages/1.3.0/manifest.json";
import schema130 from "../packages/1.3.0/settings.schema.json";
import manifest131 from "../packages/1.3.1/manifest.json";
import schema131 from "../packages/1.3.1/settings.schema.json";
import { ADDON_TIMING, NATIVE_TIMING } from "../src/feed.ts";
import { PLAY_HINTS_TIMING, SEARCH_HINTS_TIMING } from "../src/hints.ts";
import { createMockHostClient, type MockHostClient } from "../src/sdk/testing.ts";
import type { HostFetchRequest, HostFetchResponse } from "../src/sdk/host.ts";
import type { Manifest, RawResponse } from "../src/sdk/types.ts";
import { createDmm } from "../src/plugin.ts";

export const KEY = "test-sponsor-key-0123456789";

export interface Sent {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string;
  timeoutMs?: number;
}

export interface Rig {
  host: MockHostClient;
  sent: Sent[];
  settings: Record<string, unknown>;
  clock: { t: number };
  /** The hostApiVersion sent with each call (undefined: none); tests may change it between calls. */
  hostApi?: number;
  /** Answers each outbound request; default: an empty feed. */
  reply: (req: Sent) => HostFetchResponse;
  call(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<RawResponse>;
  stream(type: string, id: string, headers?: Record<string, string>): Promise<RawResponse>;
  hints(candidates: unknown[], headers?: Record<string, string>): Promise<RawResponse>;
}

// Feed fixtures follow the layout DMM's cached feed served in a live run
// (2026-11-28): an RSS 2.0 channel with <torznab:response offset total>;
// items with the title, guid = the info hash, <size>, <link> and an
// <enclosure> holding the magnet, and torznab:attr size, seeders and peers
// (100 when cached, 1 when not), infohash, magneturl, cachedon (on paths
// naming several providers) and downloadvolumefactor 0. Release names and
// hashes are made up.

/** A feed page. `total` defaults to the page's own length (a complete answer). */
export function xmlFeed(items: string[], total: number = items.length, offset = 0): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:torznab="http://torznab.com/schemas/2015/feed">` +
    `<channel><title>DMM</title><description>Debrid Media Manager</description>` +
    `<torznab:response offset="${offset}" total="${total}"/>` +
    items.join("") +
    `</channel></rss>`
  );
}

export function xmlItem(o: { title: string; hash: string; size?: number; cached?: boolean; cachedOn?: string }): string {
  const magnet = `magnet:?xt=urn:btih:${o.hash}&amp;dn=${encodeURIComponent(o.title)}`;
  const seeders = o.cached === false ? 1 : 100;
  const size = o.size ?? 0;
  return (
    `<item><title>${o.title}</title><guid isPermaLink="false">${o.hash}</guid>` +
    `<size>${size}</size><link>${magnet}</link>` +
    `<enclosure url="${magnet}" length="${size}" type="application/x-bittorrent"/>` +
    `<torznab:attr name="size" value="${size}"/>` +
    `<torznab:attr name="seeders" value="${seeders}"/><torznab:attr name="peers" value="${seeders}"/>` +
    `<torznab:attr name="infohash" value="${o.hash}"/>` +
    `<torznab:attr name="magneturl" value="${magnet}"/>` +
    (o.cachedOn !== undefined ? `<torznab:attr name="cachedon" value="${o.cachedOn}"/>` : "") +
    `<torznab:attr name="downloadvolumefactor" value="0"/>` +
    `</item>`
  );
}

/** DMM's Torznab error document (HTTP 200 for 100, 101, 102, 202 and 900; HTTP 429 for 500). */
export function xmlError(code: string, description: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><error code="${code}" description="${description}"/>`;
}

/** What DMM answered a wrong key in the live run: HTTP 200 and this document. */
export const WRONG_KEY_BODY = xmlError("100", "Incorrect user credentials.");

/** A made-up 40-hex info hash from a number. */
export function hash(n: number): string {
  return n.toString(16).padStart(8, "0").repeat(5);
}

export function xmlOk(body: string): HostFetchResponse {
  return { status: 200, headers: { "Content-Type": "application/xml" }, body };
}

export function jsonOk(doc: unknown): HostFetchResponse {
  return { status: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify(doc) };
}

export function rig(
  opts: { key?: string | null; settings?: Record<string, unknown>; poolSize?: number; version?: "1.0.0" | "1.0.1" | "1.1.0" | "1.2.0" | "1.3.0" | "1.3.1"; hostApi?: number | null; create?: typeof createDmm } = {},
): Rig {
  const sent: Sent[] = [];
  const clock = { t: Date.UTC(2026, 10, 27, 12, 0, 0) };
  const host = createMockHostClient();
  host.state.limits = { ...host.state.limits, poolSize: opts.poolSize ?? 1 };
  if (opts.key !== null) host.state.secrets.set("sponsorKey", opts.key ?? KEY);
  const r: Rig = {
    host,
    sent,
    settings: { ...(opts.settings ?? {}) },
    clock,
    reply: () => xmlOk(xmlFeed([])),
    call: async () => ({ status: 0, body: null }),
    stream: async () => ({ status: 0, body: null }),
    hints: async () => ({ status: 0, body: null }),
  };
  host.state.httpHandler = (req: HostFetchRequest) => {
    const s: Sent = {
      method: req.method ?? "GET",
      url: new URL(req.url),
      headers: { ...(req.headers ?? {}) },
      body: req.body ?? "",
      timeoutMs: req.timeoutMs,
    };
    sent.push(s);
    return r.reply(s);
  };
  (host as { settings?: unknown }).settings = { get: () => ({ ...r.settings }) };
  const v = opts.version ?? "1.1.0";
  const [m, sc]: [Record<string, any>, unknown] =
    v === "1.0.0"
      ? [manifest10, schema10]
      : v === "1.0.1"
        ? [manifest101, schema101]
        : v === "1.2.0"
          ? [manifest120, schema120]
          : v === "1.3.0"
            ? [manifest130, schema130]
            : v === "1.3.1"
              ? [manifest131, schema131]
              : [manifest11, schema11];
  const manifest = { ...m, ether: { ...m.ether, settings: sc } } as unknown as Manifest;
  const season = v === "1.3.0" || v === "1.3.1";
  const timing = v === "1.0.1" || v === "1.2.0" || season ? ADDON_TIMING : NATIVE_TIMING;
  const hintsTiming = v === "1.2.0" || season ? SEARCH_HINTS_TIMING : PLAY_HINTS_TIMING;
  const dmm = (opts.create ?? createDmm)({
    manifest,
    host,
    now: () => clock.t,
    cacheHints: v === "1.1.0" || v === "1.2.0" || season,
    timing,
    hintsTiming,
    seasonAnswers: season,
    incompleteAnswers: v === "1.3.1",
  });
  // Ether v0.3.32 sends hostApiVersion 2 with every hosted call; 0.3.31 and older send none. 1.3.1 tests default to 2.
  r.hostApi = opts.hostApi === null ? undefined : (opts.hostApi ?? (v === "1.3.1" ? 2 : undefined));
  r.call = async (method, path, body, headers) => {
    const req = { method, path, headers, body: body === undefined ? undefined : JSON.stringify(body) };
    const res = await dmm.handle(r.hostApi === undefined ? req : { ...req, hostApiVersion: r.hostApi });
    return res;
  };
  r.stream = (type, id, headers) => r.call("GET", `/stream/${type}/${encodeURIComponent(id)}.json`, undefined, headers);
  r.hints = (candidates, headers) => r.call("POST", "/ether/debrid/hints", { candidates }, headers);
  return r;
}

export function streamsOf(res: RawResponse): Array<Record<string, any>> {
  return ((res.body as { streams?: Array<Record<string, any>> })?.streams ?? []) as Array<Record<string, any>>;
}

/** Every string the plugin left in KV and logs, for leak checks. */
export function storedText(host: MockHostClient): string {
  const parts: string[] = [];
  for (const [k, v] of host.state.kv) parts.push(k, v);
  for (const l of host.state.logs) parts.push(JSON.stringify(l));
  return parts.join("\n");
}
