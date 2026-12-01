import { describe, expect, test } from "bun:test";
import { KEY, hash, jsonOk, rig, storedText, streamsOf, WRONG_KEY_BODY, xmlError, xmlFeed, xmlItem, xmlOk } from "./helpers.ts";
import { COUNTERS_KV_KEY, Limiter, keyId, keyPauseKvKey, retryAfterMs } from "../src/limiter.ts";
import { sha256Hex } from "../src/sha256.ts";

const MOVIE = "tt0000001";
const health = async (r: ReturnType<typeof rig>) => (await r.call("GET", "/ether/health")).body as { status: string; reason?: string };
const counters = (r: ReturnType<typeof rig>) => JSON.parse(r.host.state.kv.get(COUNTERS_KV_KEY)!);

describe("sha256", () => {
  test("known vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
  });
});

describe("feed budget", () => {
  test("20 feed requests a minute, then nothing sent and an empty answer until the window clears", async () => {
    const r = rig();
    for (let i = 0; i < 20; i++) {
      expect((await r.stream("movie", MOVIE)).status).toBe(200);
      r.clock.t += 1000;
    }
    const res = await r.stream("movie", MOVIE);
    expect([res.status, streamsOf(res)]).toEqual([200, []]);
    expect(r.sent).toHaveLength(20);
    expect(await health(r)).toEqual({ status: "attention", reason: "This minute's DMM feed limit is used up; searches resume at 12:01:00 UTC." });
    r.clock.t += 40_000; // the first send leaves the window
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(21);
  });

  test("the counters are not per key: a new key does not reset them", async () => {
    const r = rig();
    for (let i = 0; i < 20; i++) await r.stream("movie", MOVIE);
    r.host.state.secrets.set("sponsorKey", "another-key");
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(20);
    expect([...r.host.state.kv.keys()]).toEqual([COUNTERS_KV_KEY]);
  });

  test("the owner can keep part of the feed budget for other tools", async () => {
    const r = rig({ settings: { feedPerMinute: 5 } });
    for (let i = 0; i < 8; i++) await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(5);
    expect((await r.call("POST", "/ether/test", {})).body).toMatchObject({ ok: false, message: expect.stringContaining("used up") });
    expect(r.sent).toHaveLength(5);
  });

  test("nothing is sent unless the effective pool size is 1", async () => {
    for (const poolSize of [2, 4, 0]) {
      const r = rig({ poolSize });
      const res = await r.stream("movie", MOVIE);
      expect(res.status).toBe(200);
      expect(streamsOf(res)).toEqual([]);
      expect(r.sent).toHaveLength(0);
      expect(await health(r)).toMatchObject({ status: "attention" });
      expect((await r.call("POST", "/ether/test", {})).body).toMatchObject({ ok: false });
      expect(r.sent).toHaveLength(0);
    }
    const none = rig();
    none.host.runtime = undefined;
    await none.stream("movie", MOVIE);
    expect(none.sent).toHaveLength(0);
  });

  test("a KV failure on read or write sends nothing", async () => {
    const reads = rig();
    reads.host.kv.get = () => {
      throw new Error("kv down");
    };
    expect(streamsOf(await reads.stream("movie", MOVIE))).toEqual([]);
    expect(reads.sent).toHaveLength(0);

    const writes = rig();
    writes.host.kv.put = () => {
      throw new Error("quota");
    };
    expect(streamsOf(await writes.stream("movie", MOVIE))).toEqual([]);
    expect(writes.sent).toHaveLength(0);
  });

  test("a damaged record fails closed, is rewritten closed for one window, then sending resumes", async () => {
    const t0 = Date.UTC(2026, 10, 27, 12, 0, 0);
    const bad = [
      "{not json",
      "[]",
      JSON.stringify({ v: 1, f: [], a: [], fb: 0, ab: 0 }),
      JSON.stringify({ v: 2, f: ["x"], a: [], fb: 0, ab: 0 }),
      JSON.stringify({ v: 2, f: [], a: [[t0, -1]], fb: 0, ab: 0 }),
      JSON.stringify({ v: 2, f: [], a: [], fb: null, ab: 0 }),
      JSON.stringify({ v: 2, f: [], a: [], fb: 0, ab: 0 }), // the earlier layout
      JSON.stringify({ v: 3, f: [[t0, 2]], a: [], fb: 0, ab: 0 }),
      JSON.stringify({ v: 3, f: [t0], a: [], fb: 0, ab: 0 }),
      JSON.stringify({ v: 3, f: [], a: [[t0, 1]], fb: 0, ab: 0 }),
      JSON.stringify({ v: 3, f: [[t0 + 10 * 60_000, 0]], a: [], fb: 0, ab: 0 }), // a send far in the future
      "", // an empty record is damaged; only a missing one starts empty
    ];
    for (const raw of bad) {
      const r = rig();
      r.host.state.kv.set(COUNTERS_KV_KEY, raw);
      await r.stream("movie", MOVIE);
      expect([raw, r.sent.length]).toEqual([raw, 0]);
      expect(counters(r)).toEqual({ v: 3, f: [], a: [], fb: t0 + 60_000, ab: t0 + 60_000, why: "state" });
      expect((await health(r)).reason).toContain("damaged");
      r.clock.t += 30_000;
      await r.stream("movie", MOVIE);
      expect(r.sent).toHaveLength(0);
      r.clock.t += 31_000;
      await r.stream("movie", MOVIE);
      expect(r.sent).toHaveLength(1);
    }
  });

  test("a damaged key pause is rewritten as a pause for one window, not cleared", async () => {
    const t0 = Date.UTC(2026, 10, 27, 12, 0, 0);
    const k = rig();
    k.host.state.kv.set(keyPauseKvKey(keyId(KEY)), "{\"v\":1,\"until\":\"soon\"}");
    await k.stream("movie", MOVIE);
    expect(k.sent).toHaveLength(0);
    expect(JSON.parse(k.host.state.kv.get(keyPauseKvKey(keyId(KEY)))!)).toEqual({ v: 1, until: t0 + 60_000, code: "0", scope: "all" });
    await k.stream("movie", MOVIE);
    expect(k.sent).toHaveLength(0);
    expect((await health(k)).status).toBe("attention");
    k.clock.t += 61_000;
    await k.stream("movie", MOVIE);
    expect(k.sent).toHaveLength(1);

    // The rewrite fails: the pause is kept in memory and written later.
    const m = rig();
    m.host.state.kv.set(keyPauseKvKey(keyId(KEY)), "[]");
    const put = m.host.kv.put;
    m.host.kv.put = (key: string, v: string) => {
      if (key.startsWith("dmm:pause:")) throw new Error("kv down");
      return put(key, v);
    };
    await m.stream("movie", MOVIE);
    m.host.kv.put = put;
    await m.stream("movie", MOVIE);
    expect(m.sent).toHaveLength(0);
    expect(JSON.parse(m.host.state.kv.get(keyPauseKvKey(keyId(KEY)))!)).toMatchObject({ until: t0 + 60_000, scope: "all" });
  });

  test("a missing record starts an empty window", async () => {
    const r = rig();
    expect(r.host.state.kv.has(COUNTERS_KV_KEY)).toBe(false);
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(1);
  });

  test("a send counts from when its request completed: a slow KV write cannot fit 21 sends in 60 s", async () => {
    const r = rig();
    const t0 = r.clock.t;
    const seen: number[] = [];
    r.reply = () => {
      seen.push(r.clock.t);
      return xmlOk(xmlFeed([]));
    };
    const put = r.host.kv.put;
    let slow = true;
    r.host.kv.put = async (k: string, v: string) => {
      if (slow) {
        slow = false;
        r.clock.t += 900; // the first reservation's write takes 0.9 s
      }
      return put(k, v);
    };
    await r.stream("movie", MOVIE);
    for (let i = 1; i < 20; i++) {
      r.clock.t = t0 + 1000 + i * 1000;
      await r.stream("movie", MOVIE);
    }
    expect(seen).toHaveLength(20);
    r.clock.t = t0 + 60_000; // 59.1 s after DMM saw the first
    await r.stream("movie", MOVIE);
    expect(seen).toHaveLength(20);
    r.clock.t = t0 + 60_900;
    await r.stream("movie", MOVIE);
    expect(seen).toHaveLength(21);
    expect(seen[20] - seen[0]).toBeGreaterThanOrEqual(60_000);
  });

  test("a slow request counts from its completion", async () => {
    const r = rig({ settings: { feedPerMinute: 1 } });
    const t0 = r.clock.t;
    r.reply = () => {
      r.clock.t += 2000;
      return xmlOk(xmlFeed([]));
    };
    await r.stream("movie", MOVIE);
    r.clock.t = t0 + 61_000;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(1);
    r.clock.t = t0 + 62_000;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(2);
  });

  test("a reservation whose request never completed counts a full window after it could last have reached DMM", async () => {
    const r = rig();
    const t0 = r.clock.t;
    const id = keyId(KEY);
    const crashed = new Limiter();
    expect(await crashed.reserveFeed(r.host, id, t0, { perMinute: 1, torbox: false })).toMatchObject({ ok: true, at: t0 });
    // The instance stops; a new one reads the in-flight entry.
    const next = new Limiter();
    expect(await next.reserveFeed(r.host, id, t0 + 74_000, { perMinute: 1, torbox: false })).toMatchObject({ ok: false, reason: "full", until: t0 + 75_000 });
    expect(await next.reserveFeed(r.host, id, t0 + 75_000, { perMinute: 1, torbox: false })).toMatchObject({ ok: true });
    // Availability likewise.
    const a = rig();
    expect(await crashed.reserveAvail(a.host, id, t0, 1, [1])).toMatchObject({ ok: true, granted: 1 });
    expect(await new Limiter().reserveAvail(a.host, id, t0 + 74_000, 1, [1])).toMatchObject({ ok: false, reason: "full", until: t0 + 75_000 });
  });

  test("availability calls count from completion too", async () => {
    const r = rig({ settings: { shareHashes: true, availabilityPerMinute: 1 } });
    const t0 = r.clock.t;
    r.reply = () => {
      r.clock.t += 300;
      return jsonOk({ available: [] });
    };
    await r.hints([{ infoHash: hash(1), private: false, providerKinds: ["realdebrid"] }]);
    r.clock.t = t0 + 60_100;
    await r.hints([{ infoHash: hash(1), private: false, providerKinds: ["realdebrid"] }]);
    expect(r.sent).toHaveLength(1);
    r.clock.t = t0 + 60_300;
    await r.hints([{ infoHash: hash(1), private: false, providerKinds: ["realdebrid"] }]);
    expect(r.sent).toHaveLength(2);
  });

  test("the slot is reserved before the request goes out", async () => {
    const r = rig();
    let seenInKv = -1;
    r.reply = () => {
      seenInKv = counters(r).f.length;
      return xmlOk(xmlFeed([]));
    };
    await r.stream("movie", MOVIE);
    expect(seenInKv).toBe(1);
  });
});

describe("DMM's 429", () => {
  test("closes the feed for Retry-After; the search answers empty", async () => {
    const r = rig();
    r.reply = () => ({ status: 429, headers: { "Retry-After": "120" }, body: xmlError("500", "Request limit reached") });
    const res = await r.stream("movie", MOVIE);
    expect([res.status, streamsOf(res)]).toEqual([200, []]);
    expect(await health(r)).toEqual({ status: "attention", reason: "DMM asked to slow down; searches resume at 12:02:00 UTC." });
    r.reply = () => xmlOk(xmlFeed([]));
    r.clock.t += 60_000;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(1);
    r.clock.t += 61_000;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(2);
  });

  test("the full Retry-After is honoured, in seconds or as a date, even above an hour", async () => {
    const now = Date.UTC(2026, 0, 1);
    expect(retryAfterMs({ "retry-after": "30" }, now)).toBe(30_000);
    expect(retryAfterMs({ "Retry-After": new Date(now + 90_000).toUTCString() }, now)).toBe(90_000);
    expect(retryAfterMs({ "Retry-After": new Date(now + 3 * 3600_000).toUTCString() }, now)).toBe(3 * 3600_000);
    expect(retryAfterMs({}, now)).toBe(60_000);
    expect(retryAfterMs({ "Retry-After": "7200" }, now)).toBe(7_200_000);

    const r = rig();
    r.reply = () => ({ status: 429, headers: { "Retry-After": "7200" }, body: xmlError("500", "Request limit reached") });
    await r.stream("movie", MOVIE);
    r.reply = () => xmlOk(xmlFeed([]));
    r.clock.t += 3601_000;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(1);
    r.clock.t += 3600_000;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(2);
  });

  test("a pause that could not be written is kept in memory, enforced, and written later", async () => {
    const r = rig();
    const put = r.host.kv.put;
    r.reply = () => {
      r.host.kv.put = () => {
        throw new Error("kv down");
      };
      return { status: 429, headers: { "Retry-After": "300" }, body: xmlError("500", "Request limit reached") };
    };
    await r.stream("movie", MOVIE);
    expect(counters(r).fb).toBe(0); // not written
    r.host.kv.put = put;
    r.reply = () => xmlOk(xmlFeed([]));
    r.clock.t += 120_000;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(1);
    expect(counters(r).fb).toBe(Date.UTC(2026, 10, 27, 12, 5, 0)); // written on the next request
    r.clock.t += 181_000;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(2);
  });

  test("a key pause that could not be written is kept too", async () => {
    const r = rig();
    const put = r.host.kv.put;
    r.reply = () => {
      r.host.kv.put = () => {
        throw new Error("kv down");
      };
      return xmlOk(xmlError("101", "Sponsorship lapsed"));
    };
    await r.stream("movie", MOVIE);
    r.host.kv.put = put;
    r.clock.t += 60_000;
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(1);
    expect(JSON.parse(r.host.state.kv.get(keyPauseKvKey(keyId(KEY)))!)).toMatchObject({ code: "101", scope: "all" });
  });
});

describe("key refusals", () => {
  for (const code of ["100", "101"]) {
    test(`error ${code} pauses feed and availability for the key for an hour`, async () => {
      const r = rig({ settings: { shareHashes: true } });
      r.reply = () => xmlOk(xmlError(code, "Refused"));
      const res = await r.stream("movie", MOVIE);
      expect([res.status, streamsOf(res)]).toEqual([200, []]);
      expect(await health(r)).toEqual({
        status: "attention",
        reason: `DMM refused the sponsor key (error ${code}); requests pause until 13:00:00 UTC.`,
      });
      r.clock.t += 59 * 60_000;
      await r.stream("movie", MOVIE);
      const h = await r.hints([{ infoHash: hash(1), private: false, providerKinds: ["realdebrid"] }]);
      expect(h.body).toEqual({ cached: {} });
      expect(r.sent).toHaveLength(1);
      r.clock.t += 2 * 60_000;
      r.reply = () => xmlOk(xmlFeed([]));
      await r.stream("movie", MOVIE);
      expect(r.sent).toHaveLength(2);
    });
  }

  test("only the key's pause is per key: another key searches at once", async () => {
    const r = rig();
    r.reply = () => xmlOk(WRONG_KEY_BODY);
    await r.stream("movie", MOVIE);
    r.host.state.secrets.set("sponsorKey", "another-key");
    r.reply = () => xmlOk(xmlFeed([]));
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(2);
  });

  test("error 102 (no TorBox key at DMM) pauses only feeds that include TorBox, never availability", async () => {
    const r = rig({ settings: { services: ["rd", "tb"], shareHashes: true } });
    r.reply = (s) => (s.url.pathname.endsWith("/availability") ? { status: 200, headers: {}, body: JSON.stringify({ available: [] }) } : xmlOk(xmlError("102", "TorBox key missing")));
    const t = await r.call("POST", "/ether/test", {});
    expect((t.body as any).ok).toBe(false);
    expect((t.body as any).message).toContain("TorBox");
    expect((t.body as any).message).toContain("not affected");
    expect((await health(r)).reason).toContain("error 102");
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(1); // paused for TorBox feeds
    await r.hints([{ infoHash: hash(1), private: false, providerKinds: ["realdebrid"] }]);
    expect(r.sent.map((s) => s.url.pathname)).toEqual(["/api/torznab/rd/tb/cached/api", "/api/sponsor/availability"]);
    r.settings.services = ["rd"];
    expect(await health(r)).toEqual({ status: "ok" });
    r.reply = () => xmlOk(xmlFeed([]));
    await r.stream("movie", MOVIE);
    expect(r.sent.map((s) => s.url.pathname)[2]).toBe("/api/torznab/rd/cached/api");
  });

  test("a 429 during a key pause neither shortens it nor changes its reason", async () => {
    const r = rig();
    r.reply = () => xmlOk(xmlError("101", "Sponsorship lapsed"));
    await r.stream("movie", MOVIE);
    // The owner tests again (the test may check a paused key) and DMM answers 429.
    r.reply = () => ({ status: 429, headers: { "Retry-After": "30" }, body: xmlError("500", "Request limit reached") });
    await r.call("POST", "/ether/test", {});
    r.clock.t += 31_000;
    r.reply = () => xmlOk(xmlFeed([]));
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(2);
    expect((await health(r)).reason).toBe("DMM refused the sponsor key (error 101); requests pause until 13:00:00 UTC.");
  });

  test("a refusal seen by the settings test is persisted like any other", async () => {
    const r = rig();
    r.reply = () => xmlOk(WRONG_KEY_BODY);
    const refused = await r.call("POST", "/ether/test", {});
    expect(refused.body).toEqual({ ok: false, message: "DMM refused the sponsor key (error 100: Incorrect user credentials.)." });
    r.reply = () => xmlOk(xmlFeed([]));
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(1);
    expect((await health(r)).status).toBe("attention");
  });

  test("the settings test checks a refused key again and clears the pause when it works", async () => {
    const r = rig();
    r.reply = () => xmlOk(WRONG_KEY_BODY);
    await r.stream("movie", MOVIE);
    r.reply = () => xmlOk(xmlFeed([xmlItem({ title: "Any", hash: hash(1) })]));
    expect((await r.call("POST", "/ether/test", {})).body).toMatchObject({ ok: true });
    expect(await health(r)).toEqual({ status: "ok" });
    await r.stream("movie", MOVIE);
    expect(r.sent).toHaveLength(3);
  });

  test("the key is never stored in KV or logged; only its fingerprint names its pause", async () => {
    const r = rig({ settings: { shareHashes: true } });
    r.reply = (s) =>
      s.url.pathname.endsWith("/availability") ? { status: 429, headers: {}, body: "" } : xmlOk(xmlError("101", `echo ${KEY}`));
    await r.stream("movie", MOVIE);
    await r.call("POST", "/ether/test", {});
    await r.hints([{ infoHash: hash(1), private: false, providerKinds: ["realdebrid"] }]);
    expect(storedText(r.host)).not.toContain(KEY);
    expect([...r.host.state.kv.keys()].sort()).toEqual([COUNTERS_KV_KEY, `dmm:pause:${keyId(KEY)}`]);
    expect(keyId(KEY)).toMatch(/^[0-9a-f]{32}$/);
    const t = await r.call("POST", "/ether/test", {});
    expect(JSON.stringify(t.body)).not.toContain(KEY);
  });
});

describe("availability budget", () => {
  test("calls and hashes a minute; grants what fits, never waits", async () => {
    const r = rig();
    const l = new Limiter();
    const id = keyId(KEY);
    const t = r.clock.t;
    expect(await l.reserveAvail(r.host, id, t, 25, Array(24).fill(1))).toEqual({ ok: true, granted: 24, at: t });
    expect(await l.reserveAvail(r.host, id, t, 25, [1, 1])).toEqual({ ok: true, granted: 1, at: t });
    expect(await l.reserveAvail(r.host, id, t, 25, [1])).toMatchObject({ ok: false, reason: "full" });
    expect(await l.reserveFeed(r.host, id, t, { perMinute: 20, torbox: false })).toMatchObject({ ok: true, granted: 1 });

    const h = rig();
    expect(await l.reserveAvail(h.host, id, t, 25, Array(24).fill(100))).toMatchObject({ ok: true, granted: 24 });
    expect(await l.reserveAvail(h.host, id, t, 25, [100])).toMatchObject({ ok: true, granted: 1 });
    // 25 calls of at most 100 hashes cannot pass 2,500, but the hash window is kept on its own too.
    const h2 = rig();
    expect(await l.reserveAvail(h2.host, id, t, 25, [2000, 400])).toMatchObject({ ok: true, granted: 2 });
    expect(await l.reserveAvail(h2.host, id, t, 25, [101, 100])).toMatchObject({ ok: false, reason: "full" });
    expect(await l.reserveAvail(h2.host, id, t, 25, [100, 1])).toMatchObject({ ok: true, granted: 1 });
    const owner = rig();
    expect(await l.reserveAvail(owner.host, id, t, 3, [1, 1, 1, 1])).toMatchObject({ ok: true, granted: 3 });
  });

  test("a cancel drops only the reservation's own in-flight rows, once each, and a row already gone is skipped", async () => {
    const r = rig();
    const l = new Limiter();
    const id = keyId(KEY);
    const t = r.clock.t;
    expect(await l.reserveAvail(r.host, id, t, 25, [7, 9])).toMatchObject({ ok: true, granted: 2 });
    expect(await l.reserveAvail(r.host, id, t + 1, 25, [7])).toMatchObject({ ok: true, granted: 1 });
    l.cancelAvail(t, [7, 9, 9]); // a second 9 finds nothing
    l.cancelAvail(t, [7]); // already dropped by the first cancel: nothing
    expect(await l.reserveAvail(r.host, id, t + 2, 25, [1])).toMatchObject({ ok: true, granted: 1 });
    expect(counters(r).a).toEqual([
      [t + 1, 7, 1],
      [t + 2, 1, 1],
    ]);
    // Nothing is held back once written: a later cancel of the same rows changes nothing.
    l.cancelAvail(t, [7, 9]);
    expect(await l.reserveAvail(r.host, id, t + 3, 25, [1])).toMatchObject({ ok: true, granted: 1 });
    expect(counters(r).a).toHaveLength(3);
  });
});
