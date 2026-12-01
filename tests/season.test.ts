import { describe, expect, test } from "bun:test";
import { hash, rig, streamsOf, xmlError, xmlFeed, xmlItem, xmlOk, type Rig, type Sent } from "./helpers.ts";
import { SEASON_CACHE_MAX, SEASON_CACHE_MS, SeasonCache, seasonRowKind } from "../src/season.ts";

const SHOW = "tt0000002";
const isEp = (s: Sent) => s.url.searchParams.has("ep");
const isSeason = (s: Sent) => s.url.searchParams.has("season") && !s.url.searchParams.has("ep");
const params = (s: Sent) => Object.fromEntries(s.url.searchParams);
const hashes = (res: Awaited<ReturnType<Rig["stream"]>>) => streamsOf(res).map((s) => s.infoHash);
const feedSends = (r: Rig) => JSON.parse(r.host.state.kv.get("dmm:limit") ?? '{"f":[]}').f.length as number;
const seasonLookup = (r: Rig, season: number, imdb = SHOW) =>
  r.call("GET", `/stream/series/${encodeURIComponent(`${imdb}:${season}:1`)}.json?season=${season}&title=Neutral`);

/** Counts fetchMany batches (their sizes) on a rig. */
function countBatches(r: Rig): number[] {
  const batches: number[] = [];
  const many = r.host.http.fetchMany;
  r.host.http.fetchMany = (reqs, o) => {
    batches.push(reqs.length);
    return many(reqs, o);
  };
  return batches;
}

/** The season page used below: 1 for season 1, with its rows' hashes. */
const SEASON_ROWS = [
  { title: "Neutral.Show.S01.1080p.BluRay.x264-GRP", hash: hash(10), cachedOn: "rd,ad" }, // pack
  { title: "Neutral.Show.S01E06.1080p.WEB-GRP", hash: hash(11), cachedOn: "rd" }, // other episode
  { title: "Neutral.Show.S02.1080p.WEB-GRP", hash: hash(12), cachedOn: "rd" }, // wrong-season pack
  { title: "Neutral.Show.S02E07.1080p.WEB-GRP", hash: hash(13), cachedOn: "rd" }, // wrong season
  { title: "Neutral.Show.S01E07.720p.HDTV-OTHER", hash: hash(14), cachedOn: "ad" }, // the episode
  { title: "Neutral.Show.S01E05-E09.1080p.WEB-GRP", hash: hash(15), cachedOn: "rd" }, // a range with it
  { title: "Neutral.Show.S01.1080p.WEB-DL.2xRus.Eng-GRP", hash: hash(16), cachedOn: "ad" }, // pack, not "2x…"
  { title: "Neutral.Show.2008.1080p.BluRay-GRP", hash: hash(17), cachedOn: "rd" }, // ambiguous
  { title: "Neutral.Show.The.Complete.Series.1080p-GRP", hash: hash(18), cachedOn: "rd" }, // series pack
  { title: "Neutral.Show.S01E07.1080p.WEB-GRP {imdb-tt0000002}", hash: hash(1), cachedOn: "ad" }, // also in the episode answer
];
const EP_ROWS = [{ title: "Neutral.Show.S01E07.1080p.WEB-GRP", hash: hash(1), cachedOn: "rd", size: 7 }];

function feedRig(opts: { seasonTotal?: number; settings?: Record<string, unknown> } = {}): Rig {
  const r = rig({ settings: opts.settings });
  r.reply = (s) => {
    if (isEp(s)) {
      const ep = Number(s.url.searchParams.get("ep"));
      return xmlOk(xmlFeed(ep === 7 ? EP_ROWS.map(xmlItem) : []));
    }
    return xmlOk(xmlFeed(SEASON_ROWS.map(xmlItem), opts.seasonTotal ?? SEASON_ROWS.length));
  };
  return r;
}

describe("which season-page rows an episode gets", () => {
  const kind = (t: string, s = 1, e = 7) => seasonRowKind(t, s, e);

  test("the episode alone, in lists and in inclusive ranges", () => {
    for (const t of [
      "Neutral.Show.S01E07.1080p.WEB-GRP",
      "Neutral Show S1E7 720p",
      "Neutral.Show.S01.E07.1080p",
      "Neutral.Show.1x07.720p.HDTV",
      "Neutral.Show.S01E06E07.1080p",
      "Neutral.Show.S01E06-E07-E08.1080p",
      "Neutral.Show.S01E05-E09.1080p",
      "Neutral.Show.S01E05-09.1080p",
      "Neutral.Show.S01E01-S01E10.1080p",
      "Neutral.Show.1x05-1x08.720p",
      "Neutral Show Season 1 Episode 7 1080p",
    ]) {
      expect([t, kind(t)]).toEqual([t, "episode"]);
    }
  });

  test("other episodes and other seasons are left out", () => {
    for (const t of [
      "Neutral.Show.S01E06.1080p",
      "Neutral.Show.S01E08E09.1080p",
      "Neutral.Show.S01E01-E05.1080p",
      "Neutral.Show.S01E01-05.1080p",
      "Neutral.Show.1x08.720p",
      "Neutral.Show.S02E07.1080p",
      "Neutral.Show.2x07.720p",
      "Neutral.Show.S02.1080p",
      "Neutral.Show.S02-S05.1080p",
      "Neutral Show Season 3 1080p",
      "Neutral Show Season 1 Episode 6",
    ]) {
      expect([t, kind(t)]).toEqual([t, null]);
    }
  });

  test("packs that cover the season", () => {
    for (const t of [
      "Neutral.Show.S01.1080p.BluRay.x264-GRP",
      "Neutral.Show.S01.COMPLETE.720p",
      "Neutral.Show.S01-S05.1080p",
      "Neutral.Show.S01-05.1080p",
      "Neutral Show Season 1 1080p",
      "Neutral Show Seasons 1-3 1080p",
      "Neutral Show Seasons 2, 1 & 3",
      "Neutral Show Temporada 1 1080p",
      "Neutral.Show.The.Complete.Series.1080p",
    ]) {
      expect([t, kind(t)]).toEqual([t, "pack"]);
    }
  });

  test("ambiguous titles are skipped", () => {
    for (const t of [
      "Neutral.Show.2008.1080p.BluRay",
      "Neutral.Show.E07.1080p", // an episode with no season
      "Neutral.Show.S01E05-S02E03.1080p", // a range across seasons
      "Neutral.Show.S01E09-E05.1080p", // a backwards range
    ]) {
      expect([t, kind(t)]).toEqual([t, null]);
    }
  });

  // Ambiguous titles: [title, season, episode, expected].
  const AMBIGUOUS_TITLES: Array<[string, number, number, "episode" | "pack" | null]> = [
    // A spaced hyphen before a bare number is not a range.
    ["Neutral Show - S02E01 - 13 [1080p]", 2, 1, "episode"],
    ["Neutral Show - S02E01 - 13 [1080p]", 2, 5, null],
    ["24 - S01E01 - 12.00 A.M.", 1, 1, "episode"],
    ["24 - S01E01 - 12.00 A.M.", 1, 5, null],
    ["Neutral Show S02 - 46", 2, 1, null],
    ["Neutral Show S02 - 46", 10, 1, null],
    ["Neutral Show - S2 - 07", 2, 1, null],
    ["Neutral Show - S2 - 07", 5, 1, null],
    ["Neutral Show Season 2 - 07", 2, 1, null],
    ["Neutral Show Seasons 1 - 3", 2, 1, null],
    ["Neutral Show Seasons 1 to 3", 2, 1, "pack"],
    ["Neutral.Show.S01E05-09.1080p", 1, 7, "episode"], // tight: still a range
    ["Neutral.Show.S01-05.1080p", 3, 1, "pack"],
    ["Neutral Show S01 to S03 1080p", 2, 1, "pack"], // the S repeated
    // Adjacent seasons, series-wide wording.
    ["Neutral Show S01S02 Complete", 1, 1, "pack"],
    ["Neutral Show S01S02 Complete", 2, 1, "pack"],
    ["Neutral Show S01S02 Complete", 3, 1, null],
    ["Neutral.Show.Complete.720p", 3, 1, null],
    ["Neutral.Show.Collection.1080p", 3, 1, null],
    ["Neutral.Show.The.Complete.Series.1080p", 3, 1, "pack"],
    ["Neutral.Show.All.Seasons.1080p", 3, 1, "pack"],
    ["Neutral.Show.Series.Collection.1080p", 3, 1, "pack"],
    ["Neutral.Show.S01-S03.Complete.1080p", 4, 1, null],
    // A date after the season, and sets smaller than a season.
    ["Neutral Show S02 2025.03.07", 2, 1, null],
    ["Neutral.Show.S04.Part.1.1080p", 4, 1, null],
    ["Neutral.Show.S01.Vol.1.1080p", 1, 1, null],
    ["Neutral.Show.S01.Disc.1", 1, 1, null],
    ["Neutral.Show.S02.Cour.2.1080p", 2, 1, null],
    ["Neutral.Show.S01.Specials.1080p", 1, 1, null],
    ["Neutral.Show.S01.OVA.1080p", 1, 1, null],
    ["Neutral.Show.S01.OVAs.1080p", 1, 1, null],
    ["Neutral.Show.S01.Extras.1080p", 1, 1, null],
    ["Neutral.Show.PartS02.1080p", 2, 1, null],
    // More episode forms.
    ["Neutral.Show.1x7.720p", 1, 7, "episode"],
    ["Neutral.Show.1x07v2.720p", 1, 7, "episode"],
    ["Neutral.Show.S01E07v2.1080p", 1, 7, "episode"],
    ["Neutral.Show.S01.EP05.1080p", 1, 5, "episode"],
    ["Neutral.Show.S01.EP05v2.1080p", 1, 5, "episode"],
    ["Neutral.Show.S01.EP05v2.1080p", 1, 7, null],
    ["Neutral.Show.T01E07.1080p", 1, 7, "episode"],
    ["Neutral.Show.S01.Ep01-Ep06.1080p", 1, 3, "episode"],
    ["Neutral.Show.S01.Ep01-Ep06.1080p", 1, 7, null],
    ["Neutral.Show.Temporada.1.Cap.105", 1, 5, "episode"],
    ["Neutral.Show.Temporada.1.Cap.105", 1, 7, null],
    ["Neutral.Show.Temporada.10.Cap.1012", 10, 12, "episode"],
    ["Neutral.Show.Temporada.2.Cap.105", 2, 5, null], // the number names another season
    ["Neutral.Show.Cap.105", 1, 5, null], // no season named
    ["Neutral.Show.Temporada.1.Cap.12", 1, 12, null], // too short to split
    ["Neutral.Show.Temporada.1.Cap.101_110", 1, 5, null], // a range of them
    // Unicode dashes are hyphens.
    ["Neutral Show S01\u2013S05 1080p", 3, 1, "pack"],
    ["Neutral Show S01E05\u2014E09", 1, 7, "episode"],
    ["Neutral Show S02 \u2013 46", 2, 1, null],
    // A version suffix on the bare number changes nothing.
    ["[Group] Show S2 - 05v2 [1080p]", 2, 6, null],
    ["[Group] Show S2 - 05 [1080p]", 2, 6, null],
    ["Show Season 2 - 05v2", 2, 6, null],
    ["[Group] Show S2 - 05v3 [1080p]", 2, 6, null],
    ["[Group] Show S2 - 05v10 [1080p]", 2, 6, null],
    ["Show Season 2 - 05v10", 2, 6, null],
    // A pack that adds extras is still a pack for its season.
    ["Show S02 Complete + Specials", 2, 6, "pack"],
    ["Show S02 + Extras", 2, 6, "pack"],
    ["Show S02 + Extras", 3, 1, null],
    ["Show The Complete Series + Extras", 3, 1, "pack"],
    ["Show S02 & Extras", 2, 6, "pack"],
    ["Show S02 and Specials", 2, 6, "pack"],
    ["Show S02 with Extras", 2, 6, "pack"],
    ["Show S02 incl Specials", 2, 6, "pack"],
    ["Show S02 incl. Specials", 2, 6, "pack"],
    ["Show.S02.Including.Extras", 2, 6, "pack"],
    ["Show S02 + Extras Part 1", 2, 6, null], // a part all the same
  ];

  test("ambiguous titles: conservative, a doubtful row is not offered", () => {
    for (const [t, s, e, want] of AMBIGUOUS_TITLES) {
      expect([t, s, e, kind(t, s, e)]).toEqual([t, s, e, want]);
    }
  });

  test("no false matches: 2xRus, 5.1x264, 1920x1080 and codecs are not episodes", () => {
    expect(kind("Neutral.Show.S01.1080p.WEB-DL.2xRus.Eng-GRP")).toBe("pack");
    expect(kind("Neutral.Show.S02.2xRus.1080p", 2, 7)).toBe("pack");
    expect(kind("Neutral.Show.S01E07.2xRus.Ukr.1080p")).toBe("episode");
    expect(kind("Neutral.Show.2xRus.1080p", 2, 7)).toBeNull();
    expect(kind("Neutral.Show.S01.DD5.1x264-GRP", 1, 264)).toBe("pack");
    expect(kind("Neutral.Show.S01.1920x1080.x265", 1, 1)).toBe("pack");
    expect(kind("Neutral.Show.S01.HEVC.x265-GRP", 1, 265)).toBe("pack");
  });
});

describe("an episode lookup with the season's first page", () => {
  test("cold: the episode request and the season page, packs offered, wrong rows left out, exact hits first", async () => {
    const r = feedRig();
    const batches = countBatches(r);
    let reservedBeforeSend = -1;
    const reply = r.reply;
    r.reply = (s) => {
      if (reservedBeforeSend < 0) reservedBeforeSend = feedSends(r);
      return reply(s);
    };
    const res = await r.stream("series", `${SHOW}:1:7`);
    expect(res.status).toBe(200);
    // Two reservations written before anything was sent, and one batch of two requests.
    expect(reservedBeforeSend).toBe(2);
    expect(batches).toEqual([2]);
    expect(r.sent.map(params)).toEqual([
      { t: "tvsearch", imdbid: SHOW, season: "1", ep: "7", limit: "100" },
      { t: "tvsearch", imdbid: SHOW, season: "1", limit: "100" },
    ]);
    expect(r.sent.map((s) => s.timeoutMs)).toEqual([2500, 2500]);
    // The episode answer, then the season page's exact hits, then its packs.
    expect(hashes(res)).toEqual([hash(1), hash(14), hash(15), hash(10), hash(16), hash(18)]);
    const byHash = Object.fromEntries(streamsOf(res).map((s) => [s.infoHash, s]));
    // The same torrent from both answers: tags joined, the episode answer's title and size kept.
    expect(byHash[hash(1)]).toEqual({ infoHash: hash(1), name: "DMM [RD+] [AD+]", title: "Neutral.Show.S01E07.1080p.WEB-GRP", behaviorHints: { videoSize: 7 } });
    expect(byHash[hash(10)]).toMatchObject({ name: "DMM [RD+] [AD+]", title: "Neutral.Show.S01.1080p.BluRay.x264-GRP" });
    expect(feedSends(r)).toBe(2);
    expect((await r.call("GET", "/ether/health")).body).toEqual({ status: "ok" });
  });

  test("the cap applies after the merge; tags still join for a torrent already listed", async () => {
    const r = rig({ settings: { resultCap: 10 } });
    const packs = Array.from({ length: 12 }, (_, i) => ({ title: `Neutral.Show.S01.Pack.${i}.1080p`, hash: hash(100 + i), cachedOn: "rd" }));
    r.reply = (s) =>
      isEp(s)
        ? xmlOk(xmlFeed([xmlItem({ title: "Neutral.Show.S01E07.A", hash: hash(1), cachedOn: "rd" }), xmlItem({ title: "Neutral.Show.S01E07.B", hash: hash(2), cachedOn: "rd" })]))
        : xmlOk(xmlFeed([...packs, { title: "Neutral.Show.S01E07.C", hash: hash(3), cachedOn: "ad" }, { title: "Neutral.Show.S01E07.A", hash: hash(1), cachedOn: "ad" }].map(xmlItem)));
    const res = await r.stream("series", `${SHOW}:1:7`);
    expect(r.sent.map((s) => s.url.searchParams.get("limit"))).toEqual(["10", "100"]);
    expect(hashes(res)).toEqual([hash(1), hash(2), hash(3), ...packs.slice(0, 7).map((p) => p.hash)]);
    expect(streamsOf(res)[0].name).toBe("DMM [RD+] [AD+]");
  });

  test("no second page for either request, even with a cap of 200 and long answers", async () => {
    const r = rig({ settings: { resultCap: 200 } });
    const many = (from: number, t: string) => Array.from({ length: 100 }, (_, i) => xmlItem({ title: `${t}.${i}`, hash: hash(from + i) }));
    r.reply = (s) => (isEp(s) ? xmlOk(xmlFeed(many(1, "Neutral.Show.S01E07"), 400)) : xmlOk(xmlFeed(many(1000, "Neutral.Show.S01.Pack"), 900)));
    const res = await r.stream("series", `${SHOW}:1:7`);
    expect(r.sent.map((s) => [isEp(s), s.url.searchParams.get("offset"), s.url.searchParams.get("limit")])).toEqual([
      [true, null, "100"],
      [false, null, "100"],
    ]);
    expect(streamsOf(res)).toHaveLength(200);
  });

  test("only one reservation left: the episode request alone", async () => {
    const r = feedRig({ settings: { feedPerMinute: 2 } });
    await r.stream("movie", "tt0000001");
    const batches = countBatches(r);
    const res = await r.stream("series", `${SHOW}:1:7`);
    expect(r.sent.slice(1).map(params)).toEqual([{ t: "tvsearch", imdbid: SHOW, season: "1", ep: "7", limit: "100" }]);
    expect(batches).toEqual([]);
    expect(hashes(res)).toEqual([hash(1)]);
    expect(feedSends(r)).toBe(2);
  });

  test("a warm, complete season page answers the season's other episodes with no request", async () => {
    const r = feedRig();
    await r.stream("series", `${SHOW}:1:7`);
    expect(r.sent).toHaveLength(2);
    const e6 = await r.stream("series", `${SHOW}:1:6`);
    expect(hashes(e6)).toEqual([hash(11), hash(15), hash(10), hash(16), hash(18)]);
    const e7 = await r.stream("series", `${SHOW}:1:7`);
    expect(hashes(e7)).toEqual([hash(14), hash(15), hash(1), hash(10), hash(16), hash(18)]);
    expect(r.sent).toHaveLength(2);
    expect(feedSends(r)).toBe(2);
  });

  test("a warm, truncated season page: the episode request only", async () => {
    const r = feedRig({ seasonTotal: 224 });
    await r.stream("series", `${SHOW}:1:7`);
    const res = await r.stream("series", `${SHOW}:1:6`);
    expect(r.sent.slice(2).map(params)).toEqual([{ t: "tvsearch", imdbid: SHOW, season: "1", ep: "6", limit: "100" }]);
    expect(hashes(res)).toEqual([hash(11), hash(15), hash(10), hash(16), hash(18)]);
  });

  for (const [name, fail] of [
    ["HTTP 500", () => ({ status: 500, headers: {}, body: "" })],
    ["a timeout", () => {
      throw Object.assign(new Error("slow"), { code: "timeout" });
    }],
    ["a body that is not a feed", () => xmlOk("<html>maintenance</html>")],
    ["DMM's 429", () => ({ status: 429, headers: { "Retry-After": "1" }, body: xmlError("500", "Request limit reached") })],
  ] as const) {
    test(`a season page that fails (${name}) keeps the episode answer and is not cached`, async () => {
      const r = feedRig();
      const ok = r.reply;
      r.reply = (s) => (isSeason(s) ? (fail as () => ReturnType<typeof ok>)() : ok(s));
      const res = await r.stream("series", `${SHOW}:1:7`);
      expect([res.status, hashes(res)]).toEqual([200, [hash(1)]]);
      if (name !== "DMM's 429") expect((await r.call("GET", "/ether/health")).body).toEqual({ status: "ok" });
      r.reply = ok;
      r.clock.t += 2000;
      await r.stream("series", `${SHOW}:1:7`);
      expect(r.sent.slice(2).map(isSeason)).toEqual([false, true]); // cold again: both requests
    });
  }

  test("an episode request that fails is answered from the season page", async () => {
    // Warm, truncated cache: the episode request fails, the cached page still answers.
    const warm = feedRig({ seasonTotal: 224 });
    await warm.stream("series", `${SHOW}:1:7`);
    warm.reply = () => ({ status: 502, headers: {}, body: "<html>bad gateway</html>" });
    const res = await warm.stream("series", `${SHOW}:1:7`);
    expect(warm.sent).toHaveLength(3);
    expect(hashes(res)).toEqual([hash(14), hash(15), hash(1), hash(10), hash(16), hash(18)]);

    // Cold: the episode request fails, the season page sent with it answers.
    const cold = feedRig();
    const ok = cold.reply;
    cold.reply = (s) => (isEp(s) ? { status: 502, headers: {}, body: "" } : ok(s));
    const res2 = await cold.stream("series", `${SHOW}:1:7`);
    expect(hashes(res2)).toEqual([hash(14), hash(15), hash(1), hash(10), hash(16), hash(18)]);
    expect((await cold.call("GET", "/ether/health")).body).toEqual({ status: "ok" });

    // Refused by the limiter, warm cache: answered from it with nothing sent.
    const full = feedRig({ seasonTotal: 224, settings: { feedPerMinute: 2 } });
    await full.stream("series", `${SHOW}:1:7`);
    const res3 = await full.stream("series", `${SHOW}:1:6`);
    expect(full.sent).toHaveLength(2);
    expect(hashes(res3)).toEqual([hash(11), hash(15), hash(10), hash(16), hash(18)]);
  });

  for (const [name, body] of [
    ["cut after an item tag", "<rss><channel><item>"],
    ["cut before the closing tags", () => xmlFeed(SEASON_ROWS.map(xmlItem)).replace("</channel></rss>", "")],
    ["closed but with no total", () => xmlFeed(SEASON_ROWS.map(xmlItem)).replace(/<torznab:response[^>]*\/>/, "")],
    ["a total below its rows", () => xmlFeed(SEASON_ROWS.map(xmlItem), 2)],
  ] as const) {
    test(`a season page that is not a whole feed (${name}) answers once and is not kept`, async () => {
      const r = feedRig();
      const ok = r.reply;
      r.reply = (s) => (isSeason(s) ? xmlOk(typeof body === "string" ? body : body()) : ok(s));
      const res = await r.stream("series", `${SHOW}:1:7`);
      expect(hashes(res)[0]).toBe(hash(1));
      r.clock.t += 2000;
      // Not answered from a kept page: both requests again, and the episode still found.
      const again = await r.stream("series", `${SHOW}:1:7`);
      expect(r.sent.slice(2).map(isSeason)).toEqual([false, true]);
      expect(hashes(again)[0]).toBe(hash(1));
      // A season lookup does not keep it either.
      r.clock.t += 2000;
      await seasonLookup(r, 1);
      r.clock.t += 2000;
      await seasonLookup(r, 1);
      expect(r.sent.slice(4).map(isSeason)).toEqual([true, true]);
    });
  }

  test("a truncated season page never makes the next lookup answer empty", async () => {
    const r = rig();
    r.reply = (s) => (isEp(s) ? xmlOk(xmlFeed(EP_ROWS.map(xmlItem))) : xmlOk("<rss><channel><item>"));
    const cold = await r.stream("series", `${SHOW}:1:7`);
    expect(hashes(cold)).toEqual([hash(1)]);
    r.clock.t += 2000;
    const warm = await r.stream("series", `${SHOW}:1:7`);
    expect(r.sent).toHaveLength(4);
    expect(hashes(warm)).toEqual([hash(1)]);
  });

  test("slow storage on the first reservation: the time is checked again before the second", async () => {
    const r = feedRig();
    const put = r.host.kv.put;
    let puts = 0;
    r.host.kv.put = async (k, v) => {
      if (k === "dmm:limit" && puts++ === 0) r.clock.t += 2600; // the first reservation's write takes most of the budget
      return put(k, v);
    };
    const res = await r.stream("series", `${SHOW}:1:7`);
    expect(res.status).toBe(200);
    // One reservation (completed unsent), not two; nothing sent.
    expect(r.sent).toHaveLength(0);
    expect(feedSends(r)).toBe(1);
  });

  test("the cached page lasts five minutes", async () => {
    const r = feedRig();
    await r.stream("series", `${SHOW}:1:7`);
    r.clock.t += SEASON_CACHE_MS - 1;
    await r.stream("series", `${SHOW}:1:6`);
    expect(r.sent).toHaveLength(2);
    r.clock.t += 1;
    await r.stream("series", `${SHOW}:1:6`);
    expect(r.sent.slice(2).map(isSeason)).toEqual([false, true]);
  });

  test("a different key, service set, show or season is a different page", async () => {
    const r = feedRig();
    await r.stream("series", `${SHOW}:1:7`);
    r.clock.t += 61_000;
    r.host.state.secrets.set("sponsorKey", "another-sponsor-key-000");
    await r.stream("series", `${SHOW}:1:7`);
    r.settings.services = ["rd"];
    await r.stream("series", `${SHOW}:1:7`);
    await r.stream("series", `${SHOW}:2:7`);
    await r.stream("series", `tt0000003:1:7`);
    expect(r.sent.filter(isSeason)).toHaveLength(5);
  });

  test("season 0 sends the episode request only, as before", async () => {
    const r = feedRig();
    await r.stream("series", `${SHOW}:0:3`);
    expect(r.sent.map(params)).toEqual([{ t: "tvsearch", imdbid: SHOW, season: "0", ep: "3", limit: "100" }]);
  });
});

describe("the season page cache", () => {
  test(`holds at most ${SEASON_CACHE_MAX} seasons, oldest out`, () => {
    const c = new SeasonCache();
    const page = { rows: [], total: 0, limit: 100 };
    for (let i = 0; i <= SEASON_CACHE_MAX; i++) c.put(`k${i}`, page, 1000 + i);
    expect(c.size).toBe(SEASON_CACHE_MAX);
    expect(c.get("k0", 1100)).toBeUndefined();
    expect(c.get("k1", 1100)).toBeDefined();
    expect(c.get(`k${SEASON_CACHE_MAX}`, 1100)).toBeDefined();
    expect(c.get("k1", 1001 + SEASON_CACHE_MS)).toBeUndefined();
  });

  test("the bound holds through the stream route too", async () => {
    const r = rig();
    r.reply = (s) => xmlOk(xmlFeed([xmlItem({ title: `Neutral.Show.S${s.url.searchParams.get("season")}.1080p`, hash: hash(Number(s.url.searchParams.get("season"))) })]));
    for (let s = 1; s <= SEASON_CACHE_MAX + 1; s++) {
      await seasonLookup(r, s);
      r.clock.t += 3500;
    }
    expect(r.sent).toHaveLength(SEASON_CACHE_MAX + 1);
    await r.stream("series", `${SHOW}:${SEASON_CACHE_MAX + 1}:1`); // newest: cached and complete
    await r.stream("series", `${SHOW}:2:1`); // second oldest: still cached
    expect(r.sent).toHaveLength(SEASON_CACHE_MAX + 1);
    await r.stream("series", `${SHOW}:1:1`); // oldest: dropped
    expect(r.sent.slice(SEASON_CACHE_MAX + 1).map(isSeason)).toEqual([false, true]);
  });

  test("a season lookup fills the cache an episode lookup then uses", async () => {
    const r = feedRig();
    const season = await seasonLookup(r, 1);
    expect(r.sent.map(params)).toEqual([{ t: "tvsearch", imdbid: SHOW, season: "1", limit: "100" }]);
    // A season lookup still returns the whole page.
    expect(hashes(season)).toEqual(SEASON_ROWS.map((x) => x.hash));
    const ep = await r.stream("series", `${SHOW}:1:7`);
    expect(r.sent).toHaveLength(1);
    expect(hashes(ep)).toEqual([hash(14), hash(15), hash(1), hash(10), hash(16), hash(18)]);
  });

  test("a season lookup uses the page an episode lookup fetched", async () => {
    const r = feedRig();
    await r.stream("series", `${SHOW}:1:7`);
    expect(r.sent.map(isSeason)).toEqual([false, true]);
    const season = await seasonLookup(r, 1);
    expect(r.sent).toHaveLength(2);
    expect(hashes(season)).toEqual(SEASON_ROWS.map((x) => x.hash));
  });

  test("a season lookup with a cap of 200 and a full cached first page asks only the second page", async () => {
    const r = rig({ settings: { resultCap: 200 } });
    r.reply = (s) => {
      const off = Number(s.url.searchParams.get("offset") ?? 0);
      return xmlOk(xmlFeed(Array.from({ length: 100 }, (_, i) => xmlItem({ title: `Neutral.Show.S01.P${off + i}`, hash: hash(off + i + 1) })), 300, off));
    };
    await seasonLookup(r, 1);
    expect(r.sent.map((s) => s.url.searchParams.get("offset"))).toEqual([null, "100"]);
    const again = await seasonLookup(r, 1);
    expect(r.sent.map((s) => s.url.searchParams.get("offset"))).toEqual([null, "100", "100"]);
    expect(streamsOf(again)).toHaveLength(200);
  });

  test("a season lookup's first page is always 100 rows, so the cache holds a whole page", async () => {
    const r = feedRig({ settings: { resultCap: 10 } });
    const res = await seasonLookup(r, 1);
    expect(r.sent.map((s) => s.url.searchParams.get("limit"))).toEqual(["100"]);
    expect(streamsOf(res)).toHaveLength(10);
  });
});
