import { describe, expect, test } from "bun:test";
import { KEY, hash, jsonOk, rig } from "./helpers.ts";
import { readAvailability, realDebridRefuses } from "../src/hints.ts";

const c = (n: number, kinds: string[], priv = false) => ({ infoHash: hash(n), private: priv, providerKinds: kinds });

describe("switches", () => {
  test("off by default: empty answer, no request, no key read, no KV", async () => {
    const r = rig();
    let secretReads = 0;
    const get = r.host.secret.get;
    r.host.secret.get = (n: string) => {
      secretReads++;
      return get(n);
    };
    const res = await r.hints([c(1, ["realdebrid", "alldebrid"])]);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ cached: {} });
    expect(r.sent).toHaveLength(0);
    expect(secretReads).toBe(0);
    expect(r.host.state.kv.size).toBe(0);
  });

  test("private torrents are left out unless the owner opts in", async () => {
    const r = rig({ settings: { shareHashes: true } });
    r.reply = () => jsonOk({ available: [] });
    await r.hints([c(1, ["realdebrid"], true), c(2, ["realdebrid"])]);
    expect(JSON.parse(r.sent[0].body)).toEqual({ service: "rd", hashes: [hash(2)] });

    const onlyPrivate = rig({ settings: { shareHashes: true } });
    await onlyPrivate.hints([c(1, ["realdebrid"], true)]);
    expect(onlyPrivate.sent).toHaveLength(0);

    const opted = rig({ settings: { shareHashes: true, includePrivate: true } });
    opted.reply = () => jsonOk({ available: [] });
    await opted.hints([c(1, ["realdebrid"], true), c(2, ["realdebrid"])]);
    expect(JSON.parse(opted.sent[0].body)).toEqual({ service: "rd", hashes: [hash(1), hash(2)] });
  });

  test("a hash flagged private anywhere is left out everywhere, also as an unflagged duplicate", async () => {
    const upper = { infoHash: hash(0xabcdef).toUpperCase(), private: false, providerKinds: ["realdebrid", "alldebrid"] };
    const r = rig({ settings: { shareHashes: true } });
    r.reply = () => jsonOk({ available: [] });
    await r.hints([upper, c(2, ["realdebrid"]), c(0xabcdef, ["alldebrid"], true)]);
    expect(r.sent.map((s) => JSON.parse(s.body))).toEqual([{ service: "rd", hashes: [hash(2)] }]);

    const opted = rig({ settings: { shareHashes: true, includePrivate: true } });
    opted.reply = () => jsonOk({ available: [] });
    await opted.hints([upper, c(0xabcdef, ["alldebrid"], true)]);
    expect(opted.sent.map((s) => JSON.parse(s.body))).toEqual([
      { service: "rd", hashes: [hash(0xabcdef)] },
      { service: "ad", hashes: [hash(0xabcdef)] },
    ]);
  });

  test("the include-private switch alone sends nothing", async () => {
    const r = rig({ settings: { includePrivate: true } });
    await r.hints([c(1, ["realdebrid"], true)]);
    expect(r.sent).toHaveLength(0);
  });
});

describe("hints", () => {
  test("one call per DMM service, with the key header; positives only, only pairs asked", async () => {
    const r = rig({ settings: { shareHashes: true } });
    r.reply = (s) => {
      const { service } = JSON.parse(s.body);
      if (service === "rd") return jsonOk({ available: [{ hash: hash(1), filename: "Neutral.Film.2160p.mkv" }, { hash: hash(3) }, { hash: hash(9) }] });
      return jsonOk({ available: [{ hash: hash(2).toUpperCase() }, { hash: hash(1) }] });
    };
    const res = await r.hints([c(1, ["realdebrid", "torbox"]), c(2, ["alldebrid", "plugin:x"]), c(3, ["torbox"])]);
    expect(res.body).toEqual({ cached: { [hash(1)]: ["realdebrid"], [hash(2)]: ["alldebrid"] } });
    expect(r.sent.map((s) => [s.method, s.url.href, s.headers["x-api-key"], JSON.parse(s.body)])).toEqual([
      ["POST", "https://debridmediamanager.com/api/sponsor/availability", KEY, { service: "rd", hashes: [hash(1)] }],
      ["POST", "https://debridmediamanager.com/api/sponsor/availability", KEY, { service: "ad", hashes: [hash(2)] }],
    ]);
    expect(r.sent.every((s) => s.timeoutMs === 350)).toBe(true);
  });

  test("answer shapes: entries as an array or a map, files as an array or a map; missing or false is unknown", () => {
    const asked = [hash(1), hash(2), hash(3), hash(4), hash(5)];
    // Entries as an array of rows, or of bare hashes.
    expect(readAvailability("ad", asked, JSON.stringify({ available: [{ hash: hash(1) }, hash(2).toUpperCase(), { infoHash: hash(3) }] }))).toEqual([hash(1), hash(2), hash(3)]);
    // Entries as a map keyed by hash; false, null and missing write nothing.
    const map = { [hash(1)]: { files: [] }, [hash(2)]: true, [hash(3)]: false, [hash(4)]: null, [hash(9)]: {} };
    expect(readAvailability("ad", asked, JSON.stringify({ available: map }))).toEqual([hash(1), hash(2)]);
    // Files as a map (keyed by file id, as the media-info answer is) are read for the Real-Debrid name rule.
    const files = {
      [hash(1)]: { files: { "0": { path: "/Neutral.Film.1080p.BDRip.mkv", bytes: 1 } } },
      [hash(2)]: { files: { "0": { path: "/Neutral.Film.1080p.mkv", bytes: 1 } } },
      [hash(3)]: [{ path: "/Neutral.Show.S01E01.WEBRip.mkv" }],
      [hash(4)]: { files: ["/Neutral.Show.S01E01.mkv"] },
    };
    expect(readAvailability("rd", asked, JSON.stringify({ available: files }))).toEqual([hash(2), hash(4)]);
    // The name rule applies only where a name is present: no names, no filter.
    expect(readAvailability("rd", asked, JSON.stringify({ available: [{ hash: hash(5) }] }))).toEqual([hash(5)]);
    // Not asked, not JSON, no `available`: nothing.
    expect(readAvailability("rd", [hash(1)], JSON.stringify({ available: [{ hash: hash(2) }] }))).toEqual([]);
    expect(readAvailability("rd", asked, "<html>")).toEqual([]);
    expect(readAvailability("rd", asked, JSON.stringify({ results: [hash(1)] }))).toEqual([]);
  });

  test("rows Real-Debrid would refuse are no rd hint", async () => {
    const r = rig({ settings: { shareHashes: true } });
    r.reply = () =>
      jsonOk({
        available: [
          { hash: hash(1), filename: "Neutral.Film.1080p.WEB-DL.x264" },
          { hash: hash(2), filename: "Neutral.Film.1080p", files: [{ path: "/Neutral.Film.1080p.BDRip.mkv" }, { path: "/info.txt" }] },
          { hash: hash(3), originalFilename: "Neutral.Show.S01.1080p.web-dl", files: [{ path: "/a.mkv" }] },
          { hash: hash(4), filename: "Neutral.Show.S02", files: [{ path: "/Sample/Neutral.WEBRip.sample.mkv" }, { path: "/e01.mkv" }] },
        ],
      });
    const res = await r.hints([1, 2, 3, 4].map((n) => c(n, ["realdebrid"])));
    expect(res.body).toEqual({ cached: { [hash(3)]: ["realdebrid"], [hash(4)]: ["realdebrid"] } });
    expect(realDebridRefuses("x.1080p.BluRay.DTS")).toBe(true);
    expect(realDebridRefuses("x.UHD.BluRay.DTS")).toBe(false);
  });

  test("a timeout, an error or a bad answer gives nothing for that service", async () => {
    const r = rig({ settings: { shareHashes: true } });
    r.reply = (s) => {
      if (JSON.parse(s.body).service === "rd") throw Object.assign(new Error("late"), { code: "timeout" });
      return { status: 200, headers: {}, body: "not json" };
    };
    const res = await r.hints([c(1, ["realdebrid", "alldebrid"])]);
    expect(res.body).toEqual({ cached: {} });
  });

  test("the availability window is shared: 25 calls a minute, whatever the key", async () => {
    const r = rig({ settings: { shareHashes: true } });
    r.reply = () => jsonOk({ available: [] });
    for (let i = 0; i < 12; i++) await r.hints([c(i, ["realdebrid", "alldebrid"])]);
    expect(r.sent).toHaveLength(24);
    await r.hints([c(50, ["realdebrid", "alldebrid"])]);
    expect(r.sent).toHaveLength(25);
    const res = await r.hints([c(51, ["realdebrid"])]);
    expect(res.body).toEqual({ cached: {} });
    expect(r.sent).toHaveLength(25);
    r.host.state.secrets.set("sponsorKey", "another-key");
    await r.hints([c(51, ["realdebrid"])]);
    expect(r.sent).toHaveLength(25);
    r.clock.t += 60_001;
    await r.hints([c(52, ["realdebrid"])]);
    expect(r.sent).toHaveLength(26);
  });

  test("the owner can keep part of the availability budget for other tools", async () => {
    const r = rig({ settings: { shareHashes: true, availabilityPerMinute: 3 } });
    r.reply = () => jsonOk({ available: [] });
    for (let i = 0; i < 3; i++) await r.hints([c(i, ["realdebrid", "alldebrid"])]);
    expect(r.sent).toHaveLength(3);
  });

  test("budget from entry: 350 ms per fetch, and nothing sent when less than that is left", async () => {
    const r = rig({ settings: { shareHashes: true } });
    r.reply = () => jsonOk({ available: [] });
    await r.hints([c(1, ["realdebrid"])]);
    expect(r.sent.map((s) => s.timeoutMs)).toEqual([350]);
    const get = r.host.secret.get;
    r.host.secret.get = (n: string) => {
      r.clock.t += 150; // a slow secret read
      return get(n);
    };
    expect((await r.hints([c(2, ["realdebrid"])])).body).toEqual({ cached: {} });
    expect(r.sent).toHaveLength(1);
    r.host.secret.get = get;
    const kvGet = r.host.kv.get;
    r.host.kv.get = (k: string) => {
      r.clock.t += 60; // slow storage, read twice by the reservation
      return kvGet(k);
    };
    expect((await r.hints([c(3, ["realdebrid"])])).body).toEqual({ cached: {} });
    expect(r.sent).toHaveLength(1);
  });

  test("429 closes only the availability window; 401 is a key refusal", async () => {
    const r = rig({ settings: { shareHashes: true } });
    r.reply = () => ({ status: 429, headers: { "Retry-After": "30" }, body: "" });
    await r.hints([c(1, ["realdebrid"])]);
    await r.hints([c(1, ["realdebrid"])]);
    expect(r.sent).toHaveLength(1);
    r.reply = () => ({ status: 200, headers: {}, body: "<rss><channel></channel></rss>" });
    expect((await r.stream("movie", "tt0000001")).status).toBe(200);
    expect(r.sent).toHaveLength(2);

    const k = rig({ settings: { shareHashes: true } });
    k.reply = () => ({ status: 401, headers: {}, body: "" });
    await k.hints([c(1, ["realdebrid"])]);
    const res = await k.stream("movie", "tt0000001");
    expect([res.status, (res.body as any).streams]).toEqual([200, []]);
    expect(k.sent).toHaveLength(1);
  });

  test("no key, bad hashes or no rd/ad kinds: nothing sent", async () => {
    const nokey = rig({ key: null, settings: { shareHashes: true } });
    expect((await nokey.hints([c(1, ["realdebrid"])])).body).toEqual({ cached: {} });
    const r = rig({ settings: { shareHashes: true } });
    await r.hints([{ infoHash: "xyz", private: false, providerKinds: ["realdebrid"] }, c(2, ["torbox", "premiumize"]), null]);
    expect(r.sent).toHaveLength(0);
    expect(nokey.sent).toHaveLength(0);
  });
});
