import { describe, expect, test } from "bun:test";
import { hash, jsonOk, rig } from "./helpers.ts";
import { MAX_HASHES_PER_CALL, PLAY_HINTS_TIMING, SEARCH_HINTS_TIMING, hintsEnd, hintsFetchMs, plan } from "../src/hints.ts";

const c = (n: number, kinds: string[], priv = false) => ({ infoHash: hash(n), private: priv, providerKinds: kinds });
const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z"); // whole seconds, as Ether sends it
const BOTH = ["realdebrid", "alldebrid"];
/** A search-time ask as Ether sends it: up to 100 torrents, in the order found. */
const hundred = (from = 1, kinds = BOTH) => Array.from({ length: 100 }, (_, i) => c(from + i, kinds));
const on = { shareHashes: true };

describe("1.2.0 hints timing (pure)", () => {
  test("to Ether's deadline less 200 ms, never more than 1.8 s from entry", () => {
    expect(hintsEnd(SEARCH_HINTS_TIMING, 0, 2_000)).toBe(1_800);
    expect(hintsEnd(SEARCH_HINTS_TIMING, 0, 1_000)).toBe(800); // the header rounded a second down
    expect(hintsEnd(SEARCH_HINTS_TIMING, 0, 60_000)).toBe(1_800); // never more than Ether gives a search-time ask
    expect(hintsEnd(SEARCH_HINTS_TIMING, 0, 0)).toBe(-200);
  });

  test("no usable deadline: a fixed 1.8 s from entry", () => {
    expect(hintsEnd(SEARCH_HINTS_TIMING, 0, undefined)).toBe(1_800);
    expect(hintsEnd(SEARCH_HINTS_TIMING, 0, NaN)).toBe(1_800);
  });

  test("each availability request gets what is left; 1.1.0 keeps 450 ms from entry and 350 ms per request", () => {
    expect(hintsFetchMs(SEARCH_HINTS_TIMING, 1_234)).toBe(1_234);
    expect(hintsEnd(PLAY_HINTS_TIMING, 0, 2_000)).toBe(450);
    expect(hintsEnd(PLAY_HINTS_TIMING, 0, 0)).toBe(450);
    expect(hintsEnd(PLAY_HINTS_TIMING, 0, undefined)).toBe(450);
    expect([hintsFetchMs(PLAY_HINTS_TIMING, 100), hintsFetchMs(PLAY_HINTS_TIMING, 5_000)]).toEqual([350, 350]);
    expect([PLAY_HINTS_TIMING.minFetchMs, SEARCH_HINTS_TIMING.minFetchMs]).toEqual([350, 250]);
  });
});

describe("1.2.0 search-time hints: time", () => {
  test("deadline given: each request waits until 200 ms before it", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    r.reply = () => jsonOk({ available: [] });
    await r.hints([c(1, BOTH)], { "X-Ether-Deadline": at(r.clock.t + 2_000) });
    expect(r.sent.map((s) => s.timeoutMs)).toEqual([1_800, 1_800]);
    await r.hints([c(2, ["realdebrid"])], { "X-Ether-Deadline": at(r.clock.t + 1_000) });
    expect(r.sent[2].timeoutMs).toBe(800);
  });

  test("time spent before the request comes off its timeout", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    r.reply = () => jsonOk({ available: [] });
    const get = r.host.secret.get;
    r.host.secret.get = (n: string) => {
      r.clock.t += 300; // a slow secret read
      return get(n);
    };
    await r.hints([c(1, ["realdebrid"])], { "X-Ether-Deadline": at(r.clock.t + 2_000) });
    expect(r.sent.map((s) => s.timeoutMs)).toEqual([1_500]);
  });

  test("deadline missing or unreadable: 1.8 s from entry", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    r.reply = () => jsonOk({ available: [] });
    await r.hints([c(1, ["realdebrid"])]);
    await r.hints([c(2, ["realdebrid"])], { "X-Ether-Deadline": "soon" });
    expect(r.sent.map((s) => s.timeoutMs)).toEqual([1_800, 1_800]);
  });

  test("deadline too short: an empty answer, nothing reserved, nothing sent", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    const res = await r.hints([c(1, BOTH)], { "X-Ether-Deadline": at(r.clock.t) });
    expect([res.status, res.body]).toEqual([200, { cached: {} }]);
    const get = r.host.secret.get;
    r.host.secret.get = (n: string) => {
      r.clock.t += 600; // 800 ms to the deadline's margin becomes 200 ms, under 250
      return get(n);
    };
    expect((await r.hints([c(2, BOTH)], { "X-Ether-Deadline": at(r.clock.t + 1_000) })).body).toEqual({ cached: {} });
    expect(r.sent).toHaveLength(0);
    expect(r.host.state.kv.has("dmm:limit")).toBe(false);
  });

  test("a slow reservation leaves under 250 ms: given back unsent, nothing left in the record", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    const put = r.host.kv.put;
    r.host.kv.put = async (k, v) => {
      if (k === "dmm:limit") r.clock.t += 600;
      return put(k, v);
    };
    expect((await r.hints([c(1, BOTH)], { "X-Ether-Deadline": at(r.clock.t + 1_000) })).body).toEqual({ cached: {} });
    expect(r.sent).toHaveLength(0);
    // The next write drops the unsent calls: only the new, sent one is counted.
    r.host.kv.put = put;
    r.reply = () => jsonOk({ available: [] });
    await r.hints([c(2, ["realdebrid"])], { "X-Ether-Deadline": at(r.clock.t + 2_000) });
    const a = JSON.parse(r.host.state.kv.get("dmm:limit")!).a as Array<[number, number, number]>;
    expect(a.map((e) => [e[1], e[2]])).toEqual([[1, 1]]);
  });

  test("two calls a minute: unsent calls do not use them up, the next ask sends both at once", async () => {
    const r = rig({ version: "1.2.0", settings: { ...on, availabilityPerMinute: 2 } });
    const put = r.host.kv.put;
    r.host.kv.put = async (k, v) => {
      if (k === "dmm:limit") r.clock.t += 600;
      return put(k, v);
    };
    await r.hints([c(1, BOTH)], { "X-Ether-Deadline": at(r.clock.t + 1_000) });
    expect(r.sent).toHaveLength(0);
    r.host.kv.put = put;
    r.reply = () => jsonOk({ available: [] });
    await r.hints([c(2, BOTH)], { "X-Ether-Deadline": at(r.clock.t + 2_000) });
    expect(r.sent.map((s) => JSON.parse(s.body).service)).toEqual(["rd", "ad"]);
  });

  test("a millisecond deadline header: entry at .900, header 2,000 ms on, about 1,800 ms to spend", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    r.reply = () => jsonOk({ available: [] });
    r.clock.t += 900;
    const ms = (t: number) => new Date(t).toISOString(); // RFC 3339 UTC with .SSS
    expect(ms(r.clock.t + 2_000)).toMatch(/\.900Z$/);
    await r.hints([c(1, ["realdebrid"])], { "X-Ether-Deadline": ms(r.clock.t + 2_000) });
    await r.hints([c(2, ["realdebrid"])], { "X-Ether-Deadline": ms(r.clock.t + 1_250) });
    // Whole seconds still work: .900 + 2 s rounds down to 1,100 ms, less the margin.
    await r.hints([c(3, ["realdebrid"])], { "X-Ether-Deadline": at(r.clock.t + 2_000) });
    expect(r.sent.map((s) => s.timeoutMs)).toEqual([1_800, 1_050, 900]);
  });
});

describe("1.2.0 search-time hints: 100 torrents", () => {
  test("plan: 100 torrents on both services are one call each, 100 hashes in Ether's order", () => {
    const p = plan(hundred(), false);
    expect([...p.keys()]).toEqual(["rd", "ad"]);
    expect(p.get("rd")).toEqual(hundred().map((x) => x.infoHash));
    expect(p.get("ad")).toEqual(p.get("rd"));
    expect(MAX_HASHES_PER_CALL).toBe(100);
    // Split across services: each service's own share, still one call each.
    const split = plan([...hundred(1, ["realdebrid"]).slice(0, 60), ...hundred(61, ["alldebrid"]).slice(0, 40)], false);
    expect([split.get("rd")?.length, split.get("ad")?.length]).toEqual([60, 40]);
    // More than DMM takes in a call: the first 100.
    expect(plan(Array.from({ length: 120 }, (_, i) => c(i + 1, ["realdebrid"])), false).get("rd")).toHaveLength(100);
  });

  test("a 100-torrent ask sends two calls and answers both services' positives", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    r.reply = (s) => {
      const { service, hashes } = JSON.parse(s.body);
      return jsonOk({ available: (service === "rd" ? hashes.slice(0, 3) : hashes.slice(97)).map((h: string) => ({ hash: h })) });
    };
    const res = await r.hints(hundred(), { "X-Ether-Deadline": at(r.clock.t + 2_000) });
    expect(r.sent.map((s) => [JSON.parse(s.body).service, JSON.parse(s.body).hashes.length])).toEqual([
      ["rd", 100],
      ["ad", 100],
    ]);
    expect(res.body).toEqual({
      cached: {
        [hash(1)]: ["realdebrid"],
        [hash(2)]: ["realdebrid"],
        [hash(3)]: ["realdebrid"],
        [hash(98)]: ["alldebrid"],
        [hash(99)]: ["alldebrid"],
        [hash(100)]: ["alldebrid"],
      },
    });
    const a = JSON.parse(r.host.state.kv.get("dmm:limit")!).a as Array<[number, number, number]>;
    expect(a.map((e) => e[1])).toEqual([100, 100]);
  });

  test("100-torrent asks stay inside 25 calls and 2,500 hashes a minute", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    r.reply = () => jsonOk({ available: [] });
    for (let i = 0; i < 12; i++) await r.hints(hundred(1 + i * 100));
    expect(r.sent).toHaveLength(24);
    await r.hints(hundred(1_201)); // room for one call: Real-Debrid only
    expect(r.sent.slice(24).map((s) => JSON.parse(s.body).service)).toEqual(["rd"]);
    expect(r.sent.reduce((n, s) => n + JSON.parse(s.body).hashes.length, 0)).toBe(2_500);
    expect((await r.hints(hundred(1_301))).body).toEqual({ cached: {} });
    expect(r.sent).toHaveLength(25);
  });

  test("a service that does not answer in time gives nothing, never a negative", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    r.reply = (s) => {
      if (JSON.parse(s.body).service === "ad") throw Object.assign(new Error("late"), { code: "timeout" });
      return jsonOk({ available: [{ hash: hash(5) }] });
    };
    const res = await r.hints(hundred(), { "X-Ether-Deadline": at(r.clock.t + 2_000) });
    expect(res.body).toEqual({ cached: { [hash(5)]: ["realdebrid"] } });
  });

  test("no private switch in 1.2.0; flagged private torrents are still left out, and 1.1.0's stored switch does not break an upgrade", async () => {
    const r = rig({ version: "1.2.0", settings: on });
    r.reply = () => jsonOk({ available: [] });
    await r.hints([c(1, ["realdebrid"], true), c(2, ["realdebrid"])]);
    expect(JSON.parse(r.sent[0].body)).toEqual({ service: "rd", hashes: [hash(2)] });
    // A value stored by 1.1.0 is accepted and asks still run (Ether sends no private torrents to a search ask).
    const upgraded = rig({ version: "1.2.0", settings: { ...on, includePrivate: true } });
    upgraded.reply = () => jsonOk({ available: [{ hash: hash(2) }] });
    expect((await upgraded.call("POST", "/ether/configure", { ...on, includePrivate: true })).body).toEqual({ errors: {} });
    expect((await upgraded.hints([c(2, ["realdebrid"])])).body).toEqual({ cached: { [hash(2)]: ["realdebrid"] } });
  });

  test("the switch off: nothing sent, whatever the deadline", async () => {
    const r = rig({ version: "1.2.0" });
    expect((await r.hints(hundred(), { "X-Ether-Deadline": at(r.clock.t + 2_000) })).body).toEqual({ cached: {} });
    expect(r.sent).toHaveLength(0);
  });
});

describe("1.1.0 unchanged", () => {
  test("a 2 s deadline header changes nothing: 350 ms per request", async () => {
    const r = rig({ version: "1.1.0", settings: on });
    r.reply = () => jsonOk({ available: [] });
    await r.hints([c(1, BOTH)], { "X-Ether-Deadline": at(r.clock.t + 2_000) });
    expect(r.sent.map((s) => s.timeoutMs)).toEqual([350, 350]);
  });

  test("a header already past changes nothing either: the entry timer decides", async () => {
    const r = rig({ version: "1.1.0", settings: on });
    r.reply = () => jsonOk({ available: [] });
    await r.hints([c(1, ["realdebrid"])], { "X-Ether-Deadline": at(r.clock.t - 5_000) });
    expect(r.sent.map((s) => s.timeoutMs)).toEqual([350]);
    const get = r.host.secret.get;
    r.host.secret.get = (n: string) => {
      r.clock.t += 101; // 349 ms left, under 350
      return get(n);
    };
    await r.hints([c(2, ["realdebrid"])], { "X-Ether-Deadline": at(r.clock.t + 2_000) });
    expect(r.sent).toHaveLength(1);
  });
});
