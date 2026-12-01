import { describe, expect, test } from "bun:test";
import { hash, rig, streamsOf, xmlFeed, xmlItem, xmlOk } from "./helpers.ts";
import { ADDON_TIMING, NATIVE_TIMING, RETURN_MARGIN_MS, fetchCap, searchEnd } from "../src/feed.ts";

const MOVIE = "tt0000001";
const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z"); // whole seconds, as Ether sends it
const full = (from: number) => xmlOk(xmlFeed(Array.from({ length: 100 }, (_, i) => xmlItem({ title: `N.${from + i}`, hash: hash(from + i) })), 300));

describe("1.0.1 time limits (pure)", () => {
  test("a search ends at Ether's deadline less the margin, never more than 15 s after entry", () => {
    expect(searchEnd(ADDON_TIMING, 0, 20_000)).toBe(15_000);
    expect(searchEnd(ADDON_TIMING, 0, 60_000)).toBe(15_000);
    expect(searchEnd(ADDON_TIMING, 0, undefined)).toBe(15_000); // no header: the 20 s route, capped
    expect(searchEnd(ADDON_TIMING, 0, 5_000)).toBe(5_000 - RETURN_MARGIN_MS);
    expect(searchEnd(ADDON_TIMING, 0, 0)).toBe(-RETURN_MARGIN_MS);
    expect(searchEnd(ADDON_TIMING, 0, NaN)).toBe(15_000);
  });

  test("1.0.0 and 1.1.0 keep their entry timer: 2.7 s, whatever the header says", () => {
    expect(searchEnd(NATIVE_TIMING, 0, 20_000)).toBe(2_700);
    expect(searchEnd(NATIVE_TIMING, 0, 1_000)).toBe(2_700);
    expect([fetchCap(NATIVE_TIMING, 2_700, false), fetchCap(NATIVE_TIMING, 2_700, true)]).toEqual([2_500, 2_000]);
    expect([fetchCap(NATIVE_TIMING, 1_800, false), fetchCap(NATIVE_TIMING, 1_800, true)]).toEqual([1_800, 1_800]);
  });

  test("a fetch waits at most 8 s; the first of two keeps 3 s for the second when both fit", () => {
    expect(fetchCap(ADDON_TIMING, 14_700, false)).toBe(8_000);
    expect(fetchCap(ADDON_TIMING, 14_700, true)).toBe(8_000);
    expect(fetchCap(ADDON_TIMING, 9_000, true)).toBe(6_000);
    expect(fetchCap(ADDON_TIMING, 6_000, true)).toBe(3_000);
    expect(fetchCap(ADDON_TIMING, 5_000, true)).toBe(5_000); // no room for two: page one may use it all
    expect(fetchCap(ADDON_TIMING, 1_700, false)).toBe(1_700);
    expect(fetchCap(ADDON_TIMING, -50, false)).toBe(-50);
  });
});

describe("1.0.1 searches", () => {
  test("with Ether's 20 s: one feed request waits 8 s, and so does each of two pages", async () => {
    const one = rig({ version: "1.0.1" });
    await one.stream("movie", MOVIE, { "X-Ether-Deadline": at(one.clock.t + 20_000) });
    expect(one.sent.map((s) => s.timeoutMs)).toEqual([8_000]);

    const two = rig({ version: "1.0.1", settings: { resultCap: 200 } });
    two.reply = (s) => {
      two.clock.t += 2_500; // DMM's usual time for a page
      return full(Number(s.url.searchParams.get("offset") ?? 0) + 1);
    };
    expect(streamsOf(await two.stream("movie", MOVIE, { "X-Ether-Deadline": at(two.clock.t + 20_000) }))).toHaveLength(200);
    expect(two.sent.map((s) => s.timeoutMs)).toEqual([8_000, 8_000]);
  });

  test("the whole search stays inside 15 s: a slow first page shortens the second", async () => {
    const r = rig({ version: "1.0.1", settings: { resultCap: 200 } });
    r.reply = (s) => {
      r.clock.t += 8_000;
      return full(Number(s.url.searchParams.get("offset") ?? 0) + 1);
    };
    await r.stream("movie", MOVIE, { "X-Ether-Deadline": at(r.clock.t + 20_000) });
    expect(r.sent.map((s) => s.timeoutMs)).toEqual([8_000, 7_000]);
  });

  test("a second page only with 3 s left", async () => {
    const slow = rig({ version: "1.0.1", settings: { resultCap: 200 } });
    slow.reply = () => {
      slow.clock.t += 12_100;
      return full(1);
    };
    expect(streamsOf(await slow.stream("movie", MOVIE, { "X-Ether-Deadline": at(slow.clock.t + 20_000) }))).toHaveLength(100);
    expect(slow.sent).toHaveLength(1);

    const fits = rig({ version: "1.0.1", settings: { resultCap: 200 } });
    fits.reply = () => {
      fits.clock.t += 11_900;
      return full(1);
    };
    await fits.stream("movie", MOVIE, { "X-Ether-Deadline": at(fits.clock.t + 20_000) });
    expect(fits.sent.map((s) => s.timeoutMs)).toEqual([8_000, 3_100]);
  });

  test("a slow reservation for the second page leaves under 3 s: not sent, and the reservation completed", async () => {
    const r = rig({ version: "1.0.1", settings: { resultCap: 200 } });
    const put = r.host.kv.put;
    let puts = 0;
    r.host.kv.put = async (k, v) => {
      if (k === "dmm:limit" && puts++ === 1) r.clock.t += 600; // the second reservation's write: 3.2 s left becomes 2.6 s
      return put(k, v);
    };
    r.reply = () => {
      r.clock.t += 11_800;
      return full(1);
    };
    expect(streamsOf(await r.stream("movie", MOVIE, { "X-Ether-Deadline": at(r.clock.t + 20_000) }))).toHaveLength(100);
    expect(r.sent).toHaveLength(1);
    // The next write settles the unsent reservation: no entry stays in flight but the new search's own.
    r.reply = () => xmlOk(xmlFeed([]));
    await r.stream("movie", MOVIE, { "X-Ether-Deadline": at(r.clock.t + 20_000) });
    const f = JSON.parse(r.host.state.kv.get("dmm:limit")!).f as Array<[number, number]>;
    expect([f.length, f.filter((e) => e[1] === 1).length]).toEqual([3, 1]);
  });

  test("less time from Ether than expected: the fetches shrink to its deadline less the margin", async () => {
    const r = rig({ version: "1.0.1" });
    await r.stream("movie", MOVIE, { "X-Ether-Deadline": at(r.clock.t + 5_000) });
    await r.stream("movie", MOVIE, { "X-Ether-Deadline": at(r.clock.t + 3_000) });
    await r.stream("movie", MOVIE, { "X-Ether-Deadline": at(r.clock.t + 1_000) });
    expect(r.sent.map((s) => s.timeoutMs)).toEqual([4_700, 2_700, 700]);

    const two = rig({ version: "1.0.1", settings: { resultCap: 200 } });
    two.reply = () => full(1);
    await two.stream("movie", MOVIE, { "X-Ether-Deadline": at(two.clock.t + 2_000) });
    expect(two.sent.map((s) => s.timeoutMs)).toEqual([1_700]); // no room for a second page

    const slowEntry = rig({ version: "1.0.1" });
    const get = slowEntry.host.secret.get;
    slowEntry.host.secret.get = (n: string) => {
      slowEntry.clock.t += 900;
      return get(n);
    };
    await slowEntry.stream("movie", MOVIE, { "X-Ether-Deadline": at(slowEntry.clock.t + 5_000) });
    expect(slowEntry.sent[0].timeoutMs).toBe(3_800);
  });

  test("no time left by Ether's deadline: nothing reserved, nothing sent, an empty answer", async () => {
    const r = rig({ version: "1.0.1" });
    const res = await r.stream("movie", MOVIE, { "X-Ether-Deadline": at(r.clock.t) });
    expect([res.status, streamsOf(res)]).toEqual([200, []]);
    expect(r.sent).toHaveLength(0);
    expect(r.host.state.kv.has("dmm:limit")).toBe(false);
  });

  test("no deadline header: the 20 s route, capped at 15 s", async () => {
    const r = rig({ version: "1.0.1", settings: { resultCap: 200 } });
    r.reply = (s) => {
      r.clock.t += 9_000;
      return full(Number(s.url.searchParams.get("offset") ?? 0) + 1);
    };
    await r.stream("movie", MOVIE);
    expect(r.sent.map((s) => s.timeoutMs)).toEqual([8_000, 6_000]);
  });

  test("an episode's two requests go out together, each with 8 s", async () => {
    const r = rig({ version: "1.0.1" });
    await r.stream("series", "tt0000002:3:4", { "X-Ether-Deadline": at(r.clock.t + 20_000) });
    expect(r.sent.map((s) => [s.url.searchParams.get("ep"), s.timeoutMs])).toEqual([
      ["4", 8_000],
      [null, 8_000],
    ]);
  });

  test("the settings test waits at most 8 s, inside the call's deadline", async () => {
    const r = rig({ version: "1.0.1" });
    await r.call("POST", "/ether/test", {}, { "X-Ether-Deadline": at(r.clock.t + 30_000) });
    await r.call("POST", "/ether/test", {}, { "X-Ether-Deadline": at(r.clock.t + 2_000) });
    await r.call("POST", "/ether/test", {});
    expect(r.sent.map((s) => s.timeoutMs)).toEqual([8_000, 1_700, 8_000]);
  });

  test("1.0.0 keeps its fixed 2.5 s and ignores a longer deadline", async () => {
    const r = rig({ version: "1.0.0" });
    await r.stream("movie", MOVIE, { "X-Ether-Deadline": at(r.clock.t + 20_000) });
    await r.call("POST", "/ether/test", {}, { "X-Ether-Deadline": at(r.clock.t + 30_000) });
    expect(r.sent.map((s) => s.timeoutMs)).toEqual([2_500, 2_500]);
  });
});
