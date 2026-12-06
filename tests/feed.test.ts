import { describe, expect, test } from "bun:test";
import { KEY, WRONG_KEY_BODY, hash, jsonOk, rig, streamsOf, xmlError, xmlFeed, xmlItem, xmlOk } from "./helpers.ts";
import { parseTarget, readPage, stripTitle, cachedServices, streamName } from "../src/feed.ts";
import { parseTorznab } from "../src/torznab.ts";

const MOVIE = "tt0000001";

describe("torznab reader", () => {
  test("an item as the live feed lays it out: hash, size, cachedon and total; no seeders", () => {
    const f = parseTorznab(
      xmlFeed([xmlItem({ title: "Example.Film.2001.1080p.x265-GRP", hash: hash(1), size: 1234, cachedOn: "rd,tb" })], 42),
    );
    expect(f.total).toBe(42);
    expect(f.items).toEqual([{ title: "Example.Film.2001.1080p.x265-GRP", infoHash: hash(1), size: 1234, cachedOn: "rd,tb" }]);
  });

  test("an <error> document gives its code and description; the live wrong-key answer is a refused key", () => {
    const f = parseTorznab(WRONG_KEY_BODY);
    expect(f).toEqual({ items: [], errorCode: "100", errorDescription: "Incorrect user credentials." });
    expect(readPage(xmlOk(WRONG_KEY_BODY))).toEqual({ kind: "key", code: "100", scope: "all", description: "Incorrect user credentials." });
  });

  test("a live-layout item with a {imdb-tt…} title keeps its hash from guid, infohash and magnet alike", () => {
    const f = parseTorznab(xmlFeed([xmlItem({ title: "Neutral.Show.S01E02.1080p.WEB-GRP {imdb-tt0000002}", hash: hash(3), size: 77, cachedOn: "ad" })], 9, 0));
    expect(f).toEqual({ total: 9, rawItems: 1, wellFormed: true, items: [{ title: "Neutral.Show.S01E02.1080p.WEB-GRP {imdb-tt0000002}", infoHash: hash(3), size: 77, cachedOn: "ad" }] });
  });

  test("size from an enclosure, hash from an infohash attribute or a base32 magnet, entities and CDATA", () => {
    const b32 = "AAAQEAYEAUDAOCAJBIFQYDIOB4IBCEQT"; // base32 of 000102…1314
    const f = parseTorznab(
      xmlFeed([
        `<item><title><![CDATA[Neutral & Co.S01E02.720p]]></title>` +
          `<enclosure url="magnet:?xt=urn:btih:${b32}&amp;dn=x" length="999" type="application/x-bittorrent"/></item>`,
        `<item><title>Show &amp; Tell.S01E03</title><torznab:attr name="infohash" value="${hash(9)}"/></item>`,
        `<item><title></title><torznab:attr name="infohash" value="${hash(8)}"/></item>`,
      ]),
    );
    expect(f.items.map((i) => [i.title, i.infoHash, i.size])).toEqual([
      ["Neutral & Co.S01E02.720p", "000102030405060708090a0b0c0d0e0f10111213", 999],
      ["Show & Tell.S01E03", hash(9), 0],
    ]);
  });

  test("only a whole document is well formed", () => {
    const whole = xmlFeed([xmlItem({ title: "Neutral.Show.S01.1080p", hash: hash(1) })], 1);
    expect(parseTorznab(whole).wellFormed).toBe(true);
    expect(parseTorznab(whole + "\n").wellFormed).toBe(true);
    for (const cut of [
      "<rss><channel><item>",
      whole.slice(0, whole.indexOf("</channel>")),
      whole.slice(0, whole.indexOf("</item>")) + "</channel></rss>", // an item left open
      whole.replace("</channel></rss>", "</channel>"),
    ]) {
      expect(parseTorznab(cut).wellFormed).toBeUndefined();
    }
  });

  test("a 200 body that is not a feed is an error, never an empty success", () => {
    for (const body of ["", "<html><body>Bad gateway</body></html>", "{}", "<rss></rss>"]) {
      expect(parseTorznab(body).notFeed).toBe(true);
      expect(readPage({ status: 200, body }).kind).toBe("error");
    }
    expect(readPage({ status: 200, body: xmlFeed([]) }).kind).toBe("ok");
  });

  test("error codes as DMM documents them", () => {
    const page = (code: string, status = 200) => readPage({ status, headers: { "Retry-After": "7" }, body: xmlError(code, "x") });
    expect(page("100")).toMatchObject({ kind: "key", code: "100", scope: "all" });
    expect(page("101")).toMatchObject({ kind: "key", code: "101", scope: "all" });
    expect(page("102")).toMatchObject({ kind: "key", code: "102", scope: "tb" });
    expect(page("500", 429)).toEqual({ kind: "rate", retryHeaders: { "Retry-After": "7" } });
    expect(page("500")).toMatchObject({ kind: "rate" });
    expect(page("202")).toMatchObject({ kind: "error" });
    expect(page("900")).toMatchObject({ kind: "error" });
    expect(page("429")).toMatchObject({ kind: "error" });
  });
});

describe("mapping", () => {
  test("ids: movies, episodes, and season searches (Ether's hints: season, no episode)", () => {
    expect(parseTarget("movie", "tt0000001")).toEqual({ type: "movie", imdb: "tt0000001" });
    expect(parseTarget("series", "tt0000002:1:3")).toEqual({ type: "series", imdb: "tt0000002", season: 1, episode: 3 });
    expect(parseTarget("series", "tt0000002:1:3", { season: "1", episode: "3" })).toEqual({ type: "series", imdb: "tt0000002", season: 1, episode: 3 });
    expect(parseTarget("series", "tt0000002:2:1", { season: "2", title: "x" })).toEqual({ type: "series", imdb: "tt0000002", season: 2 });
    expect(parseTarget("series", "tt0000002")).toBeNull();
    expect(parseTarget("series", "tt0000002:1:0")).toBeNull();
    expect(parseTarget("movie", "tmdb:12")).toBeNull();
    expect(parseTarget("channel", "tt0000001")).toBeNull();
  });

  test("the {imdb-tt…} suffix is stripped only at the end of the title", () => {
    expect(stripTitle("Example.Film.2001.2160p.WEB.x265-GRP {imdb-tt0000001}")).toBe("Example.Film.2001.2160p.WEB.x265-GRP");
    expect(stripTitle("Example.Film.2001 {imdb-tt0000001} 1080p")).toBe("Example.Film.2001 {imdb-tt0000001} 1080p");
    expect(stripTitle("Plain.Name.1080p")).toBe("Plain.Name.1080p");
  });

  test("cachedon becomes tags for the services asked; a single-service path tags every item", () => {
    const it = { title: "x", infoHash: hash(1), size: 0, cachedOn: "tb, rd,zz" };
    expect(cachedServices(it, ["rd", "ad", "tb"])).toEqual(["rd", "tb"]);
    expect(cachedServices(it, ["rd", "ad"])).toEqual(["rd"]);
    expect(cachedServices({ ...it, cachedOn: undefined }, ["rd", "ad"])).toEqual([]);
    expect(cachedServices({ ...it, cachedOn: undefined }, ["ad"])).toEqual(["ad"]);
    expect(streamName(["tb", "rd"])).toBe("DMM [RD+] [TB+]");
    expect(streamName([])).toBe("DMM");
  });
});

describe("stream route", () => {
  test("one search: the request (key in the x-api-key header, never the URL) and streams with no seeders line", async () => {
    const r = rig({ settings: { services: ["rd", "ad", "tb"] } });
    r.reply = () =>
      xmlOk(
        xmlFeed([
          xmlItem({ title: "Example.Film.2001.2160p.x265-GRP {imdb-tt0000001}", hash: hash(1), size: 5_000_000_000, cachedOn: "rd,ad" }),
          xmlItem({ title: "Example.Film.2001.1080p.x264-OTHER", hash: hash(2), size: 2_000_000_000, cachedOn: "tb" }),
        ]),
      );
    const res = await r.stream("movie", MOVIE);
    expect(res.status).toBe(200);
    expect(streamsOf(res)).toEqual([
      { infoHash: hash(1), name: "DMM [RD+] [AD+]", title: "Example.Film.2001.2160p.x265-GRP", behaviorHints: { videoSize: 5_000_000_000 } },
      { infoHash: hash(2), name: "DMM [TB+]", title: "Example.Film.2001.1080p.x264-OTHER", behaviorHints: { videoSize: 2_000_000_000 } },
    ]);
    expect(r.sent).toHaveLength(1);
    const u = r.sent[0].url;
    expect(u.origin + u.pathname).toBe("https://debridmediamanager.com/api/torznab/rd/ad/tb/cached/api");
    expect(Object.fromEntries(u.searchParams)).toEqual({ t: "movie", imdbid: "0000001", limit: "100" });
    expect(u.href).not.toContain(KEY);
    expect(r.sent[0].headers["x-api-key"]).toBe(KEY);
  });

  test("an episode search sends season and ep, plus the season's first page; a season search sends no ep", async () => {
    const ep = rig();
    await ep.call("GET", "/stream/series/tt0000002%3A3%3A4.json?season=3&episode=4");
    const bare = rig();
    await bare.stream("series", "tt0000002:3:4"); // no hints at all: read as the episode
    const season = rig();
    await season.call("GET", "/stream/series/tt0000002%3A3%3A1.json?season=3&title=Neutral");
    const sent = [...ep.sent, ...bare.sent, ...season.sent];
    expect(sent.map((s) => s.url.pathname)).toEqual(Array(5).fill("/api/torznab/rd/ad/cached/api"));
    const epReq = { t: "tvsearch", imdbid: "tt0000002", season: "3", ep: "4", limit: "100" };
    const seasonReq = { t: "tvsearch", imdbid: "tt0000002", season: "3", limit: "100" };
    expect(sent.map((s) => Object.fromEntries(s.url.searchParams))).toEqual([epReq, seasonReq, epReq, seasonReq, seasonReq]);
    expect(sent.every((s) => s.headers["x-api-key"] === KEY && !s.url.href.includes(KEY))).toBe(true);
  });

  test("duplicates merge by hash and join their tags", async () => {
    const r = rig({ settings: { services: ["rd", "ad", "tb"] } });
    r.reply = () =>
      xmlOk(
        xmlFeed([
          xmlItem({ title: "Same.Release.1080p", hash: hash(1), size: 10, cachedOn: "ad" }),
          xmlItem({ title: "Same.Release.1080p.copy", hash: hash(1), size: 11, cachedOn: "rd,tb" }),
        ]),
      );
    const s = streamsOf(await r.stream("movie", MOVIE));
    expect(s).toEqual([{ infoHash: hash(1), name: "DMM [RD+] [AD+] [TB+]", title: "Same.Release.1080p", behaviorHints: { videoSize: 10 } }]);
  });

  const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => xmlItem({ title: `Neutral.Item.${from + i}`, hash: hash(from + i), cachedOn: "rd" }));

  test("a short first page is the only page", async () => {
    const r = rig({ settings: { resultCap: 200 } });
    r.reply = () => xmlOk(xmlFeed(page(1, 60)));
    expect(streamsOf(await r.stream("movie", MOVIE))).toHaveLength(60);
    expect(r.sent).toHaveLength(1);
  });

  test("a full first page under a cap of 200 asks a second page at offset 100", async () => {
    const r = rig({ settings: { resultCap: 200 } });
    r.reply = (s) => {
      const off = Number(s.url.searchParams.get("offset") ?? 0);
      return xmlOk(xmlFeed(off === 0 ? page(1, 100) : page(101, 100), 300, off));
    };
    expect(streamsOf(await r.stream("movie", MOVIE))).toHaveLength(200);
    expect(r.sent.map((s) => [s.url.searchParams.get("offset"), s.url.searchParams.get("limit")])).toEqual([
      [null, "100"],
      ["100", "100"],
    ]);
  });

  test("paging never goes past the cap, the total, or two pages", async () => {
    const capped = rig({ settings: { resultCap: 150 } });
    capped.reply = (s) => xmlOk(xmlFeed(s.url.searchParams.get("offset") ? page(101, 50) : page(1, 100), 300));
    expect(streamsOf(await capped.stream("movie", MOVIE))).toHaveLength(150);
    expect(capped.sent[1].url.searchParams.get("limit")).toBe("50");

    const atCap = rig({ settings: { resultCap: 100 } });
    atCap.reply = () => xmlOk(xmlFeed(page(1, 100), 300));
    await atCap.stream("movie", MOVIE);
    expect(atCap.sent).toHaveLength(1);

    const byTotal = rig({ settings: { resultCap: 200 } });
    byTotal.reply = () => xmlOk(xmlFeed(page(1, 100), 100));
    await byTotal.stream("movie", MOVIE);
    expect(byTotal.sent).toHaveLength(1);

    const tooBig = rig({ settings: { resultCap: 5000 } });
    tooBig.reply = (s) => xmlOk(xmlFeed(page(Number(s.url.searchParams.get("offset") ?? 0) + 1, 100), 900));
    expect(streamsOf(await tooBig.stream("movie", MOVIE))).toHaveLength(200);
    expect(tooBig.sent).toHaveLength(2);
  });

  test("no second page when the first took too long", async () => {
    const r = rig({ settings: { resultCap: 200 } });
    r.reply = () => {
      r.clock.t += 1500;
      return xmlOk(xmlFeed(page(1, 100), 300));
    };
    expect(streamsOf(await r.stream("movie", MOVIE))).toHaveLength(100);
    expect(r.sent).toHaveLength(1);
  });

  test("no second page when the feed window is full; page one still answers", async () => {
    const r = rig({ settings: { resultCap: 200 } });
    r.reply = () => xmlOk(xmlFeed([]));
    for (let i = 0; i < 19; i++) await r.stream("movie", MOVIE);
    r.reply = () => xmlOk(xmlFeed(page(1, 100), 300));
    const res = await r.stream("movie", MOVIE);
    expect(streamsOf(res)).toHaveLength(100);
    expect(r.sent).toHaveLength(20);
  });

  test("ids it cannot search answer empty with no request", async () => {
    const r = rig();
    for (const [t, id] of [["movie", "tmdb:5"], ["series", "tt0000002"], ["channel", "tt0000001"]]) {
      const res = await r.stream(t, id);
      expect(res.status).toBe(200);
      expect(streamsOf(res)).toEqual([]);
    }
    expect(r.sent).toHaveLength(0);
  });
});

describe("a search never fails because of this source", () => {
  const health = async (r: ReturnType<typeof rig>) => (await r.call("GET", "/ether/health")).body as { status: string; reason?: string };

  test("outage, timeout, non-feed body and an unknown error: 200 with nothing, health says why", async () => {
    const cases: Array<[string, (r: ReturnType<typeof rig>) => void, RegExp]> = [
      ["http 500", (r) => (r.reply = () => ({ status: 500, headers: {}, body: "" })), /HTTP 500/],
      ["http 502", (r) => (r.reply = () => ({ status: 502, headers: {}, body: "<html>bad gateway</html>" })), /HTTP 502/],
      ["unreachable", (r) => (r.host.state.httpHandler = () => { throw Object.assign(new Error("dial"), { code: "network" }); }), /Could not reach DMM/],
      ["timeout", (r) => (r.host.state.httpHandler = () => { throw Object.assign(new Error("slow"), { code: "timeout" }); }), /in time/],
      ["html 200", (r) => (r.reply = () => xmlOk("<html><body>maintenance</body></html>")), /not with a Torznab feed/],
      ["error 900", (r) => (r.reply = () => xmlOk(xmlError("900", "Internal"))), /error 900/],
    ];
    for (const [name, arrange, why] of cases) {
      const r = rig();
      arrange(r);
      const res = await r.stream("movie", MOVIE);
      expect([name, res.status, streamsOf(res)]).toEqual([name, 200, []]);
      const h = await health(r);
      expect(h.status).toBe("attention");
      expect(h.reason).toMatch(why);
      expect(h.reason).toMatch(/12:00:00 UTC/);
      // The next search that works clears it.
      r.host.state.httpHandler = (req) => {
        r.sent.push({ method: "GET", url: new URL(req.url), headers: {}, body: "" });
        return xmlOk(xmlFeed([]));
      };
      await r.stream("movie", MOVIE);
      expect(await health(r)).toEqual({ status: "ok" });
    }
  });

  test("the indexer-host block yields nothing, and health and the settings test say so", async () => {
    const r = rig();
    r.host.state.httpHandler = () => {
      throw Object.assign(
        new Error("plugins: permission denied: configured indexers must use the indexer host API (sources.resolve with kind nzb_request)"),
        { code: "forbidden" },
      );
    };
    const res = await r.stream("movie", MOVIE);
    expect([res.status, streamsOf(res)]).toEqual([200, []]);
    const msg = "Ether blocks this plugin's requests because debridmediamanager.com is also set up as an indexer; remove that indexer to use the plugin.";
    expect((await health(r)).reason).toContain(msg);
    expect((await r.call("POST", "/ether/test", {})).body).toEqual({ ok: false, message: msg });
  });

  test("a second page that fails keeps the first page's streams", async () => {
    const r = rig({ settings: { resultCap: 200 } });
    r.reply = (s) =>
      s.url.searchParams.get("offset")
        ? { status: 429, headers: { "Retry-After": "30" }, body: xmlError("500", "Request limit reached") }
        : xmlOk(xmlFeed(Array.from({ length: 100 }, (_, i) => xmlItem({ title: `N.${i}`, hash: hash(i + 1) })), 300));
    const res = await r.stream("movie", MOVIE);
    expect([res.status, streamsOf(res).length]).toEqual([200, 100]);
  });

  test("budget from entry: one-page searches get 2.5 s, two-page ones 2 s for page one, less when entry work was slow", async () => {
    const one = rig();
    await one.stream("movie", MOVIE);
    expect(one.sent[0].timeoutMs).toBe(2500);

    const two = rig({ settings: { resultCap: 200 } });
    await two.stream("movie", MOVIE);
    expect(two.sent[0].timeoutMs).toBe(2000);

    const slow = rig();
    const get = slow.host.secret.get;
    slow.host.secret.get = (n: string) => {
      slow.clock.t += 900; // a slow secret read
      return get(n);
    };
    await slow.stream("movie", MOVIE);
    expect(slow.sent[0].timeoutMs).toBe(1800);

    const late = rig();
    const kvGet = late.host.kv.get;
    late.host.kv.get = (k: string) => {
      late.clock.t += 1300; // slow storage, read twice
      return kvGet(k);
    };
    const res = await late.stream("movie", MOVIE);
    expect([res.status, streamsOf(res)]).toEqual([200, []]);
    expect(late.sent).toHaveLength(0);
  });

  test("the settings test reports a 200 that is not a feed as a failure", async () => {
    const r = rig();
    r.reply = () => xmlOk("<html>Sign in</html>");
    expect((await r.call("POST", "/ether/test", {})).body).toEqual({ ok: false, message: "DMM answered, but not with a Torznab feed." });
  });
});

describe("not configured", () => {
  test("no key: health attention, test ok false, stream empty, nothing sent", async () => {
    const r = rig({ key: null });
    const h = await r.call("GET", "/ether/health");
    expect(h.body).toEqual({ status: "attention", reason: "Add your DMM sponsor key in the plugin settings." });
    const t = await r.call("POST", "/ether/test", {});
    expect(t.status).toBe(200);
    expect(t.body).toEqual({ ok: false, message: "Add your DMM sponsor key, then test again." });
    const s = await r.stream("movie", MOVIE);
    expect(s.status).toBe(200);
    expect(streamsOf(s)).toEqual([]);
    expect(r.sent).toHaveLength(0);
  });

  test("a secret lookup that throws counts as not configured", async () => {
    const r = rig();
    r.host.secret.get = () => {
      throw Object.assign(new Error("secret sponsorKey is unavailable"), { code: "unavailable" });
    };
    expect((await r.call("GET", "/ether/health")).body).toMatchObject({ status: "attention" });
    expect(streamsOf(await r.stream("movie", MOVIE))).toEqual([]);
    expect(r.sent).toHaveLength(0);
  });

  test("a feed address on another host is refused by configure and never used", async () => {
    const r = rig({ settings: { feedUrl: "https://example.org" } });
    expect(streamsOf(await r.stream("movie", MOVIE))).toEqual([]);
    expect(r.sent).toHaveLength(0);
    expect((await r.call("GET", "/ether/health")).body).toMatchObject({ status: "attention" });
  });
});

describe("settings that could not be read", () => {
  for (const how of ["throws", "rejects"] as const) {
    test(`a settings read that ${how} sends nothing, and does not fall back to the defaults`, async () => {
      // TorBox only, one feed request a minute: the defaults (RD and AD, 20 a minute) must not take over.
      const r = rig({ settings: { services: ["tb"], feedPerMinute: 1, shareHashes: true } });
      r.reply = (s) => (s.url.pathname.endsWith("/availability") ? jsonOk({ available: [] }) : xmlOk(xmlFeed([])));
      await r.stream("movie", MOVIE);
      expect(r.sent.map((s) => s.url.pathname)).toEqual(["/api/torznab/tb/cached/api"]);
      (r.host as { settings?: unknown }).settings = {
        get: how === "throws" ? () => {
          throw new Error("settings store down");
        } : () => Promise.reject(new Error("settings store down")),
      };
      r.clock.t += 120_000;
      const res = await r.stream("movie", MOVIE);
      expect([res.status, streamsOf(res)]).toEqual([200, []]);
      expect((await r.call("POST", "/ether/test", {})).body).toMatchObject({ ok: false, message: expect.stringContaining("could not read") });
      expect((await r.hints([{ infoHash: hash(1), private: false, providerKinds: ["realdebrid"] }])).body).toEqual({ cached: {} });
      expect((await r.call("GET", "/ether/health")).body).toEqual({
        status: "attention",
        reason: "Ether could not read this plugin's settings, so nothing is sent to DMM.",
      });
      expect(r.sent).toHaveLength(1);
    });
  }
});

describe("the call's deadline", () => {
  const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z"); // whole seconds, as Ether sends it

  test("a search uses its entry timer only: an earlier X-Ether-Deadline does not shorten the fetch", async () => {
    const r = rig();
    await r.stream("movie", MOVIE, { "X-Ether-Deadline": at(r.clock.t + 2000) });
    expect(r.sent[0].timeoutMs).toBe(2500);
    const res = await r.stream("movie", MOVIE, { "X-Ether-Deadline": at(r.clock.t + 500) });
    expect(res.status).toBe(200);
    expect(r.sent[1].timeoutMs).toBe(2500);
    await r.stream("movie", MOVIE, { "X-Ether-Deadline": at(r.clock.t + 9000) });
    expect(r.sent[2].timeoutMs).toBe(2500);
  });

  test("time spent before the settings test (by the header) leaves too little: nothing is sent", async () => {
    const r = rig();
    const t = await r.call("POST", "/ether/test", {}, { "X-Ether-Deadline": at(r.clock.t) });
    expect(t.body).toMatchObject({ ok: false, message: expect.stringContaining("nothing was sent") });
    expect(r.sent).toHaveLength(0);
    expect(r.host.state.kv.has("dmm:limit")).toBe(false); // nothing reserved either
  });

  test("the settings test's fetch stays inside the call's deadline and the single-page cap", async () => {
    const r = rig();
    await r.call("POST", "/ether/test", {}, { "X-Ether-Deadline": at(r.clock.t + 2000) });
    expect(r.sent[0].timeoutMs).toBe(1700);
    await r.call("POST", "/ether/test", {});
    expect(r.sent[1].timeoutMs).toBe(2500);
  });

  test("a second page's fetch is capped at 2.5 s too", async () => {
    const r = rig({ settings: { resultCap: 200 } });
    r.reply = () => xmlOk(xmlFeed(Array.from({ length: 100 }, (_, i) => xmlItem({ title: `N.${i}`, hash: hash(i + 1) })), 300));
    await r.stream("movie", MOVIE);
    expect(r.sent.map((s) => s.timeoutMs)).toEqual([2000, 2500]);
  });

  test("the indexer-host block seen by the settings test shows in health", async () => {
    const r = rig();
    r.host.state.httpHandler = () => {
      throw Object.assign(
        new Error("plugins: permission denied: configured indexers must use the indexer host API (sources.resolve with kind nzb_request)"),
        { code: "forbidden" },
      );
    };
    expect((await r.call("POST", "/ether/test", {})).body).toMatchObject({ ok: false });
    expect((await r.call("GET", "/ether/health")).body).toMatchObject({
      status: "attention",
      reason: expect.stringContaining("also set up as an indexer"),
    });
  });
});
