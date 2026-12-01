// 1.2.0 reads DMM's own counters (x-ratelimit-limit, -remaining, -reset) from
// its answers, so use of the same key elsewhere is counted too. An answer only
// leaves its reading in memory; the lane's next reservation writes it.

import { describe, expect, test } from "bun:test";
import { KEY, hash, jsonOk, rig, streamsOf, xmlError, xmlFeed, xmlOk } from "./helpers.ts";
import * as lim from "../src/limiter.ts";
import { COUNTERS_KV_KEY, Limiter, keyId, keyPauseKvKey } from "../src/limiter.ts";
import type { HostFetchResponse } from "../src/sdk/host.ts";

const MOVIE = "tt0000001";
const EPISODE = "tt0000002:1:2";
const T0 = Date.UTC(2026, 10, 27, 12, 0, 0);
const on = { shareHashes: true };
const BOTH = ["realdebrid", "alldebrid"];
const cand = (n: number, kinds = BOTH) => ({ infoHash: hash(n), private: false, providerKinds: kinds });
const hundred = (from = 1) => Array.from({ length: 100 }, (_, i) => cand(from + i));
const counters = (r: ReturnType<typeof rig>) => JSON.parse(r.host.state.kv.get(COUNTERS_KV_KEY)!);
const health = async (r: ReturnType<typeof rig>) => (await r.call("GET", "/ether/health")).body as { status: string; reason?: string };

/** DMM's three headers as the live service sends them: the reset in epoch ms, the answer's Date + 60 s. */
const rl = (limit: number | string, remaining: number | string, reset: number | string = T0 + 60_000): Record<string, string> => ({
  "x-ratelimit-limit": String(limit),
  "x-ratelimit-remaining": String(remaining),
  "x-ratelimit-reset": String(reset),
});
const feedWith = (h: Record<string, string>, body = xmlFeed([])): HostFetchResponse => ({ ...xmlOk(body), headers: { ...xmlOk(body).headers, ...h } });
const availWith = (h: Record<string, string>): HostFetchResponse => ({ ...jsonOk({ available: [] }), headers: { ...jsonOk({}).headers, ...h } });
const svc = (s: { body: string }) => JSON.parse(s.body).service as string;
/** DMM's 429 as the live service sent it: the three headers with nothing left, and Retry-After 60. */
const feed429 = (h: Record<string, string> = rl(20, 0)): HostFetchResponse => ({
  status: 429,
  headers: { "content-type": "application/xml", "retry-after": "60", ...h },
  body: xmlError("500", "Request limit reached"),
});
const avail429 = (h: Record<string, string> = rl(25, 0)): HostFetchResponse => ({
  status: 429,
  headers: { "content-type": "application/json", "retry-after": "60", ...h },
  body: JSON.stringify({ error: "Rate limit exceeded" }),
});
/** limiter.ts TOKEN_MARGIN_MS (checked below). */
const TOKEN_MARGIN_MS = 1_500;
const FREE = T0 + 60_000 + TOKEN_MARGIN_MS; // a row stamped T0 frees its place

/** A bare limiter on the mock host (pool 1). */
function bare() {
  const r = rig({ version: "1.2.0" });
  return { r, host: r.host, l: new Limiter(), id: keyId("k") };
}

describe("reading the headers", () => {
  test("names in any case; numbers only; the reset in epoch ms", () => {
    expect(lim.readRateHeaders(rl(20, 4), T0)).toEqual({ limit: 20, remaining: 4, reset: T0 + 60_000 });
    expect(lim.readRateHeaders({ "X-RateLimit-Limit": "25", "X-RATELIMIT-REMAINING": " 0 ", "x-RateLimit-Reset": String(T0 + 60_000) }, T0)).toEqual({
      limit: 25,
      remaining: 0,
      reset: T0 + 60_000,
    });
  });

  test("missing, malformed, negative or inconsistent: nothing", () => {
    const bad: Array<Record<string, string> | undefined> = [
      undefined,
      {},
      { "x-ratelimit-limit": "20", "x-ratelimit-remaining": "4" }, // no reset
      { "x-ratelimit-remaining": "4", "x-ratelimit-reset": String(T0 + 60_000) }, // no limit
      rl("20a", 4),
      rl(20, "four"),
      rl(20, -1),
      rl(-20, 4),
      rl(20, "4.5"),
      rl(20, ""),
      rl(0, 0), // no budget at all is not a reading
      rl(20, 21), // more left than the limit
      rl(20, 4, Math.floor(T0 / 1000) + 60), // epoch seconds, not ms
      rl(20, 4, 60), // a delta, not a time
      rl(20, 4, T0 + 24 * 3600_000), // a day ahead
      rl(20, 4, T0 - 3600_000), // an hour ago
      rl(20, 4, "soon"),
    ];
    for (const h of bad) expect(lim.readRateHeaders(h, T0)).toBeNull();
  });
});

describe("1.2.0 feed: the service's count", () => {
  test("DMM reports more use than counted here: rows are added and admission stops at the cap", async () => {
    const r = rig({ version: "1.2.0" });
    r.reply = () => feedWith(rl(20, 4)); // another tool used 15 of the minute
    await r.stream("movie", MOVIE);
    expect(counters(r).f).toEqual([[T0, 1]]); // the answer wrote nothing
    await r.stream("movie", MOVIE); // the next reservation takes the reading in
    expect(counters(r).f).toHaveLength(17);
    expect(counters(r).f.slice(1, 16)).toEqual(Array(15).fill([T0, 0]));
    for (let i = 0; i < 10; i++) await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(5);
    expect(counters(r).f).toHaveLength(20);
    expect(await health(r)).toEqual({ status: "attention", reason: "This minute's DMM feed limit is used up; searches resume at 12:01:01 UTC." });
  });

  test("DMM reports less use than counted here: nothing is removed", async () => {
    const r = rig({ version: "1.2.0" });
    for (let i = 0; i < 5; i++) await r.stream("movie", MOVIE);
    r.reply = () => feedWith(rl(20, 19));
    for (let i = 0; i < 20; i++) await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(20);
    expect(counters(r).f).toHaveLength(20);
  });

  test("the settings test reads the headers too", async () => {
    const r = rig({ version: "1.2.0" });
    r.reply = () => feedWith(rl(20, 4));
    expect((await r.call("POST", "/ether/test", {})).body).toMatchObject({ ok: true });
    await r.stream("movie", MOVIE);
    expect(counters(r).f).toHaveLength(17);
  });

  test("an episode's two parallel answers are one update: the own sibling is not counted twice, in either order", async () => {
    for (const used of [
      [1, 2],
      [2, 1],
      [2, 2],
    ]) {
      const r = rig({ version: "1.2.0" });
      let n = 0;
      r.reply = () => feedWith(rl(20, 20 - used[n++]));
      await r.stream("series", EPISODE);
      expect(r.sent).toHaveLength(2);
      r.reply = () => xmlOk(xmlFeed([]));
      await r.stream("movie", MOVIE);
      expect(counters(r).f).toHaveLength(3);
    }
    const r = rig({ version: "1.2.0" });
    let n = 0;
    const used = [9, 4];
    r.reply = () => feedWith(rl(20, 20 - used[n++]));
    await r.stream("series", EPISODE);
    r.reply = () => xmlOk(xmlFeed([]));
    await r.stream("movie", MOVIE);
    expect(counters(r).f).toHaveLength(9 + 1); // the higher of the two, once, and the new reservation
  });

  test("a lower limit reported by DMM is enforced; a higher one never raises the configured limit", async () => {
    const low = rig({ version: "1.2.0" });
    low.reply = () => feedWith(rl(5, 4));
    for (let i = 0; i < 10; i++) await low.stream("movie", MOVIE);
    expect(low.sent).toHaveLength(5);
    expect(await health(low)).toMatchObject({ status: "attention", reason: expect.stringContaining("feed limit is used up") });

    const mine = rig({ version: "1.2.0", settings: { feedPerMinute: 3 } });
    mine.reply = () => feedWith(rl(1000, 999, T0 + 60_000));
    for (let i = 0; i < 10; i++) await mine.stream("movie", MOVIE);
    expect(mine.sent).toHaveLength(3);
  });

  test("rows free their place 60 s and the margin after they count, in 1.2.0 only", async () => {
    expect(lim.TOKEN_MARGIN_MS).toBe(TOKEN_MARGIN_MS);
    const r = rig({ version: "1.2.0" });
    for (let i = 0; i < 20; i++) await r.stream("movie", MOVIE);
    r.clock.t = T0 + 60_000;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(20);
    r.clock.t = FREE;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(21);

    const old = rig({ version: "1.1.0" });
    for (let i = 0; i < 20; i++) await old.stream("movie", MOVIE);
    old.clock.t = T0 + 60_000;
    await old.stream("movie", MOVIE);
    expect(old.sent).toHaveLength(21);
  });

  test("nothing left on a 200: the lane fills, no pause; the next call goes when the oldest own row frees", async () => {
    const r = rig({ version: "1.2.0" });
    for (let i = 0; i < 5; i++) {
      r.clock.t = T0 + i * 1000;
      await r.stream("movie", MOVIE);
    }
    r.clock.t = T0 + 5000;
    r.reply = () => feedWith(rl(20, 0, T0 + 65_000));
    await r.stream("movie", MOVIE);
    r.reply = () => xmlOk(xmlFeed([]));
    r.clock.t = FREE - 1;
    await r.stream("movie", MOVIE); // refused: the reading, stamped when it was read, fills the lane
    expect(r.sent).toHaveLength(6);
    expect(counters(r)).toEqual({ v: 3, f: [...[0, 1, 2, 3, 4, 5].map((i) => [T0 + i * 1000, 0]), ...Array(14).fill([T0 + 5000, 0])], a: [], fb: 0, ab: 0 });
    r.clock.t = FREE;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(7);
  });

  test("a 429 with the headers after 20 own calls over 15 s: no fixed pause, the first own row frees the next place", async () => {
    const r = rig({ version: "1.2.0" });
    for (let i = 0; i < 19; i++) {
      r.clock.t = T0 + Math.round((i * 15_000) / 19);
      await r.stream("movie", MOVIE);
    }
    r.clock.t = T0 + 15_000;
    r.reply = () => feed429(rl(20, 0, T0 + 75_000)); // another tool took one place
    expect(streamsOf(await r.stream("movie", MOVIE))).toEqual([]);
    expect(r.sent).toHaveLength(20);
    const c = counters(r);
    expect([c.f.length, c.fb, c.ab, c.why]).toEqual([20, 0, 0, undefined]); // the 429's own row is one of the 20: nothing added
    expect(await health(r)).toEqual({ status: "attention", reason: "This minute's DMM feed limit is used up; searches resume at 12:01:01 UTC." });
    r.reply = () => xmlOk(xmlFeed([]));
    r.clock.t = FREE - 1;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(20);
    r.clock.t = FREE; // not T0 + 15 s + 60 s
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(21);
  });

  test("a 429 with the headers when every place went to another tool: closed 60 s and the margin from the 429", async () => {
    const r = rig({ version: "1.2.0" });
    r.reply = () => feed429();
    await r.stream("movie", MOVIE);
    r.reply = () => xmlOk(xmlFeed([]));
    r.clock.t = FREE - 1;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(1);
    const c = counters(r);
    expect([c.f.length, c.fb, c.why]).toEqual([20, 0, undefined]);
    r.clock.t = FREE;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(2);
  });

  test("the settings test's 429 with the headers says when the limiter has room", async () => {
    const r = rig({ version: "1.2.0" });
    r.reply = () => feed429();
    expect((await r.call("POST", "/ether/test", {})).body).toEqual({ ok: false, message: "The feed limit is used up for this minute; try again in 62 s." });
    expect(counters(r)).toEqual({ v: 3, f: [[T0, 1]], a: [], fb: 0, ab: 0 }); // the reading is not written yet
  });

  test("a 429 without usable headers: today's backoff only", async () => {
    for (const h of [{}, rl(20, 0, "soon"), { "x-ratelimit-remaining": "0" }]) {
      const r = rig({ version: "1.2.0" });
      r.reply = () => ({ status: 429, headers: { "Retry-After": "120", ...h }, body: xmlError("500", "Request limit reached") });
      await r.stream("movie", MOVIE);
      expect(counters(r)).toMatchObject({ fb: T0 + 120_000, why: "rate" });
      expect(counters(r).f).toHaveLength(1);
    }
    // A refusal whose counters still show room: counted, and no Retry-After pause.
    const room = rig({ version: "1.2.0" });
    room.reply = () => ({ status: 429, headers: { "Retry-After": "120", ...rl(20, 3) }, body: xmlError("500", "Request limit reached") });
    await room.stream("movie", MOVIE);
    expect(counters(room)).toEqual({ v: 3, f: [[T0, 1]], a: [], fb: 0, ab: 0 });
    room.reply = () => xmlOk(xmlFeed([]));
    await room.stream("movie", MOVIE);
    expect(room.sent).toHaveLength(2);
    expect(counters(room)).toMatchObject({ fb: 0, ab: 0 });
    expect(counters(room).f).toHaveLength(17 + 1);
    const r = rig({ version: "1.2.0" });
    r.reply = () => feed429({});
    expect((await r.call("POST", "/ether/test", {})).body).toEqual({ ok: false, message: "DMM asked to slow down; try again in 60 s." });
    expect(counters(r).fb).toBe(T0 + 60_000);
  });

  test("malformed headers change nothing; mixed-case names are read", async () => {
    for (const h of [{}, rl("x", 4), rl(20, 21), rl(20, -3), rl(20, 4, Math.floor(T0 / 1000) + 60), { "x-ratelimit-limit": "20", "x-ratelimit-remaining": "0" }]) {
      const r = rig({ version: "1.2.0" });
      r.reply = () => feedWith(h);
      await r.stream("movie", MOVIE);
      expect(counters(r)).toEqual({ v: 3, f: [[T0, 1]], a: [], fb: 0, ab: 0 }); // the reservation only, as today
    }
    const r = rig({ version: "1.2.0" });
    r.reply = () => feedWith({ "X-RateLimit-Limit": "20", "X-RateLimit-Remaining": "4", "X-RateLimit-Reset": String(T0 + 60_000) });
    await r.stream("movie", MOVIE);
    await r.stream("movie", MOVIE);
    expect(counters(r).f).toHaveLength(17);
  });

  test("KV failing after the answer: the search still answers, and the next reservation written takes the reading in", async () => {
    const r = rig({ version: "1.2.0" });
    const put = r.host.kv.put;
    r.reply = () => {
      r.host.kv.put = () => {
        throw new Error("kv down");
      };
      return feedWith(rl(20, 4), xmlFeed([]));
    };
    expect((await r.stream("movie", MOVIE)).status).toBe(200);
    r.reply = () => xmlOk(xmlFeed([]));
    r.clock.t = T0 + 1000;
    await r.stream("movie", MOVIE); // its reservation cannot be written: nothing sent, the reading kept
    expect(r.sent).toHaveLength(1);
    expect(counters(r)).toEqual({ v: 3, f: [[T0, 1]], a: [], fb: 0, ab: 0 }); // only the first reservation was written
    r.host.kv.put = put;
    r.clock.t = T0 + 2000;
    for (let i = 0; i < 25; i++) await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(5); // DMM's 16, then four more
    expect(counters(r).f.slice(0, 16)).toEqual(Array(16).fill([T0, 0]));
    expect(counters(r).f).toHaveLength(20);
  });
});

describe("1.2.0 availability: the service's count", () => {
  test("two parallel answers in either order are one update with the higher use", async () => {
    for (const [rd, ad] of [
      [5, 7],
      [7, 5],
    ]) {
      const r = rig({ version: "1.2.0", settings: on });
      let puts = 0;
      const put = r.host.kv.put;
      r.host.kv.put = (k: string, v: string) => {
        puts++;
        return put(k, v);
      };
      r.reply = (s) => availWith(rl(25, 25 - (svc(s) === "rd" ? rd : ad)));
      await r.hints([cand(1)]);
      expect(r.sent.map(svc)).toEqual(["rd", "ad"]);
      expect([counters(r).a.length, puts]).toEqual([2, 1]); // the reservation only
      r.reply = () => jsonOk({ available: [] });
      await r.hints([cand(2)]);
      expect([counters(r).a.length, puts]).toEqual([7 + 2, 2]); // the next reservation's one write
    }
  });

  test("the same answer again counts nothing twice", async () => {
    const { host, l, id } = bare();
    const adm = await l.reserveAvail(host, id, T0, 25, [1, 1]);
    expect(adm.ok).toBe(true);
    l.complete("avail", T0, 2, T0 + 100);
    l.observe("avail", [rl(25, 18), rl(25, 20)], T0 + 100);
    l.observe("avail", [rl(25, 18), rl(25, 20)], T0 + 100);
    l.observe("avail", [rl(25, 20), rl(25, 18)], T0 + 200);
    expect((await l.reserveAvail(host, id, T0 + 300, 25, [1])).ok).toBe(true);
    expect((await l.reserveAvail(host, id, T0 + 400, 25, [1])).ok).toBe(true); // taken in once
    const c = JSON.parse(host.state.kv.get(COUNTERS_KV_KEY)!);
    expect(c.a).toEqual([
      [T0 + 100, 1, 0],
      [T0 + 100, 1, 0],
      ...Array(5).fill([T0 + 100, 0, 0]),
      [T0 + 300, 1, 1],
      [T0 + 400, 1, 1],
    ]);
  });

  test("hash totals are unchanged by added rows", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    r.reply = () => availWith(rl(25, 5));
    await r.hints(hundred());
    r.reply = () => jsonOk({ available: [] });
    await r.hints(hundred(1000)); // takes DMM's 20 in: 18 rows with no hashes, then two calls
    const a = counters(r).a as number[][];
    expect(a).toHaveLength(22);
    expect(a.reduce((n, e) => n + e[1], 0)).toBe(400);
    // Three calls are left of the 25, hashes are not the limit: 2,100 left of 2,500.
    for (let i = 0; i < 4; i++) await r.hints(hundred(1100 + i * 100));
    expect(r.sent).toHaveLength(2 + 2 + 3);
  });

  test("a lower reported limit is enforced; nothing left fills availability only, with no pause", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    r.reply = () => availWith(rl(3, 2));
    await r.hints([cand(1)]); // two calls; DMM says one used of three
    await r.hints([cand(2)]); // room for one
    expect(r.sent.map(svc)).toEqual(["rd", "ad", "rd"]);

    const z = rig({ version: "1.2.0", settings: on });
    z.reply = () => availWith(rl(25, 0, T0 + 45_000));
    await z.hints([cand(1)]);
    await z.hints([cand(2)]); // refused: the reading fills the lane
    expect(z.sent).toHaveLength(2);
    expect(counters(z)).toMatchObject({ fb: 0, ab: 0 });
    expect(counters(z).a).toHaveLength(25);
    z.reply = () => xmlOk(xmlFeed([]));
    await z.stream("movie", MOVIE); // the feed carries on
    expect(z.sent).toHaveLength(3);
  });

  test("both services' 429s with the headers: one update, no fixed pause, open again when the rows free", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    r.reply = () => avail429();
    expect((await r.hints([cand(1)])).body).toEqual({ cached: {} });
    r.reply = () => jsonOk({ available: [] });
    r.clock.t = FREE - 1;
    await r.hints([cand(2)]);
    expect(r.sent).toHaveLength(2);
    const c = counters(r);
    expect([c.a.length, c.ab, c.fb, c.why]).toEqual([25, 0, 0, undefined]);
    r.clock.t = FREE;
    await r.hints([cand(3)]);
    expect(r.sent.slice(2).map(svc)).toEqual(["rd", "ad"]);
  });

  test("an availability 429 without usable headers keeps today's backoff, written by the next reservation in 1.2.0", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    r.reply = () => ({ status: 429, headers: { "Retry-After": "30" }, body: "" });
    await r.hints([cand(1)]);
    expect(counters(r)).toMatchObject({ ab: 0 }); // held in memory
    await r.hints([cand(2)]);
    expect(r.sent).toHaveLength(2);
    expect(counters(r)).toMatchObject({ ab: T0 + 30_000, why: "rate" });
    const old = rig({ version: "1.1.0", settings: on });
    old.reply = () => ({ status: 429, headers: { "Retry-After": "30" }, body: "" });
    await old.hints([cand(1)]);
    expect(counters(old)).toMatchObject({ ab: T0 + 30_000, why: "rate" }); // written before answering, as before
  });
});

describe("lanes stay apart", () => {
  test("feed headers never touch availability, and the reverse", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    r.reply = () => feedWith(rl(2, 0)); // feed: nothing left of 2
    await r.stream("movie", MOVIE);
    r.reply = () => availWith(rl(25, 25));
    await r.hints([cand(1)]);
    expect(r.sent.slice(1).map(svc)).toEqual(["rd", "ad"]);
    r.reply = () => xmlOk(xmlFeed([]));
    await r.stream("movie", MOVIE); // DMM's feed limit of 2 is used
    expect(r.sent).toHaveLength(3);
    const c = counters(r);
    expect([c.f.length, c.a.length, c.fb, c.ab]).toEqual([2, 2, 0, 0]);

    const v = rig({ version: "1.2.0", settings: on });
    v.reply = () => availWith(rl(1, 0));
    await v.hints([cand(1)]);
    v.reply = () => xmlOk(xmlFeed([]));
    for (let i = 0; i < 25; i++) await v.stream("movie", MOVIE);
    expect(v.sent).toHaveLength(2 + 20);
    expect([counters(v).a.length, counters(v).ab, counters(v).fb]).toEqual([2, 0, 0]);
  });
});

describe("the reconciliation itself", () => {
  test("an own request still in flight is not counted twice", async () => {
    const { host, l, id } = bare();
    const a = await l.reserveFeed(host, id, T0, { perMinute: 20, torbox: false });
    const b = await l.reserveFeed(host, id, T0 + 10, { perMinute: 20, torbox: false });
    expect([a.ok, b.ok]).toEqual([true, true]);
    l.complete("feed", T0, 1, T0 + 500); // a answered; b still on its way
    l.observe("feed", [rl(20, 18)], T0 + 500); // DMM saw both
    await l.reserveFeed(host, id, T0 + 600, { perMinute: 20, torbox: false });
    expect(JSON.parse(host.state.kv.get(COUNTERS_KV_KEY)!).f).toEqual([
      [T0 + 500, 0],
      [T0 + 10, 1],
      [T0 + 600, 1],
    ]); // nothing added
    l.observe("feed", [rl(20, 16)], T0 + 700); // DMM saw one more
    await l.reserveFeed(host, id, T0 + 800, { perMinute: 20, torbox: false });
    expect(JSON.parse(host.state.kv.get(COUNTERS_KV_KEY)!).f).toEqual([
      [T0 + 500, 0],
      [T0 + 10, 1],
      [T0 + 600, 1],
      [T0 + 700, 0],
      [T0 + 800, 1],
    ]);
  });

  test("a call reserved and given back unsent no longer counts", async () => {
    const { host, l, id } = bare();
    await l.reserveAvail(host, id, T0, 25, [3, 4]);
    l.cancelAvail(T0, [4]);
    l.complete("avail", T0, 1, T0 + 100);
    l.observe("avail", [rl(25, 22)], T0 + 100);
    await l.reserveAvail(host, id, T0 + 200, 25, [5]);
    const a = JSON.parse(host.state.kv.get(COUNTERS_KV_KEY)!).a;
    expect(a).toEqual([
      [T0 + 100, 3, 0],
      [T0 + 100, 0, 0],
      [T0 + 100, 0, 0],
      [T0 + 200, 5, 1],
    ]);
  });

  test("added rows leave the window exactly 60 s after they were added (without the margin) or 61.5 s (with it)", async () => {
    {
      const { host, id } = bare();
      const l = new Limiter({ marginMs: TOKEN_MARGIN_MS });
      l.observe("feed", [rl(20, 1)], T0);
      expect(await l.reserveFeed(host, id, FREE - 1, { perMinute: 19, torbox: false })).toMatchObject({ ok: false, reason: "full", until: FREE });
      expect((await l.reserveFeed(host, id, FREE, { perMinute: 19, torbox: false })).ok).toBe(true);
    }
    const { host, l, id } = bare();
    l.observe("feed", [rl(30, 10)], T0); // 20 used: capped at the lane's 20
    const before = await l.reserveFeed(host, id, T0 + 59_999, { perMinute: 20, torbox: false });
    expect(before).toMatchObject({ ok: false, reason: "full", until: T0 + 60_000 });
    expect(JSON.parse(host.state.kv.get(COUNTERS_KV_KEY)!).f).toHaveLength(20);
    expect((await l.reserveFeed(host, id, T0 + 60_000, { perMinute: 20, torbox: false })).ok).toBe(true);
  });

  test("rows added never exceed the lane's capacity", async () => {
    const { host, l, id } = bare();
    l.observe("avail", [rl(1000, 1)], T0);
    l.observe("feed", [rl(1000, 1)], T0);
    expect(await l.reserveFeed(host, id, T0, { perMinute: 20, torbox: false })).toMatchObject({ ok: false, reason: "full" });
    expect(await l.reserveAvail(host, id, T0, 25, [1])).toMatchObject({ ok: false, reason: "full" });
    const c = JSON.parse(host.state.kv.get(COUNTERS_KV_KEY)!);
    expect([c.f.length, c.a.length]).toEqual([20, 25]);
  });

  test("nothing left sets no pause and leaves a longer 429 pause as it was", async () => {
    const { host, l, id } = bare();
    await l.pauseRate(host, ["feed"], T0 + 300_000, T0);
    l.observe("feed", [rl(20, 0, T0 + 60_000)], T0 + 1000);
    expect(await l.reserveFeed(host, id, T0 + 2000, { perMinute: 20, torbox: false })).toMatchObject({ ok: false, reason: "rate", until: T0 + 300_000 });
    expect(JSON.parse(host.state.kv.get(COUNTERS_KV_KEY)!)).toMatchObject({ fb: T0 + 300_000, f: Array(20).fill([T0 + 1000, 0]) });
    expect(await l.reserveFeed(host, id, T0 + 200_000, { perMinute: 20, torbox: false })).toMatchObject({ ok: false, reason: "rate", until: T0 + 300_000 });
    const { host: h2, l: l2, id: id2 } = bare();
    l2.observe("avail", [rl(25, 0)], T0);
    expect(await l2.reserveAvail(h2, id2, T0, 25, [1])).toMatchObject({ ok: false, reason: "full" });
    expect(JSON.parse(h2.state.kv.get(COUNTERS_KV_KEY)!)).toMatchObject({ fb: 0, ab: 0 });
  });

  test("repeated 429s do not push the time out further", async () => {
    const { host, id } = bare();
    const l = new Limiter({ marginMs: TOKEN_MARGIN_MS });
    const ask = { perMinute: 20, torbox: false };
    l.observe("feed", [rl(20, 0)], T0);
    expect(await l.reserveFeed(host, id, T0 + 10_000, ask)).toMatchObject({ ok: false, reason: "full", until: FREE });
    l.observe("feed", [rl(20, 0, T0 + 90_000)], T0 + 30_000);
    l.observe("feed", [rl(20, 0, T0 + 110_000), rl(20, 0, T0 + 110_000)], T0 + 50_000);
    expect(await l.reserveFeed(host, id, FREE - 1, ask)).toMatchObject({ ok: false, reason: "full", until: FREE });
    expect(JSON.parse(host.state.kv.get(COUNTERS_KV_KEY)!).f).toEqual(Array(20).fill([T0, 0]));
    expect((await l.reserveFeed(host, id, FREE, ask)).ok).toBe(true);
  });

  test("keeping a reading reads and writes no KV; no valid answer keeps nothing", async () => {
    const { host, l, id } = bare();
    const get = host.kv.get;
    const put = host.kv.put;
    let touched = 0;
    host.kv.get = () => {
      touched++;
      throw new Error("kv down");
    };
    host.kv.put = () => {
      touched++;
      throw new Error("kv down");
    };
    l.observe("feed", [rl(20, 4)], T0);
    l.observe("avail", [rl(25, 0)], T0);
    l.observe("feed", [undefined, {}, rl(20, 21)], T0);
    expect(touched).toBe(0);
    host.kv.get = get;
    host.kv.put = put;
    const fresh = bare();
    fresh.l.observe("feed", [undefined, {}, rl(20, 21)], T0);
    await fresh.l.reserveFeed(fresh.host, fresh.id, T0 + 100, { perMinute: 20, torbox: false });
    expect(JSON.parse(fresh.host.state.kv.get(COUNTERS_KV_KEY)!).f).toEqual([[T0 + 100, 1]]);
    await l.reserveFeed(host, id, T0 + 100, { perMinute: 20, torbox: false });
    expect(JSON.parse(host.state.kv.get(COUNTERS_KV_KEY)!).f).toHaveLength(16 + 1);
  });

  test("a damaged record when the reading is taken in: reset as today, the reading kept for the next reservation", async () => {
    const { host, id } = bare();
    const l = new Limiter({ marginMs: TOKEN_MARGIN_MS });
    host.state.kv.set(COUNTERS_KV_KEY, "{oops");
    l.observe("feed", [rl(20, 4)], T0);
    expect(await l.reserveFeed(host, id, T0 + 100, { perMinute: 20, torbox: false })).toMatchObject({ ok: false, reason: "state" });
    expect(JSON.parse(host.state.kv.get(COUNTERS_KV_KEY)!)).toEqual({ v: 3, f: [], a: [], fb: T0 + 60_100, ab: T0 + 60_100, why: "state" });
    expect((await l.reserveFeed(host, id, T0 + 60_100, { perMinute: 20, torbox: false })).ok).toBe(true);
    expect(JSON.parse(host.state.kv.get(COUNTERS_KV_KEY)!).f).toEqual([...Array(16).fill([T0, 0]), [T0 + 60_100, 1]]);
  });

  test("a failed write, then one that works: the rows counted first are added once, not counted again", async () => {
    const { host, l, id } = bare();
    const ask = { perMinute: 20, torbox: false };
    for (let i = 0; i < 3; i++) await l.reserveFeed(host, id, T0 - 50_000, ask);
    l.complete("feed", T0 - 50_000, 3, T0 - 50_000);
    l.observe("feed", [rl(20, 15)], T0); // 5 used, 3 of them own rows: 2 to add
    const put = host.kv.put;
    host.kv.put = () => {
      throw new Error("kv down");
    };
    expect(await l.reserveFeed(host, id, T0 + 100, ask)).toMatchObject({ ok: false, reason: "kv" });
    host.kv.put = put;
    // Meanwhile a write elsewhere pruned the three own rows; the reading still adds its 2.
    host.state.kv.set(COUNTERS_KV_KEY, JSON.stringify({ v: 3, f: [], a: [], fb: 0, ab: 0 }));
    expect((await l.reserveFeed(host, id, T0 + 20_000, ask)).ok).toBe(true);
    expect((await l.reserveFeed(host, id, T0 + 20_100, ask)).ok).toBe(true);
    expect(JSON.parse(host.state.kv.get(COUNTERS_KV_KEY)!).f).toEqual([[T0, 0], [T0, 0], [T0 + 20_000, 1], [T0 + 20_100, 1]]);
  });

  test("an availability write takes a feed reading in too: rows it prunes are not added back", async () => {
    const { host, id } = bare();
    const l = new Limiter({ marginMs: TOKEN_MARGIN_MS });
    const ask = { perMinute: 20, torbox: false };
    for (let i = 0; i < 19; i++) expect((await l.reserveFeed(host, id, T0, ask)).ok).toBe(true);
    l.complete("feed", T0, 19, T0);
    expect((await l.reserveFeed(host, id, T0 + 59_000, ask)).ok).toBe(true);
    l.complete("feed", T0 + 59_000, 1, T0 + 59_000);
    l.observe("feed", [rl(20, 0)], T0 + 59_000); // full: the 20 counted here
    expect((await l.reserveAvail(host, id, T0 + 62_000, 25, [1])).ok).toBe(true); // prunes the 19
    expect((await l.reserveFeed(host, id, T0 + 62_100, ask)).ok).toBe(true);
    expect(JSON.parse(host.state.kv.get(COUNTERS_KV_KEY)!).f).toEqual([
      [T0 + 59_000, 0],
      [T0 + 62_100, 1],
    ]);
  });

  test("a reading older than the window and the margin is dropped", async () => {
    const { host, id } = bare();
    const l = new Limiter({ marginMs: TOKEN_MARGIN_MS });
    l.observe("feed", [rl(20, 0)], T0);
    expect((await l.reserveFeed(host, id, FREE, { perMinute: 20, torbox: false })).ok).toBe(true);
    expect(JSON.parse(host.state.kv.get(COUNTERS_KV_KEY)!).f).toEqual([[FREE, 1]]);
  });

  test("health shows a reading not written yet, and writes nothing", async () => {
    const r = rig({ version: "1.2.0" });
    r.reply = () => feedWith(rl(20, 0));
    await r.stream("movie", MOVIE);
    let puts = 0;
    const put = r.host.kv.put;
    r.host.kv.put = (k: string, v: string) => {
      puts++;
      return put(k, v);
    };
    expect(await health(r)).toEqual({ status: "attention", reason: "This minute's DMM feed limit is used up; searches resume at 12:01:01 UTC." });
    expect(puts).toBe(0);
    expect(counters(r)).toEqual({ v: 3, f: [[T0, 1]], a: [], fb: 0, ab: 0 });
  });
});

describe("no KV after DMM answers (1.2.0)", () => {
  test("slow KV does not delay the hints answer: no KV call after the requests return", async () => {
    const refused = (status: number): HostFetchResponse => ({ status, headers: { "content-type": "application/json" }, body: "{}" });
    for (const reply of [
      () => availWith(rl(25, 3)),
      () => avail429(rl(25, 3)),
      () => avail429(),
      () => avail429({}),
      () => refused(401),
      () => refused(403),
    ]) {
      const r = rig({ version: "1.2.0", settings: on });
      const start = r.clock.t;
      let answered = false;
      let late = 0;
      const slow = <A extends unknown[], R>(f: (...a: A) => R) => (...a: A): R => {
        if (answered) late++;
        r.clock.t += 300; // a slow KV call
        return f(...a);
      };
      r.host.kv.get = slow(r.host.kv.get);
      r.host.kv.put = slow(r.host.kv.put);
      r.reply = () => {
        r.clock.t = start + 1_750; // DMM answers late in the call
        answered = true;
        return reply();
      };
      expect((await r.hints([cand(1)])).status).toBe(200);
      expect(r.sent).toHaveLength(2);
      expect(late).toBe(0);
      expect(r.clock.t).toBe(start + 1_750); // back before Ether's 2 s
    }
  });

  test("a hints pause held in memory is in force for the next reservation, which writes it", async () => {
    const pauseKv = keyPauseKvKey(keyId(KEY));
    for (const status of [429, 401, 403]) {
      const r = rig({ version: "1.2.0", settings: on });
      r.reply = () => (status === 429 ? avail429({}) : { status, headers: {}, body: "{}" });
      await r.hints([cand(1)]);
      expect([counters(r).ab, r.host.state.kv.get(pauseKv)]).toEqual([0, undefined]); // nothing written yet
      expect(await health(r)).toMatchObject({ status: status === 429 ? "ok" : "attention" }); // health shows a key pause; availability pauses are not reported
      r.reply = () => jsonOk({ available: [] });
      await r.hints([cand(2)]);
      expect(r.sent).toHaveLength(2); // refused by the pause
      if (status === 429) {
        expect(counters(r)).toMatchObject({ ab: T0 + 60_000, why: "rate" });
      } else {
        expect(JSON.parse(r.host.state.kv.get(pauseKv)!)).toEqual({ v: 1, until: T0 + 3600_000, code: String(status), scope: "all" });
        await r.stream("movie", MOVIE);
        expect(r.sent).toHaveLength(2); // a refused key stops the feed too
      }
    }
  });

  test("a held pause whose write fails stays in force and is written by a later reservation", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    r.reply = () => avail429({});
    await r.hints([cand(1)]);
    const put = r.host.kv.put;
    r.host.kv.put = () => {
      throw new Error("kv down");
    };
    r.reply = () => jsonOk({ available: [] });
    await r.hints([cand(2)]);
    r.host.kv.put = put;
    expect(counters(r).ab).toBe(0);
    await r.hints([cand(3)]);
    expect(r.sent).toHaveLength(2);
    expect(counters(r)).toMatchObject({ ab: T0 + 60_000, why: "rate" });
  });

  test("a feed search's answer is not followed by KV either", async () => {
    const r = rig({ version: "1.2.0" });
    let answered = false;
    let late = 0;
    const get = r.host.kv.get;
    const put = r.host.kv.put;
    r.host.kv.get = (k: string) => {
      if (answered) late++;
      return get(k);
    };
    r.host.kv.put = (k: string, v: string) => {
      if (answered) late++;
      return put(k, v);
    };
    for (const h of [rl(20, 10), rl(20, 8)]) {
      answered = false;
      r.reply = () => {
        answered = true;
        return feedWith(h);
      };
      await r.stream("movie", MOVIE);
      answered = false;
      r.reply = () => {
        answered = true;
        return feed429(h);
      };
      await r.stream("movie", MOVIE);
    }
    expect(r.sent).toHaveLength(4);
    expect(late).toBe(0);
  });
});

describe("older versions ignore the headers", () => {
  for (const version of ["1.0.0", "1.0.1", "1.1.0"] as const) {
    test(version, async () => {
      const r = rig({ version, settings: on });
      r.reply = (s) => (s.url.pathname.endsWith("/availability") ? availWith(rl(1, 0)) : feedWith(rl(2, 0)));
      for (let i = 0; i < 25; i++) await r.stream("movie", MOVIE);
      expect(r.sent).toHaveLength(20);
      const c = counters(r);
      expect([c.f.length, c.fb, c.ab]).toEqual([20, 0, 0]);
      expect((await r.call("POST", "/ether/test", {})).body).toMatchObject({ ok: false });
      if (version === "1.1.0") {
        r.clock.t += 61_000;
        await r.hints([cand(1)]);
        await r.hints([cand(2)]);
        expect(r.sent.slice(20).map(svc)).toEqual(["rd", "ad", "rd", "ad"]);
        expect(counters(r).a).toHaveLength(4);
      }
    });
  }
});
