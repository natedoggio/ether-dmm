// 1.3.1 against 1.3.0 as released (b7cf9f6's src/, extracted into build/ and
// loaded side by side), on scripted DMM sequences. 1.3.1 changes one thing:
// on an Ether that sends hostApiVersion 2, where 1.3.0's season lookup ends
// in a failure that may pass after its first page (its 503), the streams of
// the intact pages this call read before the first gap are answered with
// "incomplete": true. The invariants (letters as in dmm-131s/NOTES.md):
//   a. without the marker every lookup equals 1.3.0 (status, body, upstream URLs, request count);
//   b. with it, film, episode and season-0 lookups equal 1.3.0 and never carry the flag;
//   c. season lookups send the same requests as 1.3.0; a 1.3.0 200 is the identical 200, and a
//      1.3.0 error that will not pass is the identical error;
//   d. the flag appears only on a season 200 with the marker, at least one stream, where 1.3.0
//      answered a failure that may pass, and its streams are the pick over the prefix model;
//   e. the plugin's state between calls (season caches with their timestamps, KV, health) equals 1.3.0's;
//   f. the sequences behind the earlier holds behave as 1.3.0 outside the season flag;
//   g. the review reproductions of round 0 and a randomised property over
//      feeds with comments, CDATA, cuts and short pages.

import { beforeAll, describe, expect, test } from "bun:test";
import { hash, rig, streamsOf, xmlError, xmlFeed, xmlItem, xmlOk, type Rig, type Sent } from "./helpers.ts";
import { parseTorznab, type FeedItem } from "../src/torznab.ts";
import { strictCheck, strictPage } from "../src/strict.ts";
import { pageVerdict, prefix } from "../src/plugin.ts";
import { SEASON_MAX_ROWS, SeasonCache, SeasonPick, cacheable } from "../src/season.ts";
import { readFileSync } from "node:fs";
import { ADDON_TIMING, StreamSet, searchEnd } from "../src/feed.ts";
import { normalizeSettings } from "../src/config.ts";
import type { RawResponse } from "../src/sdk/types.ts";

const BASE = "b7cf9f6";
const SHOW = "tt0000002";
const MIN = 60_000;

let createOld: any;
let OldSeasonCache: any;
/** Every SeasonCache instance a run touched (both modules' classes are watched). */
let touched = new Set<any>();
/** Every put a run made, with the entry it left (1.3.1's verdict is checked against the page it came from). */
let stores: Array<{ cache: any; entry: any }> = [];

beforeAll(async () => {
  const root = new URL("..", import.meta.url).pathname;
  const dir = `${root}build/baseline-${BASE}`;
  const got = Bun.spawnSync(["sh", "-c", `mkdir -p "${dir}" && git -C "${root}" archive ${BASE} src packages | tar -x -C "${dir}"`]);
  if (got.exitCode !== 0) throw new Error(`cannot read ${BASE}: ${got.stderr}`);
  createOld = (await import(`${dir}/src/plugin.ts`)).createDmm;
  OldSeasonCache = (await import(`${dir}/src/season.ts`)).SeasonCache;
  for (const C of [SeasonCache, OldSeasonCache]) {
    for (const m of ["get", "put"]) {
      const orig = C.prototype[m];
      C.prototype[m] = function (this: any, ...args: unknown[]) {
        touched.add(this);
        const out = orig.apply(this, args);
        if (m === "put") stores.push({ cache: this, entry: this.pages.get(args[0]) });
        return out;
      };
    }
  }
});

// ---- DMM fixtures

type Row = { title: string; hash: string; cachedOn?: string };
type Reply = (s: Sent) => any;
const row = (title: string, n: number): Row => ({ title, hash: hash(n), cachedOn: "rd" });
const many = (n: number, from: number, eps = 10) =>
  Array.from({ length: n }, (_, i) => row(`Neutral.Show.S01E${String((i % eps) + 1).padStart(2, "0")}.R${i}-GRP`, from + i));
const films = (n: number, from: number, name = "Film") =>
  Array.from({ length: n }, (_, i) => row(`Neutral.${name}.2001.R${i}-GRP`, from + i));
const offsetOf = (s: Sent) => s.url.searchParams.get("offset");
const isEp = (s: Sent) => s.url.searchParams.has("ep");
const isMovie = (s: Sent) => s.url.searchParams.get("t") === "movie";
const imdbOf = (s: Sent) => s.url.searchParams.get("imdbid");
/** DMM paging `all` at the limit asked, with its total. */
const paged = (all: Row[]) => (s: Sent) => {
  const limit = Number(s.url.searchParams.get("limit"));
  const offset = Number(offsetOf(s) ?? 0);
  return xmlOk(xmlFeed(all.slice(offset, offset + limit).map(xmlItem), all.length, offset));
};
const bad502 = () => ({ status: 502, headers: {}, body: "" });
const r429 = () => ({ status: 429, headers: { "Retry-After": "30" }, body: xmlError("500", "Too many requests") });
const keyErr = () => xmlOk(xmlError("100", "Incorrect user credentials."));
const r400 = () => ({ status: 400, headers: {}, body: "" });
const r404 = () => ({ status: 404, headers: {}, body: "Not Found" });
const t201 = () => xmlOk(xmlError("201", "Incorrect parameter"));
const t900 = () => xmlOk(xmlError("900", "Internal error"));
const timeout = () => {
  throw Object.assign(new Error("slow"), { code: "timeout" });
};
const block = () => {
  throw new Error("plugins: permission denied: configured indexers must use the indexer host API (sources.resolve with kind nzb_request)");
};
const unreachable = () => {
  throw Object.assign(new Error("dial"), { code: "network" });
};
/** The answer with `keep` whole items, then cut off mid-item. */
const cutAfter = (body: string, keep: number) => body.split("</item>").slice(0, keep).join("</item>") + (keep > 0 ? "</item>" : "") + "<item><title>Neutral.Sh";
const cut = (base: Reply, keep = 12): Reply => (s) => {
  const res = base(s);
  return { ...res, body: cutAfter(String(res.body), keep) };
};
const epRows = (n = 99_901) => () => xmlOk(xmlFeed([xmlItem(row("Neutral.Show.S01E03.720p.WEB-OTHER", n))]));

// ---- calls

const deadline = (r: Rig, ms = 20_000) => ({ "X-Ether-Deadline": new Date(r.clock.t + ms).toISOString() });
type Kind = "season" | "episode" | "film" | "s0" | "s0season";
interface Step {
  kind?: Kind;
  run: (r: Rig) => Promise<RawResponse | void>;
}
const S: Step = {
  kind: "season",
  run: (r) => r.call("GET", `/stream/series/${encodeURIComponent(`${SHOW}:1:1`)}.json?season=1&imdbId=${SHOW}`, undefined, deadline(r)),
};
const E = (episode: number): Step => ({
  kind: "episode",
  run: (r) => r.call("GET", `/stream/series/${encodeURIComponent(`${SHOW}:1:${episode}`)}.json?season=1&episode=${episode}`, undefined, deadline(r)),
});
const M: Step = { kind: "film", run: (r) => r.call("GET", "/stream/movie/tt0000001.json", undefined, deadline(r)) };
const M2: Step = { kind: "film", run: (r) => r.call("GET", "/stream/movie/tt0000003.json", undefined, deadline(r)) };
const S0: Step = {
  kind: "s0",
  run: (r) => r.call("GET", `/stream/series/${encodeURIComponent(`${SHOW}:0:3`)}.json?season=0&episode=3`, undefined, deadline(r)),
};
/** A season search for season 0 (parseTarget refuses it: empty, as in 1.3.0). */
const S0season: Step = {
  kind: "s0season",
  run: (r) => r.call("GET", `/stream/series/${encodeURIComponent(`${SHOW}:0:1`)}.json?season=0&imdbId=${SHOW}`, undefined, deadline(r)),
};
const wait = (ms: number): Step => ({
  run: async (r) => {
    r.clock.t += ms;
  },
});
const act = (fn: () => void): Step => ({
  run: async () => {
    fn();
  },
});

interface Case {
  name: string;
  /** Builds the scripted DMM (fresh state per run) and the calls. */
  mk: (r: Rig) => { reply: Reply; steps: Step[] };
  settings?: Record<string, unknown>;
  /** Runs only with these settings (not the matrix). */
  only?: boolean;
}

/** A reply that fails `n` times at `pred`, then answers as `base`. */
const failing = (base: Reply, pred: (s: Sent) => boolean, bad: Reply, n = Infinity): Reply => {
  let left = n;
  return (s) => (pred(s) && left-- > 0 ? bad(s) : base(s));
};
const at = (o: string | null) => (s: Sent) => !isEp(s) && !isMovie(s) && offsetOf(s) === o;
const withEp = (base: Reply, ep: Reply): Reply => (s) => (isEp(s) ? ep(s) : base(s));
const film = (base: Reply, f: Reply): Reply => (s) => (isMovie(s) ? f(s) : base(s));
const season100 = (from: number): Reply => (s) => (offsetOf(s) ? xmlOk(xmlFeed([], 100, 100)) : xmlOk(xmlFeed(many(100, from).map(xmlItem), 100)));
const twoFilms = (): Reply => {
  const a = paged(films(150, 600_000));
  const b = paged(films(30, 610_000, "Other"));
  return (s) => (imdbOf(s) === "0000003" ? b(s) : a(s));
};

const cases: Case[] = [
  // Cold, whole, kept.
  { name: "whole season, then episodes, the season again and a film", mk: () => ({ reply: film(withEp(paged(many(349, 100_000)), epRows()), twoFilms()), steps: [S, E(3), E(4), S, M] }) },
  { name: "season of exactly 100 verified, then four episodes and a film", mk: () => ({ reply: film(withEp(season100(101_000), epRows()), twoFilms()), steps: [S, E(1), E(2), E(3), E(4), M] }) },
  { name: "season answered within its first page", mk: () => ({ reply: withEp(paged(many(40, 102_000)), epRows()), steps: [S, E(2), S] }) },
  // Later page failures that may pass.
  { name: "later page 502, retry still failing, then recovered", mk: () => {
      let broken = true;
      const all = paged(many(349, 103_000));
      return { reply: withEp((s) => (broken && at("200")(s) ? bad502() : all(s)), epRows()), steps: [S, E(3), S, act(() => (broken = false)), S, E(4)] };
    } },
  { name: "later page 429", mk: () => ({ reply: withEp(failing(paged(many(349, 104_000)), at("100"), r429), epRows()), steps: [S, S, E(3)] }) },
  { name: "later page timeout", mk: () => ({ reply: withEp(failing(paged(many(349, 105_000)), at("300"), timeout), epRows()), steps: [S, E(2)] }) },
  { name: "later page unreachable", mk: () => ({ reply: failing(paged(many(349, 105_500)), at("100"), unreachable), steps: [S, S] }) },
  { name: "later page Torznab 900", mk: () => ({ reply: failing(paged(many(349, 105_800)), at("200"), t900), steps: [S] }) },
  { name: "later page cut", mk: () => {
      const all = paged(many(349, 106_000));
      return { reply: withEp((s) => (at("100")(s) ? cut(all)(s) : all(s)), epRows()), steps: [S, E(3), S] };
    } },
  { name: "later page cut with no whole item", mk: () => {
      const all = paged(many(250, 106_500));
      return { reply: (s) => (at("100")(s) ? cut(all, 0)(s) : all(s)), steps: [S] };
    } },
  { name: "later page fails after a first page of rows without a hash", mk: () => ({
      reply: (s) => (offsetOf(s) ? bad502() : xmlOk(xmlFeed(many(100, 106_800).map((x) => xmlItem(x).replace(/<torznab:attr name="infohash"[^>]*\/>/, "").replace(/<guid[^<]*<\/guid>/, "").replace(/<link>[^<]*<\/link>/, "").replace(/<enclosure[^>]*\/>/, "").replace(/<torznab:attr name="magneturl"[^>]*\/>/, "")), 150))),
      steps: [S],
    }) },
  { name: "first page fine, failing once at 100 then fine", mk: () => ({ reply: withEp(failing(paged(many(201, 107_000)), at("100"), bad502, 1), epRows()), steps: [S, S, E(1), E(2)] }) },
  // Later page failures that will not pass.
  { name: "later page key", mk: () => ({ reply: film(withEp(failing(paged(many(349, 108_000)), at("100"), keyErr), epRows()), twoFilms()), steps: [S, S, E(3), M] }) },
  { name: "later page Ether block", mk: () => ({ reply: failing(paged(many(349, 108_500)), at("100"), block), steps: [S, S] }) },
  { name: "later page 400", mk: () => ({ reply: failing(paged(many(349, 109_000)), at("200"), r400), steps: [S] }) },
  { name: "later page Torznab 201", mk: () => ({ reply: failing(paged(many(349, 109_200)), at("200"), t201), steps: [S] }) },
  { name: "later page 502 then 404 on the retry", mk: () => {
      let n = 0;
      return { reply: (s) => (offsetOf(s) ? (n++ === 0 ? bad502() : r404()) : xmlOk(xmlFeed(many(100, 109_500).map(xmlItem), 150))), steps: [S, S] };
    } },
  { name: "mixed wave: 502 and a refused key", mk: () => ({ reply: failing(failing(paged(many(349, 110_000)), at("100"), bad502), at("200"), keyErr), steps: [S] }) },
  { name: "mixed wave: 502 and Ether's block", mk: () => ({ reply: failing(failing(paged(many(349, 110_200)), at("100"), bad502), at("300"), block), steps: [S] }) },
  { name: "mixed wave: 502 and a 400", mk: () => ({ reply: failing(failing(paged(many(349, 110_400)), at("100"), bad502), at("200"), r400), steps: [S] }) },
  { name: "mixed wave: 502 and a 404", mk: () => ({ reply: failing(failing(paged(many(349, 110_600)), at("100"), bad502), at("200"), r404), steps: [S] }) },
  { name: "mixed wave: 400 then 502", mk: () => ({ reply: failing(failing(paged(many(349, 110_800)), at("100"), r400), at("200"), bad502), steps: [S] }) },
  { name: "pool other than 1 from the second page on", mk: (r) => {
      const all = paged(many(349, 111_000));
      return { reply: (s) => {
        if (!offsetOf(s)) r.host.state.limits = { ...r.host.state.limits, poolSize: 2 };
        return all(s);
      }, steps: [S] };
    } },
  // Budget, reserve, deadline.
  { name: "reserve too small after page one", settings: { feedPerMinute: 7 }, only: true, mk: () => ({ reply: withEp(paged(many(349, 112_000)), epRows()), steps: [S, E(3), S, wait(MIN), S] }) },
  { name: "first page takes the time", mk: (r) => {
      const all = paged(many(349, 113_000));
      return { reply: (s) => {
        if (!offsetOf(s)) r.clock.t += 18_000;
        return all(s);
      }, steps: [S] };
    } },
  { name: "one feed request a minute", settings: { feedPerMinute: 1 }, only: true, mk: () => ({ reply: film(withEp(paged(many(349, 114_000)), epRows()), twoFilms()), steps: [S, E(3), E(4), M, wait(MIN), S] }) },
  { name: "budget spent by films, then a season", mk: () => ({ reply: film(paged(many(349, 115_000)), twoFilms()), steps: [M, M2, S, M, S] }) },
  // First page failures (no rows: 1.3.0 everywhere).
  { name: "first page 502", mk: () => ({ reply: film(bad502, bad502), steps: [S, E(3), M, S0] }) },
  { name: "first page 429", mk: () => ({ reply: r429, steps: [S, M] }) },
  { name: "first page cut", mk: () => ({ reply: cut(paged(many(349, 116_000))), steps: [S, S] }) },
  { name: "first page key", mk: () => ({ reply: keyErr, steps: [S, E(3), M] }) },
  { name: "season DMM does not know", mk: () => ({ reply: r404, steps: [S, E(1)] }) },
  // Shifted lists between calls.
  { name: "shifted: a release inserted at 100 after offset 100 failed", mk: () => {
      const list = many(201, 117_000);
      let fail = true;
      return { reply: (s) => (fail && at("100")(s) ? bad502() : paged(list)(s)), steps: [S, wait(2 * MIN), act(() => {
        fail = false;
        list.splice(100, 0, row("Neutral.Show.S01E04.NEW-GRP", 117_900));
      }), S, E(4)] };
    } },
  { name: "shifted: inserted at 150 after offset 200 failed", mk: () => {
      const list = many(349, 118_000, 99);
      let fail = true;
      return { reply: (s) => (fail && at("200")(s) ? bad502() : paged(list)(s)), steps: [S, act(() => {
        fail = false;
        list.splice(150, 0, row("Neutral.Show.S01E98.NEW-GRP", 118_900));
      }), S] };
    } },
  { name: "shifted: a release deleted after offset 200 failed", mk: () => {
      const list = many(349, 119_000, 99);
      let fail = true;
      return { reply: (s) => (fail && at("200")(s) ? bad502() : paged(list)(s)), steps: [S, act(() => {
        fail = false;
        list.splice(120, 1);
      }), S] };
    } },
  // Episode and film holds of rounds 1-4 and 5.
  { name: "R1: episode request fails, season page holds one pack (total 1), retried", mk: () => {
      const pack = () => xmlOk(xmlFeed([xmlItem(row("Neutral.Show.S01.1080p.PACK-GRP", 120_000))], 1));
      return { reply: withEp(pack, failing(epRows(120_001), () => true, bad502, 1)), steps: [E(3), E(3), E(4)] };
    } },
  { name: "R1: full page total 100, wave fails, then an episode", mk: () => ({ reply: withEp(failing(season100(120_100), (s) => offsetOf(s) === "100", bad502), epRows()), steps: [S, E(3)] }) },
  { name: "R3: film cap 200, page two 502, immediate retry", mk: () => ({ reply: failing(paged(films(150, 121_000)), (s) => offsetOf(s) === "100", bad502), steps: [M, M] }) },
  { name: "R3: two direct episode plays on an exactly-100 season, then a film", mk: () => ({ reply: film(withEp(season100(121_500), epRows()), twoFilms()), steps: [E(1), E(2), M] }) },
  { name: "R4: film page two fails once, reopen, next film", mk: () => ({ reply: twoFilmsFailingOnce(), steps: [M, M, M2] }) },
  { name: "R4: 100-row season, offset 100 fails once then reads empty, four episodes, a film", mk: () => {
      let fails = 1;
      return { reply: film(withEp((s) => (offsetOf(s) ? (fails-- > 0 ? bad502() : xmlOk(xmlFeed([], 100, 100))) : xmlOk(xmlFeed(many(100, 122_000).map(xmlItem), 100))), epRows()), twoFilms()), steps: [S, E(1), E(2), E(3), E(4), M, S] };
    } },
  { name: "R5: episode ok and season 502, then both 502 at minutes 4 and 6", mk: () => {
      let broken = false;
      return { reply: withEp(failing(paged(many(100, 123_000)), () => true, bad502), (s) => (broken ? bad502() : epRows(123_500)())), steps: [E(3), wait(4 * MIN), act(() => (broken = true)), E(3), wait(2 * MIN), E(3)] };
    } },
  { name: "R5: episode ok and season 502, then episode 404 and season 502", mk: () => {
      let gone = false;
      return { reply: withEp(failing(paged(many(100, 124_000)), () => true, bad502), (s) => (gone ? r404() : epRows(124_500)())), steps: [E(3), act(() => (gone = true)), E(3)] };
    } },
  { name: "R5: season 502 at offset 100 every time, reopened at minutes 4 and 8", mk: () => ({ reply: withEp(failing(paged(many(349, 125_000)), at("100"), bad502), epRows()), steps: [S, wait(4 * MIN), S, wait(4 * MIN), S, E(1)] }) },
  { name: "flagged season, then episodes and a film of the same show", mk: () => ({ reply: film(withEp(failing(paged(many(349, 126_000)), at("200"), bad502), epRows()), twoFilms()), steps: [S, E(1), E(2), S0, S0season, M, S] }) },
  { name: "season kept 5 minutes, not refreshed by reads", mk: () => ({ reply: withEp(paged(many(349, 127_000)), epRows()), steps: [S, wait(4 * MIN), S, E(2), wait(MIN + 1), S, E(2)] }) },
  { name: "films: two pages, second cut, misses, specials", mk: () => ({
      reply: (s) => (isMovie(s) ? (offsetOf(s) === "100" ? cut(paged(films(150, 128_000)), 10)(s) : paged(films(150, 128_000))(s)) : xmlOk(xmlFeed([xmlItem(row("Neutral.Show.S00E03.1080p-GRP", 128_900))]))),
      steps: [M, S0, S0season, M],
    }) },
  { name: "film miss", mk: () => ({ reply: () => xmlOk(xmlError("300", "No such item.")), steps: [M, S0] }) },
];

function twoFilmsFailingOnce(): Reply {
  const a = paged(films(150, 121_800));
  const b = paged(films(30, 121_900, "Other"));
  let fails = 1;
  return (s) => (imdbOf(s) === "0000003" ? b(s) : offsetOf(s) === "100" && fails-- > 0 ? bad502() : a(s));
}

const MATRIX: Array<Record<string, unknown>> = [{}, { feedPerMinute: 2, resultCap: 200 }, { feedPerMinute: 3, resultCap: 200 }];

// ---- running a sequence

interface Logged {
  s: Sent;
  res?: any;
  err?: unknown;
}
interface CallOut {
  kind: Kind;
  status: number;
  body: any;
  urls: string[];
  log: Logged[];
  /** The clock when the call was made. */
  at: number;
  /** 1.3.1: the kept first page a flagged answer may start from when the call began (its kept answer judged full, not expired). */
  keptOk?: { rows: FeedItem[]; total?: number   /** The clock when the call answered, and the host's log lines so far (round 5: equal to 1.3.0's after every call). */
  end?: number;
  hostLogs?: number;
};
}
interface RunOut {
  calls: CallOut[];
  state: unknown;
}

function cacheSnapshot(): string[] {
  const out: string[] = [];
  for (const c of touched) {
    const pages = [...(c.pages as Map<string, any>)].map(([k, p]) => [k, p.rows.map((x: FeedItem) => x.infoHash ?? x.title), p.total, p.limit, p.raw, p.at]);
    if (pages.length > 0) out.push(JSON.stringify(pages));
  }
  return out.sort();
}

/** The body of the answer 1.3.1 keeps with a first page a marked call stored. */
const firstBody = (a: any): string | undefined => (a && "res" in a ? (a.res.body ?? "") : undefined);

/** Whether a kept first page may start a flagged answer: the page verdict says "full" at offset 0. */
function verdictOf(body: string | undefined, limit: number): boolean {
  return pageVerdict(body, 0, limit, SHOW).kind === "full";
}

/** The first page this call read (a season lookup's offset 0 or an episode lookup's season page), if any. */
const firstPageLog = (log: Logged[]) => log.find((l) => !isEp(l.s) && !isMovie(l.s) && offsetOf(l.s) === null && l.s.url.searchParams.get("season") === "1" && l.res !== undefined);

async function runCase(c: Case, settings: Record<string, unknown>, version: "1.3.0" | "1.3.1", hostApi: number | null): Promise<RunOut> {
  touched = new Set();
  stores = [];
  const r = rig({ version, settings, hostApi, ...(version === "1.3.0" ? { create: createOld } : {}) });
  const { reply, steps } = c.mk(r);
  const log: Logged[] = [];
  r.reply = (s) => {
    try {
      const res = reply(s);
      log.push({ s, res });
      return res;
    } catch (err) {
      log.push({ s, err });
      throw err;
    }
  };
  const calls: CallOut[] = [];
  for (const step of steps) {
    const from = r.sent.length;
    const logFrom = log.length;
    const t = r.clock.t;
    const storesFrom = stores.length;
    let keptOk: { rows: FeedItem[]; total?: number } | undefined;
    for (const cache of touched) {
      for (const p of (cache.pages as Map<string, any>).values()) if (p.first !== undefined && verdictOf(firstBody(p.first), p.limit) && t >= p.at && t - p.at < 5 * MIN) keptOk = { rows: p.rows, total: p.total };
    }
    const res = await step.run(r);
    // The verdict: written only by a marked 1.3.1 call, exactly the strict verdict of the page it stored; never otherwise.
    const first = firstPageLog(log.slice(logFrom));
    const marked = version === "1.3.1" && r.hostApi !== undefined && r.hostApi >= 2;
    const withVerdict = stores.slice(storesFrom).filter((st) => "first" in st.entry);
    if (!marked) expect([c.name, withVerdict.length]).toEqual([c.name, 0]);
    else {
      // Exactly the first page a marked call kept carries it (whole seasons and other pages never do).
      const feed = first && first.res.status === 200 ? parseTorznab(String(first.res.body)) : undefined;
      const kept = feed !== undefined && !feed.errorCode && !feed.notFeed && cacheable(feed) && feed.wellFormed === true;
      expect([c.name, withVerdict.length]).toEqual([c.name, kept ? 1 : 0]);
      // It keeps the host's answer for that page as it was (nothing judged at the put).
      for (const st of withVerdict) expect([c.name, firstBody(st.entry.first)]).toEqual([c.name, String(first!.res.body)]);
    }
    if (step.kind && res) {
      calls.push({ kind: step.kind, status: res.status, body: res.body, urls: r.sent.slice(from).map((x) => x.url.toString()), log: log.slice(logFrom), at: t, end: r.clock.t, hostLogs: r.host.state.logs.length, ...(keptOk ? { keptOk } : {}) });
      r.clock.t += 1_000;
    }
  }
  const caches = cacheSnapshot();
  const kv = [...r.host.state.kv].sort();
  const health = (await r.call("GET", "/ether/health")).body;
  return { calls, state: { caches, kv, health } };
}

const hashes = (body: any): string[] => (body?.streams ?? []).map((x: any) => x.infoHash);

/** How a recorded DMM answer reads: ok (a whole feed), cut, passing (may pass) or lasting. */
function classify(l: Logged): "ok" | "cut" | "passing" | "lasting" {
  if (l.err !== undefined) {
    const msg = String((l.err as any)?.message ?? "");
    return /configured indexer/i.test(msg) ? "lasting" : "passing";
  }
  const st = l.res.status as number;
  if (st === 429 || st >= 500) return "passing";
  if (st !== 200) return "lasting";
  const body = String(l.res.body ?? "");
  const code = /<error\b[^>]*code="(\d+)"/.exec(body)?.[1];
  if (code !== undefined) return code === "900" ? "passing" : "lasting";
  return parseTorznab(body).wellFormed === true ? "ok" : "cut";
}

/**
 * The flag's oracle (d) for the matrix's fixtures (plain items, cut pages):
 * pages of this call by offset from 0 (none when the call sent no first
 * page or its first page was cut: 1.3.1 then never flags); a whole page gives its rows when it is full
 * (raw items >= the limit asked) or the last by the highest total so far
 * (and ends there); a cut page (round 4) or anything else ends before it.
 */
function expectedPrefix(call: CallOut, settings: Record<string, unknown>): Array<Record<string, unknown>> {
  const seasonLogs = call.log.filter((l) => !isEp(l.s) && !isMovie(l.s));
  const byOffset = new Map(seasonLogs.map((l) => [Number(offsetOf(l.s) ?? 0), l]));
  const rows: FeedItem[] = [];
  let at = 0;
  let total = 0;
  // A kept first page counts when its kept answer is judged full (checked against its page in runCase) for offset 0.
  if (!byOffset.has(0) && call.keptOk) {
    rows.push(...call.keptOk.rows);
    total = call.keptOk.total ?? 0;
    at = 100;
    byOffset.set(0, undefined as any);
  }
  // A first page cut off is 1.3.0's interrupted lookup (never flagged). Then by the page rules: the same total
  // on every page; full = a whole page of `limit` not past the total; last = fewer, ending at the total.
  if (at === 100 || (byOffset.has(0) && classify(byOffset.get(0)!) === "ok")) {
    for (;;) {
      const l = byOffset.get(at);
      if (!l) break;
      const k = classify(l);
      if (k !== "ok") break;
      const body = String(l.res.body);
      const items = parseTorznab(body).items;
      const raw = (body.match(/<\/item>/g) ?? []).length;
      const limit = Number(l.s.url.searchParams.get("limit"));
      const t = Number(/total="(\d+)"/.exec(body)?.[1] ?? -1);
      if (at > 0 && t !== total) break;
      total = t;
      if (raw === limit && at + limit <= total) {
        rows.push(...items);
        at += limit;
        continue;
      }
      if (raw < limit && at + raw === total) rows.push(...items);
      break;
    }
  }
  return pick(rows, settings);
}

function pick(rows: FeedItem[], settings: Record<string, unknown>): Array<Record<string, unknown>> {
  const s = normalizeSettings(settings);
  const set = new StreamSet(SEASON_MAX_ROWS, s.services);
  new SeasonPick(set, 1, s.resultCap).add(rows);
  return set.streams() as unknown as Array<Record<string, unknown>>;
}

const label = (settings: Record<string, unknown>) => (Object.keys(settings).length ? JSON.stringify(settings) : "defaults");
const runs: Array<[Case, Record<string, unknown>]> = cases.flatMap((c) => (c.only ? [[c, c.settings!] as [Case, Record<string, unknown>]] : MATRIX.map((m) => [c, { ...m, ...(c.settings ?? {}) }] as [Case, Record<string, unknown>])));

describe("a. without hostApiVersion: every lookup equals 1.3.0 (status, body, upstream URLs and count, state)", () => {
  for (const [c, settings] of runs) {
    test(`${c.name} [${label(settings)}]`, async () => {
      const old = await runCase(c, settings, "1.3.0", null);
      const now = await runCase(c, settings, "1.3.1", null);
      const strip = (o: RunOut) => ({ calls: o.calls.map(({ status, body, urls }) => ({ status, body, urls })), state: o.state });
      expect(strip(now)).toEqual(strip(old));
    });
  }
});

/** Counts per invariant over the matrix with the marker, so a test that asserts nothing fails. */
const seen = { flagged: 0, seasonErrorsKept: 0, nonSeason: 0, seasonEqual200: 0, fixturePages: 0 };

describe("b-e. with hostApiVersion 2: films, episodes and season 0 equal 1.3.0; seasons dominate; the flag is sound; state equals 1.3.0's", () => {
  for (const [c, settings] of runs) {
    test(`${c.name} [${label(settings)}]`, async () => {
      const old = await runCase(c, settings, "1.3.0", null);
      const now = await runCase(c, settings, "1.3.1", 2);
      expect(now.calls.length).toBe(old.calls.length);
      for (let i = 0; i < old.calls.length; i++) {
        const [a, b] = [old.calls[i], now.calls[i]];
        expect(b.kind).toBe(a.kind);
        // c: the same upstream requests (so never more), in every lookup.
        expect(b.urls).toEqual(a.urls);
        if (a.kind !== "season") {
          // b: identical, never flagged.
          expect([b.status, b.body]).toEqual([a.status, a.body]);
          expect(b.body?.incomplete).toBeUndefined();
          seen.nonSeason++;
        } else if (a.status === 200) {
          // c: a 1.3.0 200 is the identical 200.
          expect([b.status, b.body]).toEqual([a.status, a.body]);
          seen.seasonEqual200++;
        } else if (b.status === 200) {
          // c + d: a 1.3.0 error became a flagged answer with streams, after a stop that may pass only.
          expect(b.body.incomplete).toBe(true);
          expect(hashes(b.body).length).toBeGreaterThan(0);
          const kinds = b.log.filter((l) => !isEp(l.s) && !isMovie(l.s)).map(classify);
          expect(kinds).not.toContain("lasting");
          const got = new Set(hashes(b.body));
          expect(hashes(a.body).filter((h) => !got.has(h))).toEqual([]);
          expect(b.body.streams).toEqual(expectedPrefix(b, settings));
          seen.flagged++;
        } else {
          // Still an error: 1.3.0's, or, where 1.3.0's failure may pass and the same wave holds one that will
          // not, that one (a refused key or Ether's block first). No flag where the model has a stream, unless
          // such a failure answered.
          expect(b.body?.incomplete).toBeUndefined();
          const lasting = b.log.map(classify).includes("lasting");
          if (b.status !== a.status || b.body?.error?.code !== a.body?.error?.code) {
            expect(["auth", "invalid_settings"]).toContain(b.body?.error?.code);
            expect(lasting).toBe(true);
          }
          if (!lasting && a.status === 503) expect(expectedPrefix(b, settings)).toEqual([]);
          seen.seasonErrorsKept++;
        }
        if (b.body?.incomplete !== undefined) expect([b.kind, b.status]).toEqual(["season", 200]); // d
        // The whitelist takes the real thing: every whole season page in the fixtures' (live) layout passes.
        for (const l of b.log) {
          if (isEp(l.s) || isMovie(l.s) || classify(l) !== "ok") continue;
          const o = Number(offsetOf(l.s) ?? 0);
          expect([c.name, o, pageVerdict(String(l.res.body), o, Number(l.s.url.searchParams.get("limit"))).kind]).not.toEqual([c.name, o, "bad"]);
          seen.fixturePages++;
        }
      }
      // e: the state between calls equals 1.3.0's (caches with timestamps, KV, health).
      expect(now.state).toEqual(old.state);
    });
  }
  test("the matrix exercised each branch", () => {
    console.log(`matrix tally: ${JSON.stringify(seen)}`);
    expect(seen.flagged).toBeGreaterThan(20);
    expect(seen.seasonErrorsKept).toBeGreaterThan(20);
    expect(seen.seasonEqual200).toBeGreaterThan(10);
    expect(seen.nonSeason).toBeGreaterThan(50);
    expect(seen.fixturePages).toBeGreaterThan(150);
  });
});

describe("explicit cases", () => {
  const one = async (reply: Reply, opts: { hostApi?: number | null; settings?: Record<string, unknown>; headers?: Record<string, string> } = {}) => {
    const r = rig({ version: "1.3.1", hostApi: opts.hostApi === undefined ? 2 : opts.hostApi, settings: opts.settings });
    r.reply = reply;
    const res = await r.call("GET", `/stream/series/${encodeURIComponent(`${SHOW}:1:1`)}.json?season=1&imdbId=${SHOW}`, undefined, { ...deadline(r), ...(opts.headers ?? {}) });
    return { r, res, code: (res.body as any)?.error?.code, flag: (res.body as any)?.incomplete, n: streamsOf(res).length };
  };

  test("precedence in one wave (5): key or block beats any other, a lasting failure beats one that may pass", async () => {
    const all = paged(many(449, 200_000));
    const wave = (bads: Record<string, Reply>): Reply => (s) => (!isEp(s) && offsetOf(s) && bads[offsetOf(s)!] ? bads[offsetOf(s)!](s) : all(s));
    const got = async (bads: Record<string, Reply>) => {
      const x = await one(wave(bads));
      return [x.res.status, x.code, x.flag];
    };
    expect(await got({ "100": bad502, "200": keyErr })).toEqual([502, "auth", undefined]);
    expect(await got({ "100": bad502, "300": block })).toEqual([502, "invalid_settings", undefined]);
    expect(await got({ "100": bad502, "200": block, "300": keyErr })).toEqual([502, "invalid_settings", undefined]); // equal rank: first by offset
    // 1.3.0's own failure will not pass: 1.3.0's answer, whatever else the wave holds.
    expect(await got({ "100": r400, "200": block, "300": keyErr })).toEqual([503, "upstream_unavailable", undefined]);
    expect(await got({ "100": r404, "400": keyErr })).toEqual([503, "upstream_unavailable", undefined]);
    expect(await got({ "100": bad502, "200": r400 })).toEqual([503, "upstream_unavailable", undefined]);
    expect(await got({ "100": timeout, "300": r404 })).toEqual([503, "upstream_unavailable", undefined]);
    expect(await got({ "200": bad502, "300": timeout })).toEqual([200, undefined, true]);
    // Without the marker: 1.3.0's first by offset.
    const old = await one(wave({ "100": bad502, "200": keyErr }), { hostApi: null });
    expect([old.res.status, old.code]).toEqual([503, "upstream_unavailable"]);
  });

  test("the flagged answer is the pick over the rows before the gap: page one only, nothing of a cut page or after (round 4)", async () => {
    const list = many(349, 210_000);
    const all = paged(list);
    const x = await one((s) => (offsetOf(s) === "100" ? cut(all, 7)(s) : all(s)));
    expect([x.res.status, x.flag]).toEqual([200, true]);
    expect(hashes(x.res.body).sort()).toEqual(list.slice(0, 100).map((r) => r.hash).sort());
  });

  test("the per-episode cap counts only rows before the gap", async () => {
    // Episode 2 has one row in 0-99 and rows in 200-299; cap 10 (the lowest): offset 100 lost, so rows from 200 on are not answered.
    const list = [...many(100, 220_000, 1), ...many(100, 220_200, 1), ...many(100, 220_400, 1)].map((r, i) => (i === 50 || i >= 200 ? { ...r, title: `Neutral.Show.S01E02.R${i}-GRP` } : r));
    const all = paged(list);
    const x = await one((s) => (offsetOf(s) === "100" ? bad502() : all(s)), { settings: { resultCap: 10 } });
    expect([x.flag, hashes(x.res.body).sort()]).toEqual([true, [...list.slice(0, 10), list[50]].map((r) => r.hash).sort()]);
  });

  test("hostApiVersion 1, a missing one, or a caller's own header: no flag, 1.3.0's 503", async () => {
    const reply = failing(paged(many(349, 230_000)), at("100"), bad502);
    for (const opts of [{ hostApi: 1 }, { hostApi: null }, { hostApi: null, headers: { "X-DMM-Host-API-Version": "2" } }]) {
      const x = await one(reply, opts);
      expect([x.res.status, x.code, x.flag]).toEqual([503, "upstream_unavailable", undefined]);
    }
    expect((await one(reply, { hostApi: 3 })).flag).toBe(true);
  });

  test("a flagged season is not kept whole: reopened, it is read again; a whole read is then kept", async () => {
    let broken = true;
    const all = paged(many(349, 240_000));
    const r = rig({ version: "1.3.1", hostApi: 2 });
    r.reply = (s) => (broken && offsetOf(s) === "300" ? bad502() : all(s));
    const S1 = () => r.call("GET", `/stream/series/${encodeURIComponent(`${SHOW}:1:1`)}.json?season=1&imdbId=${SHOW}`, undefined, deadline(r));
    expect((await S1()).body).toMatchObject({ incomplete: true });
    const n = r.sent.length;
    broken = false;
    const whole = await S1();
    // The first page is the kept one (1.3.0's seasons cache); offsets 100 to 300 are read again.
    expect([(whole.body as any).incomplete, streamsOf(whole).length, r.sent.slice(n).map(offsetOf)]).toEqual([undefined, 349, ["100", "200", "300"]]);
    const m = r.sent.length;
    await S1();
    expect(r.sent.length).toBe(m);
  });

  test("a kept first page with its verdict gives the same flagged answer on a reopen; its lifetime is five minutes from its read", async () => {
    const all = paged(many(349, 250_000));
    const r = rig({ version: "1.3.1", hostApi: 2 });
    r.reply = (s) => (offsetOf(s) === "100" ? bad502() : all(s));
    const S1 = () => r.call("GET", `/stream/series/${encodeURIComponent(`${SHOW}:1:1`)}.json?season=1&imdbId=${SHOW}`, undefined, deadline(r));
    const t0 = r.clock.t;
    const firstAnswer = (await S1()).body;
    expect(firstAnswer).toMatchObject({ incomplete: true });
    r.clock.t = t0 + 4 * MIN;
    expect((await S1()).body).toEqual(firstAnswer);
    r.clock.t = t0 + 5 * MIN;
    expect((await S1()).body).toMatchObject({ incomplete: true });
    // Page one read once at t0, kept until t0 + 5 min (not refreshed at 4 min): read again at 5 min.
    expect(r.sent.map(offsetOf)).toEqual([null, "100", "200", "300", "100", "200", "300", null, "100", "200", "300"]);
  });
});

// ---- g. round 0's reproductions and a randomised property

const OTHER = "Other.Show.S01E01.1080p.FAKE-GRP";
const otherHash = (n: number) => `${n.toString(16).padStart(8, "0")}`.repeat(4) + "0ff1ce00";
const feedOf = (rows: Row[], total: number, offset: number, edit: (items: string[]) => string[] = (x) => x) =>
  xmlOk(xmlFeed(edit(rows.map(xmlItem)), total, offset));
/** An item with a description holding `cdata`, at the start of the item or at its end. */
const withCdata = (item: string, cdata: string, where: "start" | "end" = "end") =>
  where === "start"
    ? item.replace(/^<item>/, `<item><description><![CDATA[${cdata}]]></description>`)
    : item.replace(/<\/item>$/, `<description><![CDATA[${cdata}]]></description></item>`);
const fakeItem = (n: number) => `<item><title>${OTHER}</title><torznab:attr name="infohash" value="${otherHash(n)}"/></item>`;
/** DMM serving `pages[offset]` for each season page, an empty page past them. */
const script = (pages: Record<number, Reply>, total: number): Reply => (s) => {
  const o = Number(offsetOf(s) ?? 0);
  return pages[o] ? pages[o](s) : xmlOk(xmlFeed([], total, o));
};
const seasonCase = (name: string, reply: () => Reply, steps: Step[] = [S]): Case => ({ name, mk: () => ({ reply: reply(), steps }) });

/** 1.3.0 as released, and 1.3.1 with and without the marker, on one case: same requests and state everywhere. */
async function sideBySide(c: Case, settings: Record<string, unknown> = {}) {
  const old = await runCase(c, settings, "1.3.0", null);
  const now = await runCase(c, settings, "1.3.1", 2);
  const plain = await runCase(c, settings, "1.3.1", null);
  const strip = (o: RunOut) => ({ calls: o.calls.map(({ status, body, urls }) => ({ status, body, urls })), state: o.state });
  expect(strip(plain)).toEqual(strip(old));
  expect(now.calls.map((x) => x.urls)).toEqual(old.calls.map((x) => x.urls));
  expect(now.state).toEqual(old.state);
  return { old: old.calls, now: now.calls };
}
const truthOf = (...lists: Row[][]) => new Set(lists.flat().map((r) => r.hash));
const asItems = (rows: Row[]): FeedItem[] => rows.map((r) => ({ title: r.title, infoHash: r.hash, size: 0, cachedOn: r.cachedOn }));
const err503 = (c: CallOut) => [c.status, c.body?.error?.code, c.body?.incomplete];

describe("g. round 0 reproductions: nothing after the first gap, and the XML read strictly for the flag", () => {
  test("reviewA: 301 advertised, offsets 100 and 200 one row each, 300 a 502: page one only", async () => {
    const list = many(100, 300_000);
    const r100 = many(1, 300_100);
    const r200 = many(1, 300_200);
    const { old, now } = await sideBySide(seasonCase("reviewA 301", () => script({ 0: () => feedOf(list, 301, 0), 100: () => feedOf(r100, 301, 100), 200: () => feedOf(r200, 301, 200), 300: bad502 }, 301)));
    expect(err503(old[0])).toEqual([503, "upstream_unavailable", undefined]);
    expect(now[0].urls.map((u) => new URL(u).searchParams.get("offset"))).toEqual([null, "100", "200", "300"]);
    expect([now[0].status, now[0].body.incomplete]).toEqual([200, true]);
    expect(now[0].body.streams).toEqual(pick(asItems(list), {}));
  });

  test("reviewB: offsets 100/1 row, 200/10 rows, 300 a 502: page one only (the one-row page is short)", async () => {
    const list = many(100, 301_000);
    const { old, now } = await sideBySide(seasonCase("reviewB 100/1/10", () => script({ 0: () => feedOf(list, 400, 0), 100: () => feedOf(many(1, 301_100), 400, 100), 200: () => feedOf(many(10, 301_200), 400, 200), 300: bad502 }, 400)));
    expect(err503(old[0])).toEqual([503, "upstream_unavailable", undefined]);
    expect([now[0].status, now[0].body.incomplete]).toEqual([200, true]);
    expect(now[0].body.streams).toEqual(pick(asItems(list), {}));
  });

  test("review A/B: a comment with <item> on a complete final page: out of DMM's shape, a gap: page one only, flagged", async () => {
    const list = many(101, 302_000);
    const reply = () => script({ 0: () => feedOf(list.slice(0, 100), 101, 0), 100: () => feedOf(list.slice(100), 101, 100, (it) => [`<!-- an <item> quoted -->`, ...it]) }, 101);
    const { old, now } = await sideBySide(seasonCase("comment item", reply, [S, S]));
    // 1.3.0 counts the <item> in the comment and reads the page as cut.
    expect(err503(old[0])).toEqual([503, "upstream_unavailable", undefined]);
    expect([now[0].status, now[0].body.incomplete]).toEqual([200, true]);
    expect(now[0].body.streams).toEqual(pick(asItems(list.slice(0, 100)), {}));
    // The second call reads the later page again (same URLs as 1.3.0, checked above) and starts from the kept
    // first page (judged full): the same flagged answer.
    expect([now[1].urls.length, now[1].body]).toEqual([1, now[0].body]);
  });

  test("review A/B: a page cut inside a CDATA that quotes another show's item: out of shape before the cut, page one only", async () => {
    const list = many(349, 303_000);
    const truth = truthOf(list);
    const page100 = () => {
      const items = list.slice(100, 200).map(xmlItem);
      const body = xmlFeed(items, 349, 100);
      const at = body.indexOf(items[12]);
      const cutItem = withCdata(items[12], `see ${fakeItem(1)} and more`, "end");
      return xmlOk(body.slice(0, at) + cutItem.slice(0, cutItem.indexOf("and more")));
    };
    const { old, now } = await sideBySide(seasonCase("cdata cut", () => script({ 0: () => feedOf(list.slice(0, 100), 349, 0), 100: page100, 200: () => feedOf(list.slice(200, 300), 349, 200), 300: () => feedOf(list.slice(300), 349, 300) }, 349)));
    expect(err503(old[0])).toEqual([503, "upstream_unavailable", undefined]);
    expect([now[0].status, now[0].body.incomplete]).toEqual([200, true]);
    expect(hashes(now[0].body).every((h) => truth.has(h))).toBe(true);
    expect(now[0].body.streams).toEqual(pick(asItems(list.slice(0, 100)), {}));
  });

  test("reviewC P1: an unclosed row followed by closed rows: nothing from that page", async () => {
    const list = many(349, 304_000);
    const p100 = () => feedOf(list.slice(100, 200), 349, 100, (it) => [it[0].replace(/<\/item>$/, ""), ...it.slice(1)]);
    const { old, now } = await sideBySide(seasonCase("unclosed then closed", () => script({ 0: () => feedOf(list.slice(0, 100), 349, 0), 100: p100, 200: () => feedOf(list.slice(200, 300), 349, 200), 300: bad502 }, 349)));
    expect(err503(old[0])).toEqual([503, "upstream_unavailable", undefined]);
    expect([now[0].status, now[0].body.incomplete]).toEqual([200, true]);
    expect(now[0].body.streams).toEqual(pick(asItems(list.slice(0, 100)), {}));
  });

  test("reviewC P2: a CDATA with <item> in a complete 150-row season: out of DMM's shape, a gap: page one only, flagged", async () => {
    const list = many(150, 305_000);
    const reply = () => script({ 0: () => feedOf(list.slice(0, 100), 150, 0), 100: () => feedOf(list.slice(100), 150, 100, (it) => it.map((x, i) => (i === 5 ? withCdata(x, "a <item> b") : x))) }, 150);
    const { old, now } = await sideBySide(seasonCase("cdata item", reply, [S, S]));
    expect(err503(old[0])).toEqual([503, "upstream_unavailable", undefined]);
    expect([now[0].status, now[0].body.incomplete]).toEqual([200, true]);
    expect(now[0].body.streams).toEqual(pick(asItems(list.slice(0, 100)), {}));
    // Not kept whole: the second call reads the later page again (same URLs as 1.3.0, checked above) and
    // starts from the kept first page (judged full): the same flagged answer.
    expect([now[1].urls.length, now[1].body]).toEqual([1, now[0].body]);
  });

  test("reviewC P2: an unclosed row plus a CDATA </item> later: 1.3.0 reads it whole (its own misreading), 1.3.1 gives the identical answer and keeps it as 1.3.0 does", async () => {
    const list = many(150, 306_000);
    const reply = () => script({ 0: () => feedOf(list.slice(0, 100), 150, 0), 100: () => feedOf(list.slice(100), 150, 100, (it) => it.map((x, i) => (i === 0 ? x.replace(/<\/item>$/, "") : i === 5 ? withCdata(x, "a </item> b") : x))) }, 150);
    const { old, now } = await sideBySide(seasonCase("unclosed plus cdata close", reply, [S, S]));
    expect(old[0].status).toBe(200);
    expect(now.map((c) => [c.status, c.body])).toEqual(old.map((c) => [c.status, c.body]));
    expect(now[1].urls).toEqual([]); // kept whole, as 1.3.0
  });

  test("reviewA: a film item whose CDATA quotes </item> and an example infohash answers 1.3.0's hash, with and without the marker", async () => {
    const a = hash(307_001);
    const item = withCdata(xmlItem({ title: "Neutral.Film.2001.1080p-GRP", hash: a }), `example: </item><torznab:attr name="infohash" value="${otherHash(2)}"/>`);
    const { old, now } = await sideBySide({ name: "film cdata", mk: () => ({ reply: () => xmlOk(xmlFeed([item])), steps: [M] }) });
    expect(now.map((c) => [c.status, c.body])).toEqual(old.map((c) => [c.status, c.body]));
    expect(hashes(now[0].body)).toEqual([a]);
  });

  test("reviewB: a first page of 99 rows and a comment holding <item></item> pages on as 1.3.0 does, with and without the marker", async () => {
    const list = many(99, 308_000);
    const reply = () => script({ 0: () => feedOf(list, 99, 0, (it) => [...it.slice(0, 50), `<!-- <item></item> -->`, ...it.slice(50)]) }, 99);
    const { old, now } = await sideBySide(seasonCase("first page comment", reply, [S, E(3)]));
    expect(old[0].urls.map((u) => new URL(u).searchParams.get("offset"))).toEqual([null, "100"]);
    expect(now.map((c) => [c.status, c.body])).toEqual(old.map((c) => [c.status, c.body]));
  });
});

/** mulberry32: a small seeded generator, so a failing draw can be replayed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface TruthPage {
  /** The rows DMM really holds on this page (after a short page drops some). */
  rows: Row[];
  /** What the generator did to it: none (a clean page in DMM's shape), cut, short, a failure, or an injected fault. */
  kind: string;
  /** For a cut page with nothing else injected: the rows whose items closed before the cut. */
  tail?: Row[];
}

/** Faults that leave a page out of DMM's shape or out of step with the season (each makes the page a gap). */
const FAULTS = [
  "comment", "comment-dashes", "cdata-open", "cdata-close", "cdata-fake", "foreign-wrap", "foreign-fake", "item-in-item",
  "item-in-other", "doctype", "entity", "stray-cdata-end", "second-response", "response-in-item", "response-in-comment",
  "total-change", "wrong-offset", "dup-hash", "unclosed",
];

/**
 * One random season: rows, the page bodies DMM serves and the generator's
 * own account of each page (TruthPage), never read back from a parser.
 */
function drawSeason(seed: number) {
  const rnd = rng(seed);
  const int = (n: number) => Math.floor(rnd() * n);
  const n = 101 + int(399);
  const list = many(n, 400_000 + seed * 1000, 1 + int(20));
  const total = n;
  const pages: Record<number, Reply> = {};
  const truth: TruthPage[] = [];
  const faults: string[] = [];
  for (let o = 0; o < Math.min(n, SEASON_MAX_ROWS); o += 100) {
    let rows = list.slice(o, o + 100);
    const f = rnd();
    let kind = f < 0.35 ? "none" : f < 0.43 ? "cut" : f < 0.5 ? "short" : f < 0.55 ? "502" : f < 0.59 ? "timeout" : f < 0.62 ? "400" : FAULTS[int(FAULTS.length)];
    if (kind === "total-change" && o === 0) kind = "comment";
    const kinds = [kind];
    if (FAULTS.includes(kind) && rnd() < 0.25) {
      const k2 = FAULTS[int(FAULTS.length)];
      if (!(k2 === "total-change" && o === 0)) kinds.push(k2);
    }
    faults.push(kinds.join("+"));
    if (kind === "502" || kind === "timeout" || kind === "400") {
      pages[o] = kind === "502" ? bad502 : kind === "timeout" ? timeout : r400;
      truth.push({ rows, kind });
      continue;
    }
    if (kind === "short") rows = rows.slice(0, rows.length - 1 - int(Math.min(50, rows.length)));
    const segs: Array<{ xml: string; row?: number }> = rows.map((r, i) => ({ xml: xmlItem(r), row: i }));
    let hdTotal = total;
    let hdOffset = o;
    let doctype = false;
    const item = () => segs.findIndex((x) => x.row === int(rows.length));
    const anyItem = () => {
      let k = -1;
      while (k < 0) k = item();
      return k;
    };
    const into = (k: number, xml: string) => (segs[k].xml = segs[k].xml.replace(/<\/item>$/, `${xml}</item>`));
    const where = () => (rnd() < 0.5 ? "start" : "end");
    const at = () => int(segs.length + 1);
    for (const k of kinds) {
      if (!FAULTS.includes(k)) continue;
      if (k === "comment") segs.splice(at(), 0, { xml: `<!-- note -->` });
      else if (k === "comment-dashes") segs.splice(at(), 0, { xml: `<!-- a -- b -->` });
      else if (k === "cdata-open") { const i = anyItem(); segs[i].xml = withCdata(segs[i].xml, "a <item> b", where()); }
      else if (k === "cdata-close") { const i = anyItem(); segs[i].xml = withCdata(segs[i].xml, `x </item><torznab:attr name="infohash" value="${otherHash(seed)}"/>`, where()); }
      else if (k === "cdata-fake") { const i = anyItem(); segs[i].xml = withCdata(segs[i].xml, `quote ${fakeItem(seed)}`, where()); }
      else if (k === "foreign-wrap") { const i = anyItem(); segs[i].xml = `<catalog xmlns="urn:example:catalog">${segs[i].xml}</catalog>`; }
      else if (k === "foreign-fake") segs.splice(at(), 0, { xml: `<catalog xmlns="urn:example:catalog">${fakeItem(seed)}</catalog>` });
      else if (k === "item-in-item") into(anyItem(), fakeItem(seed));
      else if (k === "item-in-other") segs.splice(at(), 0, { xml: `<extra>${fakeItem(seed)}</extra>` });
      else if (k === "doctype") doctype = true;
      else if (k === "entity") { const i = anyItem(); segs[i].xml = segs[i].xml.replace("</title>", "&nbsp;</title>"); }
      else if (k === "stray-cdata-end") { const i = anyItem(); segs[i].xml = segs[i].xml.replace("</title>", "]]></title>"); }
      else if (k === "second-response") segs.splice(at(), 0, { xml: `<torznab:response offset="${o}" total="${total - 7}"/>` });
      else if (k === "response-in-item") into(anyItem(), `<torznab:response offset="${o}" total="${total}"/>`);
      else if (k === "response-in-comment") segs.splice(at(), 0, { xml: `<!-- <torznab:response offset="${o}" total="${total + 50}"/> -->` });
      else if (k === "total-change") hdTotal = total + 100;
      else if (k === "wrong-offset") hdOffset = o + 1;
      else if (k === "dup-hash") into(anyItem(), `<torznab:attr name="infohash" value="${otherHash(seed)}"/>`);
      else if (k === "unclosed") {
        const i = anyItem();
        segs[i].xml = segs[i].xml.replace(/<\/item>$/, "");
        if (i === segs.length - 1) segs.push({ xml: fakeItem(seed) }); // never the last thing before </channel>
      }
    }
    let head = xmlFeed([], hdTotal, hdOffset).replace(/<\/channel><\/rss>$/, "");
    if (doctype) head = head.replace("?><rss", `?><!DOCTYPE rss [<!ENTITY nbsp "&#160;">]><rss`);
    const foot = `</channel></rss>`;
    let body = head + segs.map((x) => x.xml).join("") + foot;
    let tail: Row[] | undefined;
    if (kind === "cut") {
      // Cut inside segment k (or the closing tags), past its first character.
      const k = int(segs.length + 1);
      const before = head + segs.slice(0, k).map((x) => x.xml).join("");
      const rest = k < segs.length ? segs[k].xml : foot;
      body = before + rest.slice(0, 1 + int(rest.length - 1));
      tail = segs.slice(0, k).map((x) => rows[x.row!]);
    }
    pages[o] = () => xmlOk(body);
    truth.push({ rows, kind: kinds.join("+"), ...(tail ? { tail } : {}) });
  }
  return { list, total, truth, faults, reply: script(pages, total) };
}

/**
 * The model's rows for one season call: pages from offset 0 while each was
 * read in this call (page 0 also when the call started from a kept page),
 * is clean, and is full (100 rows within the total); a clean final page
 * (ending at the total) ends the run. Any injected fault, failure, cut or
 * short page ends it before that page (a cut page gives nothing, round 4).
 */
function modelRows(truth: TruthPage[], total: number, call: CallOut): Row[] {
  const fetched = new Set(call.log.filter((l) => !isEp(l.s) && !isMovie(l.s)).map((l) => Number(offsetOf(l.s) ?? 0)));
  const rows: Row[] = [];
  for (let j = 0; ; j++) {
    const p = truth[j];
    const o = j * 100;
    if (!p) break;
    if (!(fetched.has(o) || (j === 0 && call.keptOk))) break;
    if (p.kind !== "none") break;
    if (p.rows.length === 100 && o + 100 <= total) {
      rows.push(...p.rows);
      continue;
    }
    if (o + p.rows.length === total) rows.push(...p.rows);
    break;
  }
  return rows;
}

/** Checks one season call of a draw against 1.3.0's and the model; returns how it ended. */
function checkDraw(d: ReturnType<typeof drawSeason>, now: CallOut, old: CallOut, marked: boolean, settings: Record<string, unknown>, ctx: string): "flagged" | "same" | "kept" {
  const want = pick(asItems(modelRows(d.truth, d.total, now)), settings);
  if (now.keptOk && !now.log.some((l) => !isEp(l.s) && !isMovie(l.s) && offsetOf(l.s) === null)) {
    // The kept page's answer, judged, must match the generator's account of page 0.
    expect([ctx, d.truth[0].kind, d.truth[0].rows.length]).toEqual([ctx, "none", 100]);
  }
  if (now.body?.incomplete === true) {
    expect([ctx, marked, old.status, now.status]).toEqual([ctx, true, 503, 200]);
    const truth = truthOf(d.list);
    expect([ctx, hashes(now.body).filter((h) => !truth.has(h))]).toEqual([ctx, []]);
    expect([ctx, now.body.streams]).toEqual([ctx, want]);
    return "flagged";
  }
  const lasting = now.log.map(classify).includes("lasting");
  if (marked && old.status === 503 && !lasting) expect([ctx, "no flag where the model has streams", want]).toEqual([ctx, "no flag where the model has streams", []]);
  if (old.status === now.status && Bun.deepEquals(old.body, now.body)) return "same";
  // Only where 1.3.0's failure may pass and the wave held one that will not (here a 400).
  expect([ctx, lasting, now.body?.error?.code]).toEqual([ctx, true, "upstream_unavailable"]);
  return "kept";
}

describe("g. property: random seasons with markup faults, cuts, short pages and failures", () => {
  const DRAWS = 400;
  const tally = { flagged: 0, flaggedWithFault: 0, same: 0, kept: 0 };
  for (const settings of [{}, { resultCap: 200 }]) {
    test(`${DRAWS} draws [${label(settings)}]: a flagged answer is exactly the pick over clean pages from offset 0 before the first fault, failure or short page (and a clean cut page's closed rows), every hash real; the rest is 1.3.0's`, async () => {
      for (let seed = 1; seed <= DRAWS; seed++) {
        const d = drawSeason(seed);
        const c: Case = { name: `draw ${seed}`, mk: () => ({ reply: d.reply, steps: [S] }) };
        const oldRun = await runCase(c, settings, "1.3.0", null);
        const run = await runCase(c, settings, "1.3.1", 2);
        const ctx = `seed ${seed} faults ${d.faults.join(",")}`;
        expect([ctx, run.calls[0].urls]).toEqual([ctx, oldRun.calls[0].urls]);
        expect([ctx, run.state]).toEqual([ctx, oldRun.state]);
        const how = checkDraw(d, run.calls[0], oldRun.calls[0], true, settings, ctx);
        tally[how]++;
        if (how === "flagged" && d.faults.some((f) => FAULTS.some((x) => f.includes(x)))) tally.flaggedWithFault++;
      }
    }, 180_000);
  }
  test("the draws exercised the flag, also past faulted pages, and the identical answers", () => {
    expect(tally.flagged).toBeGreaterThan(100);
    expect(tally.flaggedWithFault).toBeGreaterThan(50);
    expect(tally.same).toBeGreaterThan(200);
  });
});

describe("g. the strict reading (strict.ts) and the page verdict", () => {
  const it2 = [xmlItem(row("Neutral.Show.S01E01.A-GRP", 500_001)), xmlItem(row("Neutral.Show.S01E02.B-GRP", 500_002))];
  const read = (body: string, offset = 0) => {
    const p = strictPage(body, offset);
    return p ? ["whole", p.items.map((x) => x.infoHash), p.total] : "bad";
  };
  test("DMM's layout reads as whole with the same items as torznab.ts, with or without BOM, declaration or white space", () => {
    const body = xmlFeed(it2, 7);
    expect(strictPage(body, 0)!.items).toEqual(parseTorznab(body).items);
    expect(read(body)).toEqual(["whole", [hash(500_001), hash(500_002)], 7]);
    expect(read("\uFEFF" + body)).toEqual(read(body));
    expect(read(body.replace(/^<\?xml[^>]*\?>/, ""))).toEqual(read(body));
    expect(read(body.replace(/></g, ">\r\n  <").replace(/>\r\n  <\/title>/g, "></title>"))).toEqual(read(body));
    // Ignored text elements and torznab:attr names of the right form are accepted (and not read).
    const extra = xmlFeed([`<generator>g</generator><ttl/>`, it2[0].replace("</item>", `<pubDate>Mon</pubDate><category domain="x">5000</category><torznab:attr name="category" value="5000"/><torznab:attr name="category" value="5030"/><torznab:attr name="files" value="3"/></item>`), it2[1]], 7);
    expect(read(extra)).toEqual(read(body));
  });
  test("CDATA is not in the language (nothing in DMM's feed needs it)", () => {
    expect(strictCheck(xmlFeed([it2[0].replace(/<title>[^<]*<\/title>/, "<title><![CDATA[Neutral.Show.S01E01.A-GRP]]></title>")], 1), 0)).toMatchObject({ bad: "cdata" });
  });
  test("anything outside the shape is refused", () => {
    const bad: Array<[string, string]> = [
      ["comment", xmlFeed([it2[0], "<!-- x -->", it2[1]], 2)],
      ["processing instruction", xmlFeed([it2[0], "<?pi x?>", it2[1]], 2)],
      ["DOCTYPE", xmlFeed(it2, 2).replace("?><rss", '?><!DOCTYPE rss [<!ENTITY a "b">]><rss')],
      ["undeclared entity", xmlFeed([it2[0].replace("</title>", "&a;</title>")], 1)],
      ["bare ampersand", xmlFeed([it2[0].replace("</title>", " & </title>")], 1)],
      ["stray ]]>", xmlFeed([it2[0].replace("</title>", "]]></title>")], 1)],
      ["CDATA with markup", xmlFeed([withCdata(it2[0], "a <b> c")], 1)],
      ["CDATA next to text", xmlFeed([it2[0].replace(/<title>/, "<title>x<![CDATA[y]]>")], 1)],
      ["foreign element around an item", xmlFeed([`<x:c xmlns:x="urn:x">${it2[0]}</x:c>`], 1)],
      ["item in an item", xmlFeed([it2[0].replace("</item>", it2[1] + "</item>")], 2)],
      ["unknown item child", xmlFeed([it2[0].replace("</item>", "<extra>1</extra></item>")], 1)],
      ["two titles", xmlFeed([it2[0].replace("</item>", "<title>B</title></item>")], 1)],
      ["no title", xmlFeed([it2[0].replace(/<title>[^<]*<\/title>/, "")], 1)],
      ["two infohash attrs", xmlFeed([it2[0].replace("</item>", `<torznab:attr name="infohash" value="${otherHash(1)}"/></item>`)], 1)],
      ["torznab:attr name in upper case", xmlFeed([it2[0].replace("</item>", `<torznab:attr name="X" value="1"/></item>`)], 1)],
      ["two response elements", xmlFeed([...it2, `<torznab:response offset="0" total="1"/>`], 2)],
      ["response in an item", xmlFeed([it2[0].replace("</item>", `<torznab:response offset="0" total="1"/></item>`)], 1)],
      ["no response", xmlFeed(it2, 2).replace(/<torznab:response[^>]*\/>/, "")],
      ["wrong offset", xmlFeed(it2, 2, 100)],
      ["another namespace on rss", xmlFeed(it2, 2).replace("<rss ", '<rss xmlns:x="urn:x" ')],
      ["newznab response (undeclared)", xmlFeed(it2, 2).replace("torznab:response", "newznab:response")],
      ["text after rss", xmlFeed(it2, 2) + "x"],
      ["unknown channel element", xmlFeed([`<generator2></generator2>`, ...it2], 2)],
      ["ignored element with a child", xmlFeed([`<image><url>u</url></image>`, ...it2], 2)],
      ["two channels", xmlFeed(it2, 2).replace("</channel></rss>", "</channel><channel></channel></rss>")],
      ["unquoted attribute", xmlFeed(it2, 2).replace('version="2.0"', "version=2.0")],
      ["< in an attribute", xmlFeed([it2[0].replace('type="application/x-bittorrent"', 'type="a<b"')], 1)],
      ["attribute not on the list", xmlFeed([it2[0].replace("<item>", '<item id="1">')], 1)],
    ];
    for (const [name, body] of bad) expect([name, strictPage(body, 0)]).toEqual([name, undefined]);
  });
  test("round 4: a document that stops early is refused wherever it stops, whole items before it or not", () => {
    const body = xmlFeed(it2, 2);
    const at2 = body.indexOf(it2[1]);
    for (const k of [0, 1, 6, 20, it2[1].length - 3]) expect(strictCheck(body.slice(0, at2 + k), 0)).toEqual({ bad: "cut", items: 1 });
    expect(strictCheck(body.slice(0, body.length - 3), 0)).toEqual({ bad: "cut", items: 2 });
    for (let k = 0; k < body.length; k++) expect([k, "bad" in strictCheck(body.slice(0, k), 0)]).toEqual([k, true]);
    const cdata = xmlFeed([it2[0], withCdata(it2[1], fakeItem(3))], 2);
    expect(strictPage(cdata.slice(0, cdata.indexOf("<item><title>Other") + 6), 0)).toBeUndefined();
    const comment = xmlFeed([it2[0], "<!-- x", it2[1]], 2);
    expect(strictPage(comment.slice(0, comment.indexOf("<!--") + 5), 0)).toBeUndefined();
  });
  test("the page verdict: full, last or bad by the agreed total and the limit; a cut page is bad", () => {
    const page = (n: number, total: number, offset = 0) => xmlFeed(many(n, 510_000).map(xmlItem), total, offset);
    expect(pageVerdict(page(100, 250), 0, 100).kind).toBe("full");
    expect(pageVerdict(page(100, 100), 0, 100).kind).toBe("full");
    expect(pageVerdict(page(50, 150, 100), 100, 100).kind).toBe("last");
    expect(pageVerdict(page(0, 100, 100), 100, 100).kind).toBe("last");
    expect(pageVerdict(page(50, 250, 100), 100, 100).kind).toBe("bad"); // short, not final
    expect(pageVerdict(page(100, 150, 100), 100, 100).kind).toBe("bad"); // full past the total
    expect(pageVerdict(page(100, 250, 100), 0, 100).kind).toBe("bad"); // offset not the one asked
    expect(pageVerdict(page(100, 250).slice(0, -20), 0, 100)).toMatchObject({ kind: "bad", reason: "cut" });
  });
});

/** A step sent with this hostApiVersion (undefined: none, as Ether 0.3.31 and older). */
const via = (st: Step, v: number | undefined): Step => ({ kind: st.kind, run: (r) => ((r.hostApi = v), st.run(r)) });
const offsets = (c: CallOut) => c.urls.map((u) => new URL(u).searchParams.get("offset"));

describe("g. the kept first page's answer (first): the one addition to kept state", () => {
  const failing100 = (list: Row[]) => () => script({ 0: () => feedOf(list.slice(0, 100), list.length, 0), 100: bad502, 200: () => feedOf(list.slice(200, 300), list.length, 200) }, list.length);
  const run2 = async (name: string, reply: () => Reply, steps: Step[]) => {
    const c: Case = { name, mk: () => ({ reply: reply(), steps }) };
    const old = await runCase(c, {}, "1.3.0", null);
    const now = await runCase(c, {}, "1.3.1", 2);
    expect(now.calls.map((x) => x.urls)).toEqual(old.calls.map((x) => x.urls));
    expect(now.state).toEqual(old.state);
    return { old: old.calls, now: now.calls };
  };

  test("reopened within five minutes while the later page still fails: the same flagged answer, no first-page refetch, 1.3.0's requests", async () => {
    const list = many(300, 600_000);
    const { old, now } = await run2("reopen", failing100(list), [S, wait(2 * MIN), S]);
    expect([now[0].status, now[0].body.incomplete]).toEqual([200, true]);
    expect(now[0].body.streams).toEqual(pick(asItems(list.slice(0, 100)), {}));
    expect(now[1].body).toEqual(now[0].body);
    expect(offsets(now[1])).toEqual(["100", "200"]);
    expect(err503(old[1])).toEqual([503, "upstream_unavailable", undefined]);
  });

  test("the kept page came from a marked episode lookup: the season answers flagged from it", async () => {
    const list = many(300, 601_000);
    const { now } = await run2("episode kept", () => withEp(failing100(list)(), epRows(601_900)), [E(3), S]);
    expect(offsets(now[1])).toEqual(["100", "200"]);
    expect([now[1].status, now[1].body.incomplete]).toEqual([200, true]);
    expect(now[1].body.streams).toEqual(pick(asItems(list.slice(0, 100)), {}));
  });

  test("a kept page stored by a call without the marker gives 1.3.0's 503 (no verdict is written)", async () => {
    const list = many(300, 602_000);
    for (const first of [via(S, undefined), via(E(3), undefined)]) {
      const { old, now } = await run2("unmarked kept", () => withEp(failing100(list)(), epRows(602_900)), [first, via(S, 2)]);
      expect(offsets(now[1])).toEqual(["100", "200"]);
      expect([now[1].status, now[1].body]).toEqual([old[1].status, old[1].body]);
      expect(err503(now[1])).toEqual([503, "upstream_unavailable", undefined]);
    }
  });

  test("a kept page whose verdict is false (a CDATA quoting an item on page one) gives 1.3.0's 503", async () => {
    const list = many(300, 603_000);
    const page0 = () => feedOf(list.slice(0, 100), 300, 0, (it) => it.map((x, i) => (i === 7 ? withCdata(x, fakeItem(4), "start") : x)));
    const reply = () => script({ 0: page0, 100: bad502, 200: () => feedOf(list.slice(200), 300, 200) }, 300);
    const { old, now } = await run2("false verdict", reply, [S, S]);
    // 1.3.0 reads the page as whole (the CDATA's tags balance) and keeps it; the strict reading disagrees.
    expect(offsets(now[1])).toEqual(["100", "200"]);
    expect(now.map((c) => [c.status, c.body])).toEqual(old.map((c) => [c.status, c.body]));
    expect(err503(now[1])).toEqual([503, "upstream_unavailable", undefined]);
  });

  test("after five minutes the kept page is gone: a cold open, page one fetched again and the flagged answer read from it", async () => {
    const list = many(300, 604_000);
    const { now } = await run2("expired", failing100(list), [S, wait(5 * MIN), S]);
    expect(offsets(now[1])).toEqual([null, "100", "200"]);
    expect(now[1].body).toEqual(now[0].body);
  });
});

describe("g. property: reopen sequences mixing marked and unmarked calls on the same season", () => {
  const DRAWS = 300;
  const tally = { flagged: 0, flaggedFromKept: 0, same: 0 };
  test(`${DRAWS} draws of 2-5 calls (season or episode, marker or not, waits of 0-6 minutes)`, async () => {
    for (let seed = 1001; seed < 1001 + DRAWS; seed++) {
      const d = drawSeason(seed);
      const rnd = rng(seed * 7);
      const steps: Step[] = [];
      const marks: boolean[] = [];
      const n = 2 + Math.floor(rnd() * 4);
      for (let i = 0; i < n; i++) {
        if (i > 0) steps.push(wait(Math.floor(rnd() * 7) * MIN));
        const marker = rnd() < 0.7 ? 2 : undefined;
        marks.push(marker !== undefined);
        steps.push(via(rnd() < 0.75 ? S : E(3), marker));
      }
      const c: Case = { name: `reopen draw ${seed}`, mk: () => ({ reply: d.reply, steps }) };
      const oldRun = await runCase(c, {}, "1.3.0", null);
      const run = await runCase(c, {}, "1.3.1", 2);
      const ctx = `seed ${seed} faults ${d.faults.join(",")}`;
      expect([ctx, run.calls.map((x) => x.urls)]).toEqual([ctx, oldRun.calls.map((x) => x.urls)]);
      expect([ctx, run.state]).toEqual([ctx, oldRun.state]);
      run.calls.forEach((now, i) => {
        if (now.kind !== "season") {
          expect([ctx, i, now.status, now.body]).toEqual([ctx, i, oldRun.calls[i].status, oldRun.calls[i].body]);
          return;
        }
        const how = checkDraw(d, now, oldRun.calls[i], marks[i], {}, `${ctx} call ${i}`);
        if (how === "flagged") {
          tally.flagged++;
          if (!offsets(now).includes(null)) tally.flaggedFromKept++;
        } else if (how === "same") tally.same++;
      });
    }
    expect(tally.flagged).toBeGreaterThan(60);
    expect(tally.flaggedFromKept).toBeGreaterThan(15);
    expect(tally.same).toBeGreaterThan(300);
  }, 180_000);
});

describe("g2. round 1 reproductions: only DMM's own document shape counts, totals must agree", () => {
  const head = (list: Row[], total: number) => () => feedOf(list.slice(0, 100), total, 0);
  /** offset 100 edited by `edit`, offset 200 whole, 300 a 502; advertised 301. */
  const wave = (list: Row[], edit: (items: string[]) => string[]) => () =>
    script({ 0: head(list, 301), 100: () => feedOf(list.slice(100, 200), 301, 100, edit), 200: () => feedOf(list.slice(200, 300), 301, 200), 300: bad502 }, 301);
  const reviewA: Array<[string, (items: string[]) => string[]]> = [
    ["99 items and one of another show inside a foreign-namespace element", (it) => [...it.slice(0, 99), `<catalog xmlns="urn:example:catalog">${fakeItem(11)}</catalog>`]],
    ["a comment holding --", (it) => [it[0], `<!-- a -- b -->`, ...it.slice(1)]],
    ["an undeclared entity", (it) => it.map((x, i) => (i === 3 ? x.replace("</title>", "&nbsp;</title>") : x))],
    ["a stray ]]> after a CDATA", (it) => it.map((x, i) => (i === 3 ? x.replace(/<title>([^<]*)<\/title>/, "<title><![CDATA[$1]]>]]></title>") : x))],
  ];
  for (const [name, edit] of reviewA) {
    test(`reviewA: offset 100 with ${name}: page one only, nothing of offset 100 or after`, async () => {
      const list = many(300, 700_000);
      const { old, now } = await sideBySide(seasonCase(name, wave(list, edit)));
      expect(err503(old[0])).toEqual([503, "upstream_unavailable", undefined]);
      expect([now[0].status, now[0].body.incomplete]).toEqual([200, true]);
      expect(now[0].body.streams).toEqual(pick(asItems(list.slice(0, 100)), {}));
    });
  }

  test("reviewA: the foreign-namespace page stored by a marked episode lookup gets a false verdict; a marked season reopen answers 1.3.0's 503", async () => {
    const list = many(300, 701_000);
    const page0 = () => feedOf(list.slice(0, 100), 301, 0, (it) => [...it.slice(0, 99), `<catalog xmlns="urn:example:catalog">${fakeItem(12)}</catalog>`]);
    const reply = () => withEp(script({ 0: page0, 100: bad502, 200: bad502, 300: bad502 }, 301), epRows(701_900));
    const { old, now } = await sideBySide(seasonCase("episode stored foreign", reply, [E(3), wait(61_000), S]));
    expect(offsets(now[1])).toEqual(["100", "200", "300"]);
    expect([now[1].status, now[1].body]).toEqual([old[1].status, old[1].body]);
    expect(err503(now[1])).toEqual([503, "upstream_unavailable", undefined]);
  });

  const reviewD: Array<[string, (items: string[]) => string[]]> = [
    ["a total only inside a comment", (it) => [`<!-- <torznab:response offset="0" total="301"/> -->`, ...it]],
    ["a second, lower response element", (it) => [...it, `<torznab:response offset="0" total="100"/>`]],
    ["a response element inside an item", (it) => it.map((x, i) => (i === 2 ? x.replace("</item>", `<torznab:response offset="0" total="100"/></item>`) : x))],
  ];
  for (const [name, edit] of reviewD) {
    test(`reviewD: page one with ${name}, then a 1-row page, a 10-row page and a 502: 1.3.0's 503`, async () => {
      const list = many(111, 702_000);
      const body0 = (it: string[]) => {
        const xml = xmlFeed(edit(it), 301, 0);
        // The variant without a real total keeps only the commented one.
        return name.startsWith("a total only") ? xml.replace(/<torznab:response offset="0" total="301"\/><!--/, "<!--") : xml;
      };
      const reply = () => script({ 0: () => xmlOk(body0(list.slice(0, 100).map(xmlItem))), 100: () => xmlOk(xmlFeed(list.slice(100, 101).map(xmlItem), 301, 100).replace(/<torznab:response[^>]*\/>/, "")), 200: () => feedOf(list.slice(101, 111), 301, 200), 300: bad502 }, 301);
      const { old, now } = await sideBySide(seasonCase(name, reply));
      expect(offsets(now[0])).toEqual([null, "100", "200", "300"]);
      expect([now[0].status, now[0].body]).toEqual([old[0].status, old[0].body]);
      expect(err503(now[0])).toEqual([503, "upstream_unavailable", undefined]);
    });
  }
});

/**
 * A host logger that costs 50 ms of the clock per call and counts its calls:
 * a log call 1.3.1 made that 1.3.0 does not would show in the count and in
 * every later time (round 5: 1.3.1 makes none of its own).
 */
function withLogger(r: Rig) {
  const ctl = { calls: 0 };
  const orig = r.host.log.bind(r.host);
  (r.host as any).log = (level: string, message: string, attrs?: Record<string, unknown>) => {
    ctl.calls++;
    orig(level, message, attrs);
    r.clock.t += 50;
  };
  return ctl;
}
/** A step that records its start (for replies that time themselves against it). The clock is never set back. */
const timed = (st: Step, clock: { t0: number }): Step => ({
  kind: st.kind,
  run: async (r) => {
    clock.t0 = r.clock.t;
    return st.run(r);
  },
});
/** When a season call that started at t0 must be done (ADDON_TIMING, the deadline the steps send). */
const endOf = (t0: number) => searchEnd(ADDON_TIMING, t0, t0 + 20_000);

describe("g3. round 2 reproductions and round 3's requirements", () => {
  test("reviewA u1 / req 1: a complete 101-row season with 3,005 ms left after page one fetches offset 100 and answers all 101 unflagged; no log call", async () => {
    const list = many(101, 900_000);
    const clock = { t0: 0 };
    const ctls: Array<ReturnType<typeof withLogger>> = [];
    const c: Case = {
      name: "3005 ms",
      mk: (r) => {
        ctls.push(withLogger(r));
        const reply = script({ 0: () => ((r.clock.t = endOf(clock.t0) - 3_005), feedOf(list.slice(0, 100), 101, 0)), 100: () => feedOf(list.slice(100), 101, 100) }, 101);
        return { reply, steps: [timed(S, clock)] };
      },
    };
    const { old, now } = await sideBySide(c);
    expect([old[0].status, hashes(old[0].body).length]).toEqual([200, 101]);
    expect([now[0].status, now[0].body]).toEqual([old[0].status, old[0].body]);
    expect(offsets(now[0])).toEqual([null, "100"]);
    expect(ctls.map((x) => x.calls)).toEqual([0, 0, 0]);
  });

  test("req 1: the same replay one millisecond either side of the gate answers as 1.3.0 (2,999 ms: flagged page one; 3,000 ms: all 101)", async () => {
    const list = many(101, 901_000);
    for (const left of [2_999, 3_000, 3_001]) {
      {
        const clock = { t0: 0 };
        const c: Case = {
          name: `gate ${left}`,
          mk: (r) => {
            withLogger(r);
            return { reply: script({ 0: () => ((r.clock.t = endOf(clock.t0) - left), feedOf(list.slice(0, 100), 101, 0)), 100: () => feedOf(list.slice(100), 101, 100) }, 101), steps: [timed(S, clock)] };
          },
        };
        const { old, now } = await sideBySide(c);
        if (left < 3_000) {
          expect([left, err503(old[0])]).toEqual([left, [503, "upstream_unavailable", undefined]]);
          expect([left, now[0].status, now[0].body.incomplete, now[0].body.streams]).toEqual([left, 200, true, pick(asItems(list.slice(0, 100)), {})]);
        } else expect([left, now[0].status, now[0].body]).toEqual([left, 200, old[0].body]);
      }
    }
  });

  test("round 5: a flagged answer makes no log call", async () => {
    const list = many(301, 902_000);
    const r = rig({ version: "1.3.1" });
    r.reply = script({ 0: () => feedOf(list.slice(0, 100), 301, 0), 100: () => feedOf(list.slice(100, 200), 301, 100), 200: bad502, 300: bad502 }, 301);
    const ctl = withLogger(r);
    const res = await S.run(r);
    expect([res.status, (res.body as any).incomplete, hashes(res.body).length, ctl.calls, r.host.state.logs.length]).toEqual([200, true, 200, 0, 0]);
  });

  const PROTO = ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"];
  const protoForms = (n: string) => [`<${n}/>`, `<${n} a="1"/>`, `<${n}>x</${n}>`, `<${n} ${n}="1"/>`];
  test("reviewD u1 / req 2-3: element and attribute names from Object.prototype: complete one-page seasons and episode lookups answer as 1.3.0", async () => {
    const list = many(10, 903_000);
    for (const n of PROTO) {
      const edits: Array<[string, (it: string[]) => string[]]> = [
        ...protoForms(n).map((f): [string, (it: string[]) => string[]] => [`channel ${f}`, (it) => [f, ...it]]),
        ...protoForms(n).map((f): [string, (it: string[]) => string[]] => [`item ${f}`, (it) => it.map((x, i) => (i === 3 ? x.replace("</item>", `${f}</item>`) : x))]),
        [`attribute ${n} on item`, (it) => it.map((x, i) => (i === 3 ? x.replace("<item>", `<item ${n}="1">`) : x))],
        [`attribute ${n} on torznab:attr`, (it) => it.map((x, i) => (i === 3 ? x.replace(`<torznab:attr name="peers"`, `<torznab:attr ${n}="1" name="peers"`) : x))],
        [`torznab:attr named ${n}`, (it) => it.map((x, i) => (i === 3 ? x.replace("</item>", `<torznab:attr name="${n}" value="1"/></item>`) : x))],
      ];
      for (const [name, edit] of edits) {
        const one = () => script({ 0: () => feedOf(list, 10, 0, edit) }, 10);
        const season = await sideBySide(seasonCase(`${n} ${name} season`, one));
        expect([name, season.now[0].status, season.now[0].body]).toEqual([name, season.old[0].status, season.old[0].body]);
        expect([name, season.old[0].status]).toEqual([name, 200]);
        const ep = await sideBySide(seasonCase(`${n} ${name} episode`, () => withEp(one(), epRows(903_900)), [E(3)]));
        expect([name, ep.now[0].status, ep.now[0].body]).toEqual([name, ep.old[0].status, ep.old[0].body]);
      }
    }
  });

  test("reviewD u1 / req 2: a prototype name on offset 100 of a multi-page season is a gap (page one flagged), never a 500", async () => {
    const list = many(300, 904_000);
    for (const n of PROTO) {
      for (const f of [...protoForms(n), `<item ${n}="1">`]) {
        const edit = (it: string[]) => it.map((x, i) => (i === 3 ? (f.startsWith("<item ") ? x.replace("<item>", f) : x.replace("</item>", `${f}</item>`)) : x));
        const { old, now } = await sideBySide(seasonCase(`${f} at 100`, () => script({ 0: () => feedOf(list.slice(0, 100), 301, 0), 100: () => feedOf(list.slice(100, 200), 301, 100, edit), 200: () => feedOf(list.slice(200, 300), 301, 200), 300: bad502 }, 301)));
        expect([f, err503(old[0])]).toEqual([f, [503, "upstream_unavailable", undefined]]);
        expect([f, now[0].status, now[0].body.incomplete, now[0].body.streams]).toEqual([f, 200, true, pick(asItems(list.slice(0, 100)), {})]);
      }
    }
  });

  test("req 2: a fault inside the new path (the page body unreadable after 1.3.0 read it) gives 1.3.0's answer: its 200, its 503", async () => {
    const list = many(301, 905_000);
    /** The answer DMM gave, whose body reads once (1.3.0's read) and throws after. */
    const once = (res: any) => {
      let reads = 0;
      return {
        status: res.status,
        headers: res.headers,
        get body() {
          if (reads++ > 0) throw new Error("body gone");
          return res.body;
        },
      };
    };
    const runOne = async (version: "1.3.0" | "1.3.1", reply: Reply, steps: Step[]) => {
      const r = rig({ version, ...(version === "1.3.0" ? { create: createOld } : {}) });
      r.reply = reply;
      const out: unknown[] = [];
      for (const st of steps) {
        const from = r.sent.length;
        const res = (await st.run(r)) as RawResponse | undefined;
        if (res) out.push([res.status, res.body, r.sent.slice(from).map((x) => x.url.toString())]);
      }
      return out;
    };
    const cases: Array<[string, () => Reply, Step[]]> = [
      ["complete one-page season", () => (s) => once(feedOf(list.slice(0, 50), 50, 0)), [S]],
      ["complete three-page season", () => (s) => once(script({ 0: () => feedOf(list.slice(0, 100), 250, 0), 100: () => feedOf(list.slice(100, 200), 250, 100), 200: () => feedOf(list.slice(200, 250), 250, 200) }, 250)(s)), [S]],
      ["offset 100 a 502", () => (s) => (offsetOf(s) === "100" ? bad502() : once(feedOf(list.slice(0, 100), 301, 0))), [S, S]],
      ["episode lookup", () => withEp((s) => once(feedOf(list.slice(0, 100), 301, 0)), epRows(905_900)), [E(3), S]],
    ];
    for (const [name, reply, steps] of cases) {
      const old = await runOne("1.3.0", reply(), steps);
      const now = await runOne("1.3.1", reply(), steps);
      expect([name, now]).toEqual([name, old]);
    }
  });

  /** Offset 100 edited, 200 whole, 300 a 502; advertised 301 (the review replay). */
  const crossing = (list: Row[], edit: (xml: string) => string) => () =>
    script({ 0: () => feedOf(list.slice(0, 100), 301, 0), 100: () => xmlOk(edit(xmlFeed(list.slice(100, 200).map(xmlItem), 301, 100))), 200: () => feedOf(list.slice(200, 300), 301, 200), 300: bad502 }, 301);
  const notXml: Array<[string, (xml: string) => string]> = [
    ["&#x1;", (x) => x.replace("Neutral.Show", "Neutral&#x1;Show")],
    ["a literal U+0001", (x) => x.replace("Neutral.Show", "Neutral\u0001Show")],
    ["NBSP after <?xml", (x) => x.replace('<?xml version="1.0"', '<?xml version="1.0"')],
    ["form feed after <?xml", (x) => x.replace('<?xml version="1.0"', '<?xml\u000cversion="1.0"')],
    ["&#x0b;", (x) => x.replace("Neutral.Show", "Neutral&#x0b;Show")],
    ["&#xfffe;", (x) => x.replace("Neutral.Show", "Neutral&#xfffe;Show")],
    ["a NUL", (x) => x.replace("Neutral.Show", "Neutral\u0000Show")],
    ["&#0;", (x) => x.replace("Neutral.Show", "Neutral&#0;Show")],
    ["&#xD800;", (x) => x.replace("Neutral.Show", "Neutral&#xD800;Show")],
    ["&#x110000;", (x) => x.replace("Neutral.Show", "Neutral&#x110000;Show")],
    ["&#X41; (upper-case X)", (x) => x.replace("Neutral.Show", "Neutral&#X41;Show")],
    ["a lone surrogate", (x) => x.replace("Neutral.Show", "Neutral\ud800Show")],
    ["a literal U+FFFF", (x) => x.replace("Neutral.Show", "Neutral￿Show")],
    ["a BOM after the start", (x) => x.replace("<rss", "﻿<rss")],
    ["encoding UTF-16", (x) => x.replace('encoding="UTF-8"', 'encoding="UTF-16"')],
    ["form feed between attributes", (x) => x.replace('<rss version="2.0" ', '<rss version="2.0"\u000c')],
    ["NBSP between attributes", (x) => x.replace('<rss version="2.0" ', '<rss version="2.0" ')],
    ["]]> in text", (x) => x.replace("Neutral.Show", "Neutral]]>Show")],
  ];
  for (const [name, edit] of notXml) {
    test(`reviewA u2 / reviewD u2 / req 4: offset 100 with ${name} (not XML 1.0) is a gap: page one only`, async () => {
      const list = many(300, 906_000);
      expect(pageVerdict(edit(xmlFeed(list.slice(100, 200).map(xmlItem), 301, 100)), 100, 100).kind).toBe("bad");
      const { old, now } = await sideBySide(seasonCase(name, crossing(list, edit)));
      expect(err503(old[0])).toEqual([503, "upstream_unavailable", undefined]);
      expect([now[0].status, now[0].body.incomplete, now[0].body.streams]).toEqual([200, true, pick(asItems(list.slice(0, 100)), {})]);
    });
  }

  test("req 4: XML 1.0 that DMM may send is accepted: zero-padded and hex references, the declaration's variants, tabs and CR LF as white space, a BOM", () => {
    const list = many(100, 907_000);
    const base = xmlFeed(list.map(xmlItem), 250, 0);
    const ok: Array<[string, string]> = [
      ["&#0000065; and &#x0041;", base.replace("Neutral.Show.S01E01", "&#0000078;eutral.Show.S01E01").replace("Neutral.Show.S01E02", "&#x00004e;eutral.Show.S01E02")],
      ["single quotes, lower-case utf-8, standalone", base.replace('<?xml version="1.0" encoding="UTF-8"?>', "<?xml version='1.0' encoding='utf-8' standalone='yes'?>")],
      ["tabs and line ends in the declaration and tags", base.replace('<?xml version="1.0" encoding="UTF-8"?>', '<?xml\tversion = "1.0"\r\n encoding="UTF-8"\t?>').replace('<rss version="2.0" ', '<rss\r\n\tversion="2.0"\n')],
      ["a BOM and no declaration", "﻿" + base.replace('<?xml version="1.0" encoding="UTF-8"?>', "")],
      ["references to characters above the BMP", base.replace("Neutral.Show.S01E01", "&#x1F600;Neutral.Show.S01E01")],
    ];
    for (const [name, body] of ok) {
      const v = pageVerdict(body, 0, 100);
      // The readers must also agree: torznab.ts reads the same references.
      expect([name, v.kind]).toEqual([name, "full"]);
    }
  });

  test("reviewA u3 / req 9: an episode lookup stores page one with a reference to an illegal character: verdict false, a marked reopen at 122 s answers 1.3.0's 503; a zero-padded legal reference gives true and a flagged reopen", async () => {
    const list = many(300, 908_000);
    const run = async (name: string, ref: string) => {
      const page0 = () => xmlOk(xmlFeed(list.slice(0, 100).map(xmlItem), 301, 0).replace("Neutral.Show.S01E03", `Neutral${ref}Show.S01E03`));
      const reply = () => withEp(script({ 0: page0, 100: bad502, 200: bad502, 300: bad502 }, 301), epRows(908_900));
      return sideBySide(seasonCase(name, reply, [E(3), wait(122_000), S]));
    };
    const bad = await run("illegal ref", "&#x1;");
    expect(offsets(bad.now[1])).toEqual(["100", "200", "300"]);
    expect([bad.now[1].status, bad.now[1].body]).toEqual([bad.old[1].status, bad.old[1].body]);
    expect(err503(bad.now[1])).toEqual([503, "upstream_unavailable", undefined]);
    const good = await run("zero-padded ref", "&#0000046;");
    expect(offsets(good.now[1])).toEqual(["100", "200", "300"]);
    expect([good.now[1].status, good.now[1].body.incomplete]).toEqual([200, true]);
    expect(hashes(good.now[1].body).sort()).toEqual(hashes({ streams: pick(asItems(list.slice(0, 100)), {}) }).sort());
  });

  test("reviewA u4 / reviewD u3 / req 5, round 4: a cut page gives nothing, whatever closed items it holds: page one only", async () => {
    const list = many(400, 909_000);
    const cutPage = (rows: Row[], total: number, keep: number) => () => xmlOk(cutAfter(xmlFeed(rows.map(xmlItem), total, 100), keep));
    /** Offset 100: one closed item, then `tail` and the end of input (the review's three cases and more). */
    const after1 = (tail: string, total = 301) => () => xmlOk(xmlFeed([xmlItem(list[100])], total, 100).replace("</channel></rss>", "") + tail);
    const cases: Array<[string, Reply]> = [
      ["three closed items past a total of 101", script({ 0: () => feedOf(list.slice(0, 100), 101, 0), 100: cutPage(list.slice(100, 110), 101, 3) }, 101)],
      ["ten rows past a total of 100", script({ 0: () => feedOf(list.slice(0, 100), 100, 0), 100: cutPage(list.slice(100, 110), 100, 10) }, 100)],
      ["a cut page of 120 closed items", script({ 0: () => feedOf(list.slice(0, 100), 400, 0), 100: cutPage(list.slice(100, 220), 400, 120), 200: bad502, 300: bad502 }, 400)],
      ["twelve closed items within a total of 301", script({ 0: () => feedOf(list.slice(0, 100), 301, 0), 100: cutPage(list.slice(100, 200), 301, 12), 200: bad502, 300: bad502 }, 301)],
      ["one closed item ending exactly at a total of 101", script({ 0: () => feedOf(list.slice(0, 100), 101, 0), 100: cutPage(list.slice(100, 101), 101, 1) }, 101)],
      ["a cut at <atom:link/ without the atom namespace", script({ 0: () => feedOf(list.slice(0, 100), 301, 0), 100: () => xmlOk(xmlFeed([xmlItem(list[100])], 301, 100).replace(' xmlns:atom="http://www.w3.org/2005/Atom"', "").replace("</channel></rss>", "") + "<atom:link/"), 200: bad502, 300: bad502 }, 301)],
      ["a cut inside a second response element", script({ 0: () => feedOf(list.slice(0, 100), 301, 0), 100: after1(`<torznab:response offset="100" tot`), 200: bad502, 300: bad502 }, 301)],
      ["a cut inside a duplicate title", script({ 0: () => feedOf(list.slice(0, 100), 301, 0), 100: after1(`<item><title>A</title><title>B`), 200: bad502, 300: bad502 }, 301)],
      ["a cut after the closing channel tag", script({ 0: () => feedOf(list.slice(0, 100), 101, 0), 100: () => xmlOk(xmlFeed([xmlItem(list[100])], 101, 100).replace(/<\/rss>$/, "</rs")) }, 101)],
    ];
    for (const [name, reply] of cases) {
      const { old, now } = await sideBySide(seasonCase(name, () => reply));
      expect([name, err503(old[0])]).toEqual([name, [503, "upstream_unavailable", undefined]]);
      expect([name, now[0].status, now[0].body.incomplete, now[0].body.streams]).toEqual([name, 200, true, pick(asItems(list.slice(0, 100)), {})]);
    }
  });

  test("round 4: a marked whole season, then an unmarked reopen 299,975 ms after each answer: the same answers, requests and clock as 1.3.0", async () => {
    const list = many(10, 912_000);
    const run = async (version: "1.3.0" | "1.3.1") => {
      const r = rig({ version, hostApi: 2, ...(version === "1.3.0" ? { create: createOld } : {}) });
      const ctl = withLogger(r);
      let firstDone = false;
      r.reply = (s) => (offsetOf(s) === null && !firstDone ? ((firstDone = true), feedOf(list, 10, 0)) : bad502());
      const a = await S.run(r);
      r.clock.t += 299_975;
      r.hostApi = undefined;
      const b = await S.run(r);
      return { out: [[a!.status, a!.body], [b!.status, b!.body]], urls: r.sent.map((x) => x.url.toString()), calls: ctl.calls, t: r.clock.t };
    };
    const old = await run("1.3.0");
    const now = await run("1.3.1");
    expect([now.out, now.urls, now.t, now.calls]).toEqual([old.out, old.urls, old.t, old.calls]);
    expect((old.out[1] as any)[0]).toBe(200);
  });

  test("round 5: page one of 100 rows without hashes, offset 100 failing: both 503; an unmarked reopen 299,975 ms after each answer gives the same answers and upstream requests as 1.3.0", async () => {
    const list = many(101, 914_000);
    for (const healthy of [false, true]) {
      const run = async (version: "1.3.0" | "1.3.1") => {
        const r = rig({ version, hostApi: 2, ...(version === "1.3.0" ? { create: createOld } : {}) });
        const ctl = withLogger(r);
        let call = 0;
        r.reply = (s) => {
          const off = offsetOf(s);
          if (off === null) return call === 1 && !healthy ? bad502() : xmlOk(xmlFeed(Array.from({ length: 100 }, (_, i) => `<item><title>Test.Show.S01E01.R${i}</title></item>`), 101, 0));
          if (off === "100") return call === 0 ? bad502() : feedOf(list.slice(100), 101, 100);
          return bad502();
        };
        const a = await S.run(r);
        call = 1;
        r.clock.t += 299_975;
        r.hostApi = undefined;
        const b = await S.run(r);
        return { out: [[a!.status, a!.body], [b!.status, b!.body]], urls: r.sent.map((x) => x.url.toString()), calls: ctl.calls, t: r.clock.t };
      };
      const old = await run("1.3.0");
      const now = await run("1.3.1");
      expect([healthy, now.out, now.urls, now.t, now.calls]).toEqual([healthy, old.out, old.urls, old.t, old.calls]);
      expect([healthy, (old.out[0] as any)[0], (old.out[1] as any)[0], hashes((old.out[1] as any)[1]).length]).toEqual([healthy, 503, 200, 1]);
    }
  });

  test("round 4: an item naming another IMDb id ends the run before its page; the looked-up id, zero-padded or without tt, does not", async () => {
    const list = many(300, 911_000);
    const named = (id: string, how: "attr" | "element" | "imdb") => (it: string[]) =>
      it.map((x, i) => (i === 5 ? x.replace("</item>", how === "attr" ? `<torznab:attr name="imdbid" value="${id}"/></item>` : how === "imdb" ? `<torznab:attr name="imdb" value="${id}"/></item>` : `<imdbid>${id}</imdbid></item>`) : x));
    // the review's case: a direct item of another show with imdbid tt0009876 during a tt0000002 lookup.
    const other = (it: string[]) => [...it.slice(0, 99), `<item><title>Different.Show.S01E01.R100-GRP</title><torznab:attr name="infohash" value="${otherHash(911)}"/><torznab:attr name="imdbid" value="tt0009876"/></item>`];
    const at100 = (edit: (it: string[]) => string[]) => () =>
      script({ 0: () => feedOf(list.slice(0, 100), 301, 0), 100: () => feedOf(list.slice(100, 200), 301, 100, edit), 200: () => feedOf(list.slice(200, 300), 301, 200), 300: bad502 }, 301);
    const gaps: Array<[string, (it: string[]) => string[]]> = [
      ["reviewA: Different.Show with imdbid tt0009876", other],
      ["imdbid attr tt0009876", named("tt0009876", "attr")],
      ["imdb attr 9876", named("9876", "imdb")],
      ["imdbid element tt0009876", named("tt0009876", "element")],
      ["an imdbid that is not an id", named("none", "attr")],
      ["an empty imdbid", named("", "attr")],
    ];
    for (const [name, edit] of gaps) {
      const { old, now } = await sideBySide(seasonCase(name, at100(edit)));
      expect([name, err503(old[0])]).toEqual([name, [503, "upstream_unavailable", undefined]]);
      expect([name, now[0].status, now[0].body.incomplete, now[0].body.streams]).toEqual([name, 200, true, pick(asItems(list.slice(0, 100)), {})]);
      expect([name, hashes(now[0].body).includes(otherHash(911))]).toEqual([name, false]);
    }
    const same: Array<[string, (it: string[]) => string[]]> = [
      ["imdbid attr tt0000002", named("tt0000002", "attr")],
      ["imdbid attr 2", named("2", "attr")],
      ["imdb attr 0000002", named("0000002", "imdb")],
      ["imdbid element TT0000002", named("TT0000002", "element")],
    ];
    for (const [name, edit] of same) {
      const { now } = await sideBySide(seasonCase(name, at100(edit)));
      expect([name, now[0].status, now[0].body.incomplete, now[0].body.streams]).toEqual([name, 200, true, pick(asItems(list.slice(0, 300)), {})]);
    }
    // Page one naming another id: nothing flagged (1.3.0's 503); the same page with no 502 later is 1.3.0's 200.
    const p0 = await sideBySide(seasonCase("page one", () => script({ 0: () => feedOf(list.slice(0, 100), 301, 0, other), 100: bad502, 200: bad502, 300: bad502 }, 301)));
    expect([p0.now[0].status, p0.now[0].body]).toEqual([p0.old[0].status, p0.old[0].body]);
    const whole = await sideBySide(seasonCase("whole", () => script({ 0: () => feedOf(list.slice(0, 100), 100, 0, other) }, 100)));
    expect([whole.now[0].status, whole.now[0].body]).toEqual([whole.old[0].status, whole.old[0].body]);
  });

  test("round 5: a title's {imdb-tt…} tag naming another id is a gap, read with 1.3.0's own recogniser; a malformed tag fails closed; the show's own tag does not", async () => {
    const list = many(301, 916_000);
    const titled = (title: string, at = 6) => (it: string[]) => it.map((x, i) => (i === at ? x.replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`) : x));
    // the review's case: page one holds the other show's row, offset 100 fails: page one is a gap, 1.3.0's 503.
    const reviewA = await sideBySide(seasonCase("reviewA suffix", () => script({ 0: () => feedOf(list.slice(0, 100), 101, 0, titled("Different.Show.S01E07.1080p {imdb-tt0009876}")), 100: bad502 }, 101)));
    expect([reviewA.now[0].status, reviewA.now[0].body]).toEqual([reviewA.old[0].status, reviewA.old[0].body]);
    expect(err503(reviewA.old[0])).toEqual([503, "upstream_unavailable", undefined]);
    const at100 = (edit: (it: string[]) => string[]) => () =>
      script({ 0: () => feedOf(list.slice(0, 100), 301, 0), 100: () => feedOf(list.slice(100, 200), 301, 100, edit), 200: () => feedOf(list.slice(200, 300), 301, 200), 300: bad502 }, 301);
    const gaps: Array<[string, string]> = [
      ["another id", "Test.Show.S01E07 {imdb-tt0009876}"],
      ["another id, upper case, trailing space", "Test.Show.S01E07 {IMDB-TT9876} "],
      ["a tag not at the end", "Test.Show.S01E07 {imdb-tt0000002} 1080p"],
      ["two tags", "Test.Show.S01E07 {imdb-tt0000002} {imdb-tt0000002}"],
      ["a tag with no digits", "Test.Show.S01E07 {imdb-tt}"],
      ["a tag with a nonsense id", "Test.Show.S01E07 {imdb-x2}"],
      ["the show's id and an imdbid attr naming another", "Test.Show.S01E07 {imdb-tt0000002}"],
    ];
    for (const [name, title] of gaps) {
      const edit = name.includes("attr") ? (it: string[]) => titled(title)(it).map((x, i) => (i === 6 ? x.replace("</item>", `<torznab:attr name="imdbid" value="tt0009876"/></item>`) : x)) : titled(title);
      const { old, now } = await sideBySide(seasonCase(name, at100(edit)));
      expect([name, err503(old[0])]).toEqual([name, [503, "upstream_unavailable", undefined]]);
      expect([name, now[0].status, now[0].body.incomplete, now[0].body.streams]).toEqual([name, 200, true, pick(asItems(list.slice(0, 100)), {})]);
    }
    for (const title of ["Test.Show.S01E07 {imdb-tt0000002}", "Test.Show.S01E07 {IMDB-TT2}", "Test.Show.S01E07 imdb tt0009876"]) {
      const { now } = await sideBySide(seasonCase(title, at100(titled(title))));
      expect([title, now[0].status, now[0].body.incomplete, hashes(now[0].body).length]).toEqual([title, 200, true, pick(asItems(list.slice(0, 300)), {}).length]);
    }
  });

  test("req 6: the used total is the strict reader's: a total only in a comment is never used", async () => {
    const list = many(300, 910_000);
    const r = rig({ version: "1.3.1" });
    r.reply = script({ 0: () => feedOf(list.slice(0, 100), 301, 0), 100: () => xmlOk(xmlFeed(list.slice(100, 200).map(xmlItem), 301, 100).replace(/<torznab:response[^>]*\/>/, `<!-- <torznab:response offset="100" total="4242"/> -->`)), 200: bad502, 300: bad502 }, 301);
    const res = await S.run(r);
    expect([res.status, (res.body as any).incomplete, streamsOf(res).length, r.host.state.logs.length]).toEqual([200, true, 100, 0]);
  });
});

describe("g3. property: random seasons with page one answered near the 3,000 ms gate", () => {
  const DRAWS = 300;
  const tally = { flagged: 0, same: 0, kept: 0, nearGateSecondPage: 0, nearGateStopped: 0, reopenNearExpiry: 0 };
  test(`${DRAWS} draws: answers, requests and state equal 1.3.0 wherever it answers whole or with a lasting error, wherever the gate falls; after every call the clock and the host's log lines equal 1.3.0's (never set back, no shift)`, async () => {
    for (let seed = 5001; seed < 5001 + DRAWS; seed++) {
      const d = drawSeason(seed);
      const rnd = rng(seed * 13);
      // Time left after page one: around the gate (3,000 ms +-25), or anywhere.
      const left = rnd() < 0.6 ? 3_000 + Math.floor(rnd() * 51) - 25 : 1_000 + Math.floor(rnd() * 13_000);
      const reopen = rnd() < 0.4;
      // The reopen: whole minutes, or within 100 ms of the first page's five-minute lifetime.
      const gap = rnd() < 0.5 ? Math.floor(rnd() * 4) * MIN : 299_000 + Math.floor(rnd() * 201) - 100;
      const mk = (r: Rig) => {
        withLogger(r);
        const clock = { t0: 0 };
        const reply: Reply = (s) => {
          if (!isEp(s) && !isMovie(s) && offsetOf(s) === null) r.clock.t = endOf(clock.t0) - left;
          return d.reply(s);
        };
        return { reply, steps: [timed(S, clock), ...(reopen ? [wait(gap), timed(S, clock)] : [])] };
      };
      const c: Case = { name: `gate draw ${seed}`, mk };
      const oldRun = await runCase(c, {}, "1.3.0", null);
      const plain = await runCase(c, {}, "1.3.1", null);
      const run = await runCase(c, {}, "1.3.1", 2);
      const ctx = `seed ${seed} left ${left} gap ${gap} faults ${d.faults.join(",")}`;
      const timesOf = (x: { calls: CallOut[] }) => x.calls.map((k) => [k.at, k.end, k.hostLogs]);
      expect([ctx, plain.calls.map((x) => [x.status, x.body, x.urls])]).toEqual([ctx, oldRun.calls.map((x) => [x.status, x.body, x.urls])]);
      expect([ctx, plain.state]).toEqual([ctx, oldRun.state]);
      expect([ctx, run.calls.map((x) => x.urls)]).toEqual([ctx, oldRun.calls.map((x) => x.urls)]);
      expect([ctx, run.state]).toEqual([ctx, oldRun.state]);
      expect([ctx, timesOf(plain), timesOf(run)]).toEqual([ctx, timesOf(oldRun), timesOf(oldRun)]);
      run.calls.forEach((now, i) => {
        const how = checkDraw(d, now, oldRun.calls[i], true, {}, `${ctx} call ${i}`);
        tally[how]++;
        if (Math.abs(left - 3_000) <= 25 && i === 0) {
          if (now.urls.length > 1) tally.nearGateSecondPage++;
          else tally.nearGateStopped++;
        }
      });
      if (reopen && gap % MIN !== 0) tally.reopenNearExpiry++;
    }
    console.log(`g3 property tally: ${JSON.stringify(tally)}`);
    expect(tally.flagged).toBeGreaterThan(60);
    expect(tally.same).toBeGreaterThan(150);
    expect(tally.nearGateSecondPage).toBeGreaterThan(20);
    expect(tally.nearGateStopped).toBeGreaterThan(20);
    expect(tally.reopenNearExpiry).toBeGreaterThan(20);
  }, 300_000);
});

// ---- g3. the built bundles side by side (released 1.3.0 vs this 1.3.1), through the hosted-runtime host calls.
// Runs when DMM_BUNDLE_130 and DMM_BUNDLE_131 name the two dist/plugin.js files (NOTES.md, Round 3).

const BUNDLE_130 = process.env.DMM_BUNDLE_130;
const BUNDLE_131 = process.env.DMM_BUNDLE_131;
const BUNDLE_DRAWS = Number(process.env.DMM_BUNDLE_DRAWS ?? 300);

/** A rig whose calls go to a loaded bundle: host calls through `__ether_host` (JSON in and out, faults as __ETHER_FAULT__), Date.now on the rig's clock. */
/** Every host log call costs 50 ms of the clock (a log call 1.3.1 added would show in every later time). */
function bundleRig(code: string, version: "1.3.0" | "1.3.1", hostApi: number | undefined): Rig & { logCalls: () => number } {
  const r = rig({ version });
  r.hostApi = hostApi;
  let logCalls = 0;
  const shim = (name: string, argsJson: string): string => {
    const args = JSON.parse(argsJson) as unknown[];
    if (name === "log") {
      logCalls++;
      r.host.log(args[0] as string, args[1] as string, args[2] as Record<string, unknown> | undefined);
      r.clock.t += 50;
      return "null";
    }
    if (name === "settings.get") return JSON.stringify({ ...r.settings });
    const [svc, fn] = name.split(".");
    const target = (r.host as any)[svc];
    if (!target || typeof target[fn] !== "function") throw new Error(`host call ${name} not in the shim`);
    try {
      const out = target[fn](...args);
      if (out && typeof out.then === "function") throw new Error(`host call ${name} answered a promise`);
      return out === undefined ? "null" : JSON.stringify(out);
    } catch (e: any) {
      if (typeof e?.code === "string") throw new Error(`${e.message} __ETHER_FAULT__${JSON.stringify({ code: e.code })}`);
      throw e;
    }
  };
  const g = globalThis as any;
  const saved = { host: g.__ether_host, ether: g.ether, now: Date.now };
  const enter = () => {
    g.__ether_host = shim;
    g.ether = undefined;
    Date.now = () => r.clock.t;
  };
  const leave = () => {
    g.__ether_host = saved.host;
    g.ether = saved.ether;
    Date.now = saved.now;
  };
  enter();
  let mod: { handle: (req: unknown) => Promise<RawResponse> };
  try {
    mod = new Function(`${code}\n;return __plugin;`)();
  } finally {
    leave();
  }
  r.call = async (method, path, body, headers) => {
    const req = { method, path, headers, body: body === undefined ? undefined : JSON.stringify(body) };
    enter();
    try {
      return await mod.handle(r.hostApi === undefined ? req : { ...req, hostApiVersion: r.hostApi });
    } finally {
      leave();
    }
  };
  return Object.assign(r, { logCalls: () => logCalls });
}

describe("g3. bundles: the released 1.3.0 dist/plugin.js and this 1.3.1's, same sequences", () => {
  test.skipIf(!BUNDLE_130 || !BUNDLE_131)("/ reviewA 2: a marked season, then an unmarked reopen 299,975 ms after each answer: identical answers, upstream requests and clock", async () => {
    const code130 = readFileSync(BUNDLE_130!, "utf8");
    const code131 = readFileSync(BUNDLE_131!, "utf8");
    const whole = many(10, 913_000);
    const list = many(101, 915_000);
    const hashless = () => xmlOk(xmlFeed(Array.from({ length: 100 }, (_, i) => `<item><title>Test.Show.S01E01.R${i}</title></item>`), 101, 0));
    const cases: Array<[string, (call: number) => Reply]> = [
      ["w: a whole season, then 502s", (call) => (s) => (offsetOf(s) === null && call === 0 ? feedOf(whole, 10, 0) : bad502())],
      ["x: hashless page one, offset 100 failing; then offset 0 failing", (call) => (s) => (offsetOf(s) === null ? (call === 0 ? hashless() : bad502()) : offsetOf(s) === "100" && call === 1 ? feedOf(list.slice(100), 101, 100) : bad502())],
      ["x control: the same with offset 0 healthy on the reopen", (call) => (s) => (offsetOf(s) === null ? hashless() : offsetOf(s) === "100" && call === 1 ? feedOf(list.slice(100), 101, 100) : bad502())],
    ];
    for (const [name, mk] of cases) {
      const run = async (code: string, version: "1.3.0" | "1.3.1") => {
        const r = bundleRig(code, version, 2);
        r.reply = mk(0);
        const a = await S.run(r);
        const tA = r.clock.t;
        r.reply = mk(1);
        r.clock.t += 299_975;
        r.hostApi = undefined;
        const b = await S.run(r);
        return { out: [[a!.status, a!.body], [b!.status, b!.body]], urls: r.sent.map((x) => x.url.toString()), logs: r.logCalls(), t: [tA, r.clock.t] };
      };
      const old = await run(code130, "1.3.0");
      const now = await run(code131, "1.3.1");
      expect([name, now.out, now.urls, now.logs, now.t]).toEqual([name, old.out, old.urls, old.logs, old.t]);
      expect([name, (old.out[1] as any)[0]]).toEqual([name, 200]);
    }
  });

  test.skipIf(!BUNDLE_130 || !BUNDLE_131)(`${BUNDLE_DRAWS} draws of 1-4 calls (season or episode, waits, page one near the gate): unmarked 1.3.1 equals 1.3.0 in every answer, request, KV, log line and time; marked equals it except a flagged 503`, async () => {
    const code130 = readFileSync(BUNDLE_130!, "utf8");
    const code131 = readFileSync(BUNDLE_131!, "utf8");
    const tally = { calls: 0, same: 0, flagged: 0, keptLasting: 0, draws: 0 };
    for (let seed = 7001; seed < 7001 + BUNDLE_DRAWS; seed++) {
      const d = drawSeason(seed);
      const rnd = rng(seed * 17);
      const left = rnd() < 0.5 ? 3_000 + Math.floor(rnd() * 51) - 25 : 1_000 + Math.floor(rnd() * 13_000);
      const plan: Array<{ ep: boolean; gap: number }> = [];
      for (let i = 1 + Math.floor(rnd() * 4); i > 0; i--) plan.push({ ep: rnd() < 0.25, gap: rnd() < 0.3 ? 299_000 + Math.floor(rnd() * 201) - 100 : Math.floor(rnd() * 7) * MIN });
      const run = async (code: string, version: "1.3.0" | "1.3.1", hostApi: number | undefined) => {
        const r = bundleRig(code, version, hostApi);
        const clock = { t0: 0 };
        r.reply = (s) => {
          if (!isEp(s) && !isMovie(s) && offsetOf(s) === null) r.clock.t = endOf(clock.t0) - left;
          return d.reply(s);
        };
        const out: Array<{ status: number; body: any; urls: string[]; ep: boolean; end: number; logs: number }> = [];
        for (const p of plan) {
          r.clock.t += p.gap;
          clock.t0 = r.clock.t;
          const from = r.sent.length;
          const res = await (p.ep ? E(3) : S).run(r);
          out.push({ status: res!.status, body: res!.body, urls: r.sent.slice(from).map((x) => x.url.toString()), ep: p.ep, end: r.clock.t, logs: r.logCalls() });
          r.clock.t += 1_000; // from the answer: any time a call took shows in every later call (round 4)
        }
        const kv = [...r.host.state.kv].sort();
        return { out, kv, logs: r.host.state.logs };
      };
      const old = await run(code130, "1.3.0", 2);
      const plain = await run(code131, "1.3.1", undefined);
      const marked = await run(code131, "1.3.1", 2);
      const ctx = `bundle seed ${seed} left ${left} plan ${JSON.stringify(plan)} faults ${d.faults.join(",")}`;
      expect([ctx, plain.out, plain.kv, plain.logs]).toEqual([ctx, old.out, old.kv, old.logs]);
      // Marked: the same requests, KV, log lines, and clock after every call, flagged or not.
      expect([ctx, marked.out.map((x) => [x.urls, x.end, x.logs]), marked.kv, marked.logs]).toEqual([ctx, old.out.map((x) => [x.urls, x.end, x.logs]), old.kv, old.logs]);
      marked.out.forEach((now, i) => {
        tally.calls++;
        const was = old.out[i];
        if (now.status === was.status && Bun.deepEquals(now.body, was.body)) return void tally.same++;
        // The only difference allowed: 1.3.0's transient 503 on a season lookup, answered flagged from rows of this season.
        // (Which 503s may pass is checked against the pages in the source-level properties; here: a season's 503.)
        expect([ctx, i, now.ep, was.status, ["upstream_unavailable", "rate_limited"].includes(was.body?.error?.code)]).toEqual([ctx, i, false, 503, true]);
        if (now.body?.incomplete === true) {
          expect([ctx, i, now.status, hashes(now.body).filter((h) => !truthOf(d.list).has(h))]).toEqual([ctx, i, 200, []]);
          tally.flagged++;
        } else {
          // 1.3.1 answered a lasting failure of the same wave instead (a 400; a refused key or Ether's block): still an error.
          expect([ctx, i, now.status >= 500, now.body?.incomplete]).toEqual([ctx, i, true, undefined]);
          tally.keptLasting++;
        }
      });
      tally.draws++;
    }
    console.log(`g3 bundle tally: ${JSON.stringify(tally)}`);
    expect(tally.flagged).toBeGreaterThan(BUNDLE_DRAWS / 10);
    expect(tally.same).toBeGreaterThan(BUNDLE_DRAWS / 2);
  }, 900_000);
});
