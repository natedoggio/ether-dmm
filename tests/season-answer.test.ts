// 1.3.0 declares ether.contributes.source.season: Ether's episode pin drawer
// asks it the season lookup (the season's first episode, the season hint and
// no episode hint) once, and fills every episode row from that one answer.
// The answer is the whole season, read page by page; a season that cannot be
// read whole is one 503 (or 502 auth/invalid_settings) with no Retry-After (a
// 429 or Retry-After would pause all of the plugin's lookups at Ether).
// Per-episode lookups, and every earlier version, are unchanged.

import { describe, expect, test } from "bun:test";
import { KEY, hash, rig, storedText, streamsOf, xmlError, xmlFeed, xmlItem, xmlOk, type Rig, type Sent } from "./helpers.ts";

const SHOW = "tt0000002";
const isEp = (s: Sent) => s.url.searchParams.has("ep");
const deadline = (r: Rig, ms = 20_000) => ({ "X-Ether-Deadline": new Date(r.clock.t + ms).toISOString() });
const seasonLookup = (r: Rig, season = 1) =>
  r.call("GET", `/stream/series/${encodeURIComponent(`${SHOW}:${season}:1`)}.json?season=${season}&imdbId=${SHOW}`, undefined, deadline(r));
const episodeLookup = (r: Rig, season: number, episode: number) =>
  r.call("GET", `/stream/series/${encodeURIComponent(`${SHOW}:${season}:${episode}`)}.json?season=${season}&episode=${episode}`, undefined, deadline(r));
const noRetry = (res: { body?: unknown; headers?: Record<string, string> }) => {
  expect(headerOf(res, "Retry-After")).toBeUndefined();
  expect(JSON.stringify(res.body)).not.toMatch(/retry/i);
};
const headerOf = (res: { headers?: Record<string, string> }, name: string) =>
  Object.entries(res.headers ?? {}).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];

/** A season page as DMM's season search answers it: single episodes, packs and ranges mixed. */
const SEASON_ROWS = [
  { title: "Neutral.Show.S01E01.1080p.WEB-GRP", hash: hash(101), cachedOn: "rd", size: 1_000 }, // single episode
  { title: "Neutral.Show.S01E02.1080p.WEB-GRP", hash: hash(102), cachedOn: "rd,ad", size: 1_000 }, // single episode
  { title: "Neutral.Show.S01.1080p.BluRay.x264-GRP", hash: hash(103), cachedOn: "ad", size: 20_000 }, // season pack
  { title: "Neutral.Show.S01E03-E04.1080p.WEB-GRP", hash: hash(104), cachedOn: "rd", size: 2_000 }, // multi-episode file
  // A single-file torrent: its name is the file's, and the only name DMM gives.
  { title: "Neutral.Show.S01E05.720p.HDTV.x264-OTHER.mkv", hash: hash(105), cachedOn: "rd", size: 900 },
  { title: "Neutral.Show.S01E06.2160p.WEB-GRP {imdb-tt0000002}", hash: hash(106), cachedOn: "ad", size: 4_000 },
];

function seasonRig(rows = SEASON_ROWS, settings: Record<string, unknown> = {}): Rig {
  const r = rig({ version: "1.3.0", settings });
  r.reply = (s) => (isEp(s) ? xmlOk(xmlFeed([])) : xmlOk(xmlFeed(rows.map(xmlItem))));
  return r;
}

describe("1.3.0 season answer", () => {
  test("one request answers the whole season: single episodes, the pack, the multi-episode file, each as DMM names it", async () => {
    const r = seasonRig();
    const res = await seasonLookup(r);
    expect(res.status).toBe(200);
    expect(r.sent).toHaveLength(1);
    expect(Object.fromEntries(r.sent[0].url.searchParams)).toEqual({ t: "tvsearch", imdbid: SHOW, season: "1", limit: "100" });
    expect(r.sent[0].headers["x-api-key"]).toBe(KEY);
    const streams = streamsOf(res);
    expect(streams.map((s) => [s.infoHash, s.title, s.name])).toEqual([
      [hash(101), "Neutral.Show.S01E01.1080p.WEB-GRP", "DMM [RD+]"],
      [hash(102), "Neutral.Show.S01E02.1080p.WEB-GRP", "DMM [RD+] [AD+]"],
      [hash(103), "Neutral.Show.S01.1080p.BluRay.x264-GRP", "DMM [AD+]"],
      [hash(104), "Neutral.Show.S01E03-E04.1080p.WEB-GRP", "DMM [RD+]"],
      [hash(105), "Neutral.Show.S01E05.720p.HDTV.x264-OTHER.mkv", "DMM [RD+]"],
      [hash(106), "Neutral.Show.S01E06.2160p.WEB-GRP", "DMM [AD+]"],
    ]);
    // DMM lists torrents, not their files: the plugin claims no file. Ether's
    // ether.file is a path in an owner-granted folder, and a filename hint
    // would relabel the release, so neither is sent; Ether reads the season
    // and episode numbers (and a pack) from the release name itself.
    for (const s of streams) {
      expect(s.ether).toBeUndefined();
      expect(s.behaviorHints?.filename).toBeUndefined();
      expect(Object.keys(s.behaviorHints ?? {})).toEqual(["videoSize"]);
    }
  });

  test("upstream calls do not grow with episodes: one for the season, none for the drawer's 20 episodes after it", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      title: `Neutral.Show.S01E${String(i + 1).padStart(2, "0")}.1080p.WEB-GRP`,
      hash: hash(200 + i),
      cachedOn: "rd",
    }));
    rows.push({ title: "Neutral.Show.S01.1080p.WEB-GRP", hash: hash(300), cachedOn: "rd" });
    const r = seasonRig(rows);
    const res = await seasonLookup(r);
    expect(streamsOf(res)).toHaveLength(21);
    expect(r.sent).toHaveLength(1);
    // Episode lookups (Play, an old server's drawer) read the kept, whole season page.
    for (let e = 1; e <= 20; e++) {
      const ep = await episodeLookup(r, 1, e);
      expect(streamsOf(ep).map((s) => s.infoHash)).toEqual([hash(200 + e - 1), hash(300)]);
    }
    expect(r.sent).toHaveLength(1);
    // A second drawer open within five minutes: no request at all.
    await seasonLookup(r);
    expect(r.sent).toHaveLength(1);
  });

  test("with a cap above 100 a full first page may cost one second page, still per season", async () => {
    const rows = (n: number, from: number) =>
      Array.from({ length: n }, (_, i) => ({ title: `Neutral.Show.S01E${String((i % 20) + 1).padStart(2, "0")}.REL${from + i}-GRP`, hash: hash(1000 + from + i) }));
    const r = rig({ version: "1.3.0", settings: { resultCap: 200 } });
    r.reply = (s) => (s.url.searchParams.get("offset") ? xmlOk(xmlFeed(rows(40, 100).map(xmlItem), 140, 100)) : xmlOk(xmlFeed(rows(100, 0).map(xmlItem), 140)));
    const res = await seasonLookup(r);
    expect(streamsOf(res)).toHaveLength(140);
    expect(r.sent.map((s) => s.url.searchParams.get("offset"))).toEqual([null, "100"]);
  });

  test("a rate limit from DMM is 503 rate_limited with no Retry-After; the plugin's pause keeps the next season lookup from sending", async () => {
    const r = seasonRig();
    r.reply = () => ({ status: 429, headers: { "Retry-After": "30" }, body: xmlError("500", "Too many requests") });
    const res = await seasonLookup(r);
    expect([res.status, (res.body as any).error.code]).toEqual([503, "rate_limited"]);
    noRetry(res);
    expect(r.sent).toHaveLength(1);
    r.clock.t += 10_000;
    const again = await seasonLookup(r);
    expect([again.status, (again.body as any).error.code]).toEqual([503, "rate_limited"]);
    noRetry(again);
    expect(r.sent).toHaveLength(1);
    // Health says why, as for any search.
    const h = await r.call("GET", "/ether/health");
    expect((h.body as any).reason).toMatch(/slow down/);
  });

  test("a 429 with DMM's counters is 503 rate_limited too", async () => {
    const r = seasonRig();
    const reset = r.clock.t + 60_000;
    r.reply = () => ({
      status: 429,
      headers: { "x-ratelimit-limit": "20", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) },
      body: xmlError("500", "Too many requests"),
    });
    const res = await seasonLookup(r);
    expect([res.status, (res.body as any).error.code]).toEqual([503, "rate_limited"]);
    noRetry(res);
  });

  test("the plugin's own minute budget used up is 503 rate_limited, sends nothing and sets no Retry-After", async () => {
    const r = seasonRig(SEASON_ROWS, { feedPerMinute: 1 });
    await episodeLookup(r, 2, 1); // spends the minute's one request (season 2 is not the drawer's)
    const before = r.sent.length;
    const res = await seasonLookup(r);
    expect([res.status, (res.body as any).error.code]).toEqual([503, "rate_limited"]);
    noRetry(res);
    expect(r.sent).toHaveLength(before);
  });

  test("a title DMM does not know (HTTP 404, Torznab error 300) is a miss: an empty 200, and health stays clear", async () => {
    for (const reply of [
      () => ({ status: 404, headers: {}, body: "Not Found" }),
      () => xmlOk(xmlError("300", "No such item.")),
    ]) {
      const r = seasonRig();
      r.reply = reply;
      const res = await seasonLookup(r);
      expect([res.status, res.body, headerOf(res, "Retry-After")]).toEqual([200, { streams: [] }, undefined]);
      expect(r.sent).toHaveLength(1);
      expect((await r.call("GET", "/ether/health")).body).toEqual({ status: "ok" });
    }
  });

  test("errors carry the codes Ether reads: 503 upstream_unavailable for failures and timeouts, 502 auth and invalid_settings", async () => {
    const one = async (reply: (r: Rig) => void) => {
      const r = seasonRig();
      reply(r);
      const res = await seasonLookup(r);
      return { r, res, got: [res.status, (res.body as any).error?.code, headerOf(res, "Retry-After")] };
    };
    const thrown = (e: Error) => (r: Rig) => {
      r.host.state.httpHandler = () => {
        throw e;
      };
    };
    // A failure that may pass: DMM's 5xx, a page that is no feed, Torznab 900, DMM unreachable.
    expect((await one((r) => (r.reply = () => ({ status: 500, headers: {}, body: "" })))).got).toEqual([503, "upstream_unavailable", undefined]);
    expect((await one((r) => (r.reply = () => ({ status: 503, headers: {}, body: "" })))).got).toEqual([503, "upstream_unavailable", undefined]);
    expect((await one((r) => (r.reply = () => xmlOk("<html>challenge</html>")))).got).toEqual([503, "upstream_unavailable", undefined]);
    expect((await one((r) => (r.reply = () => xmlOk(xmlError("900", "Unknown error"))))).got).toEqual([503, "upstream_unavailable", undefined]);
    expect((await one(thrown(new Error("connection reset")))).got).toEqual([503, "upstream_unavailable", undefined]);
    // A timeout.
    expect((await one(thrown(Object.assign(new Error("slow"), { code: "timeout" })))).got).toEqual([503, "upstream_unavailable", undefined]);
    // Ether blocking DMM's host because it is also an indexer.
    expect((await one(thrown(new Error("plugins: permission denied: configured indexers must use the indexer host API (sources.resolve with kind nzb_request)")))).got).toEqual([502, "invalid_settings", undefined]);
    // DMM rejecting the request otherwise: the season could not be read either.
    expect((await one((r) => (r.reply = () => ({ status: 400, headers: {}, body: "" })))).got).toEqual([503, "upstream_unavailable", undefined]);
    expect((await one((r) => (r.reply = () => xmlOk(xmlError("201", "Incorrect parameter"))))).got).toEqual([503, "upstream_unavailable", undefined]);

    // A refused key: auth, then the key's pause answers auth with no request.
    const { r: key, res: c, got } = await one((r) => (r.reply = () => xmlOk(xmlError("100", "Incorrect user credentials."))));
    expect(got).toEqual([502, "auth", undefined]);
    expect(JSON.stringify(c)).not.toContain(KEY);
    const d = await seasonLookup(key);
    expect([d.status, (d.body as any).error.code]).toEqual([502, "auth"]);
    expect(key.sent).toHaveLength(1);
  });

  test("DMM's error code and text are never passed on: an unknown code equal to the key shows nowhere", async () => {
    const r = seasonRig();
    r.reply = () => xmlOk(xmlError(KEY, `bad ${KEY}`));
    const res = await seasonLookup(r);
    expect([res.status, (res.body as any).error.code, (res.body as any).error.message]).toEqual([503, "upstream_unavailable", "DMM returned an error this plugin does not know."]);
    const ep = await episodeLookup(r, 1, 3);
    const health = await r.call("GET", "/ether/health");
    expect((health.body as any).reason).toContain("DMM returned an error this plugin does not know.");
    const check = await r.call("POST", "/ether/test", {});
    for (const out of [res, ep, health, check]) expect(JSON.stringify(out)).not.toContain(KEY);
    expect(storedText(r.host)).not.toContain(KEY);
    // A refused key's own words (they may quote anything) stay out of the settings test too.
    const k = seasonRig();
    k.reply = () => xmlOk(xmlError("100", `wrong key ${KEY.slice(0, 8)}`));
    const t = await k.call("POST", "/ether/test", {});
    expect(JSON.stringify(t)).not.toContain(KEY.slice(0, 8));
  });

  test("a row carrying the sponsor key is dropped before it is kept or answered", async () => {
    const rows = [
      { title: `Neutral.Show.S01E01.${KEY}.1080p-GRP`, hash: hash(9001), cachedOn: "rd" },
      { title: "Neutral.Show.S01E01.720p-GRP", hash: hash(9002), cachedOn: `rd,${KEY}` },
      { title: "Neutral.Show.S01E01.2160p-GRP", hash: hash(9003), cachedOn: "rd" },
    ];
    const r = seasonRig(rows);
    const res = await seasonLookup(r);
    expect(streamsOf(res).map((s) => s.infoHash)).toEqual([hash(9003)]);
    // Episode lookups read the kept season page: the row is not there either.
    const ep = await episodeLookup(r, 1, 1);
    const film = await r.call("GET", "/stream/movie/tt0000001.json", undefined, deadline(r));
    for (const out of [res, ep, film]) expect(JSON.stringify(out)).not.toContain(KEY);
    expect(storedText(r.host)).not.toContain(KEY);
  });

  test("all or nothing: a failure, a rate limit or a timeout on a later page is one 503, never the first page alone", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ title: `Neutral.Show.S01E${String((i % 20) + 1).padStart(2, "0")}.R${i}-GRP`, hash: hash(5000 + i) }));
    const cases: Array<[() => any, string]> = [
      [() => ({ status: 429, headers: { "Retry-After": "30" }, body: xmlError("500", "Too many requests") }), "rate_limited"],
      [() => ({ status: 502, headers: {}, body: "" }), "upstream_unavailable"],
      [() => xmlOk(xmlError("300", "No such item.")), "upstream_unavailable"],
      [
        () => {
          throw Object.assign(new Error("slow"), { code: "timeout" });
        },
        "upstream_unavailable",
      ],
    ];
    for (const [later, code] of cases) {
      const r = rig({ version: "1.3.0" });
      r.reply = (s) => (s.url.searchParams.get("offset") ? later() : xmlOk(xmlFeed(rows.map(xmlItem), 150)));
      const res = await seasonLookup(r);
      expect([res.status, (res.body as any).error?.code]).toEqual([503, code]);
      noRetry(res);
      expect(r.sent).toHaveLength(2);
    }
    // The deadline cutting the lookup short before the last page: 503 too.
    const t = rig({ version: "1.3.0" });
    t.reply = (s) => {
      t.clock.t += 18_000; // the first page takes most of the time
      return xmlOk(xmlFeed(rows.map(xmlItem), 150));
    };
    const res = await seasonLookup(t);
    expect([res.status, (res.body as any).error?.code, t.sent.length]).toEqual([503, "upstream_unavailable", 1]);
  });

  test("a complete feed with no rows is a miss: an empty 200", async () => {
    const r = seasonRig([]);
    const res = await seasonLookup(r);
    expect([res.status, res.body]).toEqual([200, { streams: [] }]);
  });

  test("no key or a pool other than 1 stay an empty answer; too little time is 503", async () => {
    const nokey = rig({ version: "1.3.0", key: null });
    expect([(await seasonLookup(nokey)).status, nokey.sent.length]).toEqual([200, 0]);
    const pool = rig({ version: "1.3.0", poolSize: 2 });
    const p = await seasonLookup(pool);
    expect([p.status, p.body, pool.sent.length]).toEqual([200, { streams: [] }, 0]);
    const late = seasonRig();
    const res = await late.call("GET", `/stream/series/${encodeURIComponent(`${SHOW}:1:1`)}.json?season=1`, undefined, deadline(late, 400));
    expect([res.status, (res.body as any).error?.code, late.sent.length]).toEqual([503, "upstream_unavailable", 0]);
    noRetry(res);
  });
});

describe("1.3.0 season answer: the result cap is per episode", () => {
  const row = (title: string, n: number) => ({ title, hash: hash(n), cachedOn: "rd" });
  /** DMM paging `all` at the limit asked, with its total. */
  const paged = (r: Rig, all: Array<{ title: string; hash: string; cachedOn?: string }>) => {
    r.reply = (s) => {
      const limit = Number(s.url.searchParams.get("limit"));
      const offset = Number(s.url.searchParams.get("offset") ?? 0);
      return xmlOk(xmlFeed(all.slice(offset, offset + limit).map(xmlItem), all.length, offset));
    };
  };

  test("100 releases of E01 then one of E02: E02 keeps its release (the second page is read)", async () => {
    const all = Array.from({ length: 100 }, (_, i) => row(`Neutral.Show.S01E01.R${i}-GRP`, 7000 + i));
    all.push(row("Neutral.Show.S01E02.1080p.WEB-GRP", 7999));
    const r = rig({ version: "1.3.0" });
    paged(r, all);
    const res = await seasonLookup(r);
    expect(res.status).toBe(200);
    const got = streamsOf(res).map((s) => s.infoHash);
    expect(got).toHaveLength(101);
    expect(got).toContain(hash(7999));
    expect(r.sent.map((s) => s.url.searchParams.get("offset"))).toEqual([null, "100"]);
  });

  test("each episode keeps up to the cap, packs up to the cap of their own", async () => {
    const all = [
      ...Array.from({ length: 15 }, (_, i) => row(`Neutral.Show.S01E01.R${i}-GRP`, 8000 + i)),
      ...Array.from({ length: 12 }, (_, i) => row(`Neutral.Show.S01.P${i}.1080p-GRP`, 8100 + i)),
      ...Array.from({ length: 3 }, (_, i) => row(`Neutral.Show.S01E02.R${i}-GRP`, 8200 + i)),
      row("Neutral.Show.S01E01-E02.1080p-GRP", 8300),
    ];
    const r = rig({ version: "1.3.0", settings: { resultCap: 10 } });
    paged(r, all);
    const got = streamsOf(await seasonLookup(r)).map((s) => s.infoHash);
    const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => hash(from + i));
    // E01 is full, so the E01-E02 file is left out (see the next test).
    expect(got).toEqual([...range(8000, 10), ...range(8100, 10), ...range(8200, 3)]);
  });

  test("a multi-episode release is kept only while every episode it covers has room", async () => {
    const all = [
      ...Array.from({ length: 10 }, (_, i) => row(`Neutral.Show.S01E01.R${i}-GRP`, 8400 + i)),
      row("Neutral.Show.S01E01-E02.1080p-GRP", 8410),
      row("Neutral.Show.S01E02.1080p-GRP", 8411),
      row("Neutral.Show.S01E02-E03.1080p-GRP", 8412),
    ];
    const r = rig({ version: "1.3.0", settings: { resultCap: 10 } }); // the smallest cap
    paged(r, all);
    const got = streamsOf(await seasonLookup(r)).map((s) => s.infoHash);
    // E01 is full, so E01-E02 is left out; E02-E03 fits both.
    expect(got).toEqual([...Array.from({ length: 10 }, (_, i) => hash(8400 + i)), hash(8411), hash(8412)]);
  });

  test("paging counts DMM's raw items: an untitled item does not make a full page look short", async () => {
    const page1 = Array.from({ length: 99 }, (_, i) => xmlItem(row(`Neutral.Show.S01E01.R${i}-GRP`, 9100 + i)));
    page1.push(xmlItem({ title: "", hash: hash(9199) })); // untitled: no row, still an item
    const page2 = [xmlItem(row("Neutral.Show.S01E02.1080p-GRP", 9200))];
    const r = rig({ version: "1.3.0" });
    r.reply = (s) => (s.url.searchParams.get("offset") ? xmlOk(xmlFeed(page2, 101, 100)) : xmlOk(xmlFeed(page1, 101)));
    const got = streamsOf(await seasonLookup(r)).map((s) => s.infoHash);
    expect(got).toContain(hash(9200));
    expect(r.sent.map((s) => s.url.searchParams.get("offset"))).toEqual([null, "100"]);
  });

  test("a whole season is kept for five minutes: a reopened drawer or another profile costs no request", async () => {
    const all = Array.from({ length: 349 }, (_, i) => row(`Neutral.Show.S01E${String((i % 10) + 1).padStart(2, "0")}.R${i}-GRP`, 20_000 + i));
    const r = rig({ version: "1.3.0" });
    paged(r, all);
    const first = streamsOf(await seasonLookup(r));
    expect(first).toHaveLength(349);
    expect(r.sent).toHaveLength(4);
    r.clock.t += 60_000;
    expect(streamsOf(await seasonLookup(r))).toEqual(first);
    r.settings.resultCap = 10; // the cap still applies to the kept season
    expect(streamsOf(await seasonLookup(r))).toHaveLength(100);
    expect(r.sent).toHaveLength(4);
    r.clock.t += 5 * 60_000;
    await seasonLookup(r);
    expect(r.sent).toHaveLength(8);
  });

  test("the rest of a season starts only if it leaves max(4, ceil(feed limit/4)) requests in the minute; else 503 rate_limited", async () => {
    const all = Array.from({ length: 349 }, (_, i) => row(`Neutral.Show.S01E${String((i % 10) + 1).padStart(2, "0")}.R${i}-GRP`, 30_000 + i));
    // 20 a minute keeps 5: after page one 19 are left, three more pages leave 16.
    const ok = rig({ version: "1.3.0" });
    paged(ok, all);
    expect((await seasonLookup(ok)).status).toBe(200);
    expect(ok.sent).toHaveLength(4);
    // 8 a minute keeps 4: after page one 7 are left, three more would leave 4: allowed.
    const edge = rig({ version: "1.3.0", settings: { feedPerMinute: 8 } });
    paged(edge, all);
    expect((await seasonLookup(edge)).status).toBe(200);
    // 7 a minute keeps 4: three more would leave 3: refused after page one, nothing more sent.
    const tight = rig({ version: "1.3.0", settings: { feedPerMinute: 7 } });
    paged(tight, all);
    const res = await seasonLookup(tight);
    expect([res.status, (res.body as any).error?.code, tight.sent.length]).toEqual([503, "rate_limited", 1]);
    noRetry(res);
    // An episode lookup still has its requests.
    const ep = await episodeLookup(tight, 1, 2);
    expect(ep.status).toBe(200);
    expect(tight.sent.length).toBeGreaterThan(1);
  });

  test("cost: a cold 10-episode season of 349 rows 4 requests, reopened 0, a Play episode lookup after it 1", async () => {
    const all = Array.from({ length: 349 }, (_, i) => row(`Neutral.Show.S01E${String((i % 10) + 1).padStart(2, "0")}.R${i}-GRP`, 40_000 + i));
    const r = rig({ version: "1.3.0" });
    paged(r, all);
    await seasonLookup(r);
    expect(r.sent).toHaveLength(4);
    await seasonLookup(r);
    expect(r.sent).toHaveLength(4);
    await episodeLookup(r, 1, 3);
    expect(r.sent.map((s) => s.url.searchParams.get("ep"))).toEqual([null, null, null, null, "3"]);
  });

  test("a first page kept by an episode lookup keeps its raw count: an untitled item still makes it full", async () => {
    const page1 = Array.from({ length: 99 }, (_, i) => xmlItem(row(`Neutral.Show.S01E01.R${i}-GRP`, 9300 + i)));
    page1.push(xmlItem({ title: "", hash: hash(9399) }));
    const page2 = [xmlItem(row("Neutral.Show.S01E02.1080p-GRP", 9400))];
    const r = rig({ version: "1.3.0" });
    r.reply = (s) =>
      s.url.searchParams.has("ep")
        ? xmlOk(xmlFeed([]))
        : s.url.searchParams.get("offset")
          ? xmlOk(xmlFeed(page2, 101, 100))
          : xmlOk(xmlFeed(page1, 101));
    await episodeLookup(r, 1, 5); // keeps the season's first page
    const got = streamsOf(await seasonLookup(r)).map((s) => s.infoHash);
    expect(got).toContain(hash(9400));
  });

  /**
   * Each request takes `ms` of fake time; requests sent together (one
   * fetchMany, concurrency covering them all) take it once. A request whose
   * timeout is shorter times out.
   */
  const slow = (r: Rig, ms: number) => {
    const http = r.host.http as any;
    const one = http.fetch;
    const many = http.fetchMany;
    const timeout = () => Object.assign(new Error("slow"), { code: "timeout" });
    http.fetch = (req: any) => {
      r.clock.t += ms;
      if (req.timeoutMs !== undefined && req.timeoutMs < ms) throw timeout();
      return one(req);
    };
    http.fetchMany = (reqs: any[], o?: { concurrency?: number }) => {
      r.clock.t += ms * Math.ceil(reqs.length / Math.max(1, Math.min(o?.concurrency ?? 8, reqs.length)));
      if (reqs.some((q) => q.timeoutMs !== undefined && q.timeoutMs < ms)) return reqs.map(() => ({ error: { code: "timeout", message: "slow" } }));
      return many(reqs, o);
    };
  };
  const offsetsOf = (r: Rig) => r.sent.map((s) => s.url.searchParams.get("offset"));
  const many = (n: number, from: number, eps = 24) =>
    Array.from({ length: n }, (_, i) => row(`Neutral.Show.S01E${String((i % eps) + 1).padStart(2, "0")}.R${i}-GRP`, from + i));

  test("five full pages at 3 s each with a growing total (rd/ad/tb live): page one, then four at once, in two page times", async () => {
    const all = many(700, 60_000);
    const totals: Record<number, number> = { 0: 508, 100: 529, 200: 554, 300: 582, 400: 607 };
    const r = rig({ version: "1.3.0", settings: { resultCap: 200 } });
    r.reply = (s) => {
      const offset = Number(s.url.searchParams.get("offset") ?? 0);
      return xmlOk(xmlFeed(all.slice(offset, offset + 100).map(xmlItem), totals[offset], offset));
    };
    slow(r, 3_000);
    const start = r.clock.t;
    const res = await seasonLookup(r);
    expect(res.status).toBe(200);
    expect(r.clock.t - start).toBe(6_000);
    expect(streamsOf(res).map((x) => x.infoHash)).toEqual(all.slice(0, 500).map((x) => x.hash)); // in offset order
    expect(offsetsOf(r)).toEqual([null, "100", "200", "300", "400"]);
    // A wave that would start with too little time left is not started: 503 upstream_unavailable.
    const late = rig({ version: "1.3.0" });
    late.reply = r.reply;
    slow(late, 3_000);
    // Ether's deadline 6 s out: 2.7 s left after page one, under the 3 s a wave needs.
    const cut = await late.call("GET", `/stream/series/${encodeURIComponent(`${SHOW}:1:1`)}.json?season=1&imdbId=${SHOW}`, undefined, deadline(late, 6_000));
    expect([cut.status, (cut.body as any).error?.code, late.sent.length]).toEqual([503, "upstream_unavailable", 1]);
    noRetry(cut);
  });

  test("DMM's total is advisory: a page short of it (a total that grew past the season) ends the season, no 503", async () => {
    const all = many(460, 61_000);
    const totals: Record<number, number> = { 0: 508, 100: 529, 200: 554, 300: 582, 400: 607 };
    const r = rig({ version: "1.3.0", settings: { resultCap: 200 } });
    r.reply = (s) => {
      const offset = Number(s.url.searchParams.get("offset") ?? 0);
      return xmlOk(xmlFeed(all.slice(offset, offset + 100).map(xmlItem), totals[offset], offset));
    };
    const res = await seasonLookup(r);
    expect(res.status).toBe(200);
    expect(streamsOf(res)).toHaveLength(460);
    expect(offsetsOf(r)).toEqual([null, "100", "200", "300", "400"]);
    // Kept whole: reopening costs nothing.
    await seasonLookup(r);
    expect(r.sent).toHaveLength(5);
  });

  test("a total lower than the season still reads the page after a full one, wave by wave", async () => {
    const all = many(349, 62_000, 10);
    const r = rig({ version: "1.3.0" });
    r.reply = (s) => {
      const offset = Number(s.url.searchParams.get("offset") ?? 0);
      return xmlOk(xmlFeed(all.slice(offset, offset + 100).map(xmlItem), 120, offset));
    };
    const res = await seasonLookup(r);
    expect(res.status).toBe(200);
    expect(streamsOf(res)).toHaveLength(349);
    expect(offsetsOf(r)).toEqual([null, "100", "200", "300"]);
  });

  test("one failing page in the wave is 503 for the season and keeps no whole season", async () => {
    const all = many(349, 63_000, 10);
    const r = rig({ version: "1.3.0" });
    paged(r, all);
    const good = r.reply;
    r.reply = (s) => (s.url.searchParams.get("offset") === "200" ? { status: 502, headers: {}, body: "" } : good(s));
    const res = await seasonLookup(r);
    expect([res.status, (res.body as any).error?.code]).toEqual([503, "upstream_unavailable"]);
    noRetry(res);
    expect(offsetsOf(r)).toEqual([null, "100", "200", "300"]); // sent together
    r.reply = good;
    const again = await seasonLookup(r);
    expect(streamsOf(again)).toHaveLength(349);
    // The first page was kept (an episode lookup's page); the rest is read again.
    expect(offsetsOf(r).slice(4)).toEqual(["100", "200", "300"]);
  });

  test("each wave is checked against the minute's budget less the reserve before it starts, the follow-up wave too", async () => {
    // Four pages after the first with 8 a minute (reserve 4): 7 left - 4 = 3: refused up front, nothing more sent.
    const big = many(500, 64_000);
    const up = rig({ version: "1.3.0", settings: { feedPerMinute: 8 } });
    paged(up, big);
    const res = await seasonLookup(up);
    expect([res.status, (res.body as any).error?.code, up.sent.length]).toEqual([503, "rate_limited", 1]);
    noRetry(res);
    // A total too low (120) for a 349-row season with 7 a minute (reserve 4):
    // waves of one at offsets 100 and 200 fit (6-1, 5-1), the one at 300 would leave 3.
    const low = many(349, 65_000, 10);
    const r = rig({ version: "1.3.0", settings: { feedPerMinute: 7 } });
    r.reply = (s) => {
      const offset = Number(s.url.searchParams.get("offset") ?? 0);
      return xmlOk(xmlFeed(low.slice(offset, offset + 100).map(xmlItem), 120, offset));
    };
    const res2 = await seasonLookup(r);
    expect([res2.status, (res2.body as any).error?.code]).toEqual([503, "rate_limited"]);
    expect(offsetsOf(r)).toEqual([null, "100", "200"]);
  });

  test("a page cut off mid-feed (HTTP 200, not a whole document) is 503 upstream_unavailable and keeps nothing", async () => {
    const all = many(250, 66_000, 10);
    for (const cutAt of [null, "100"]) {
      const r = rig({ version: "1.3.0" });
      paged(r, all);
      const good = r.reply;
      r.reply = (s) => {
        const res = good(s);
        if (s.url.searchParams.get("offset") !== cutAt) return res;
        const body = String(res.body);
        const items = body.split("</item>");
        return { ...res, body: items.slice(0, 13).join("</item>") + "</item><item><title>Neutral.Sh" }; // 12 whole items, then cut
      };
      const res = await seasonLookup(r);
      expect([res.status, (res.body as any).error?.code]).toEqual([503, "upstream_unavailable"]);
      noRetry(res);
      const sent = r.sent.length;
      r.reply = good;
      expect(streamsOf(await seasonLookup(r))).toHaveLength(250);
      // No whole season was kept; only a whole first page is (the episode lookups' page), so page two on is read again.
      expect(r.sent.length).toBe(sent + (cutAt === null ? 3 : 2));
    }
  });

  test("a huge season stops at 500 rows: five pages, never more", async () => {
    const all = Array.from({ length: 3000 }, (_, i) => row(`Neutral.Show.S01E${String((i % 24) + 1).padStart(2, "0")}.R${i}-GRP`, 10_000 + i));
    const r = rig({ version: "1.3.0", settings: { resultCap: 200 } });
    paged(r, all);
    const res = await seasonLookup(r);
    expect(streamsOf(res)).toHaveLength(500);
    expect(r.sent.map((s) => [s.url.searchParams.get("limit"), s.url.searchParams.get("offset")])).toEqual([
      ["100", null],
      ["100", "100"],
      ["100", "200"],
      ["100", "300"],
      ["100", "400"],
    ]);
  });
});

describe("unchanged without a season request", () => {
  /** What each version sends and answers for the same calls. */
  async function trace(version: "1.2.0" | "1.3.0", fail: boolean) {
    const r = rig({ version });
    r.reply = (s) =>
      fail
        ? { status: 429, headers: { "Retry-After": "30" }, body: xmlError("500", "Too many requests") }
        : isEp(s)
          ? xmlOk(xmlFeed([xmlItem({ title: "Neutral.Show.S01E07.1080p.WEB-GRP", hash: hash(7), cachedOn: "rd" })]))
          : xmlOk(xmlFeed(SEASON_ROWS.map(xmlItem)));
    const out: unknown[] = [];
    for (const path of [
      `/stream/series/${encodeURIComponent(`${SHOW}:1:7`)}.json?season=1&episode=7`,
      `/stream/series/${encodeURIComponent(`${SHOW}:1:2`)}.json?season=1&episode=2`,
      `/stream/series/${encodeURIComponent(`${SHOW}:0:3`)}.json?season=0&episode=3`,
      "/stream/movie/tt0000001.json",
    ]) {
      const res = await r.call("GET", path, undefined, deadline(r));
      out.push([res.status, res.body, headerOf(res, "Retry-After")]);
    }
    return { out, sent: r.sent.map((s) => s.url.toString()), health: (await r.call("GET", "/ether/health")).body };
  }

  test("episode, specials and movie lookups answer and send exactly as 1.2.0, also when DMM refuses", async () => {
    for (const fail of [false, true]) {
      const [old, now] = [await trace("1.2.0", fail), await trace("1.3.0", fail)];
      expect(now).toEqual(old);
    }
  });

  test("1.2.0's season lookup still answers a failure empty", async () => {
    const r = rig({ version: "1.2.0" });
    r.reply = () => ({ status: 429, headers: { "Retry-After": "30" }, body: xmlError("500", "Too many requests") });
    const res = await seasonLookup(r);
    expect([res.status, res.body, headerOf(res, "Retry-After")]).toEqual([200, { streams: [] }, undefined]);
  });
});
