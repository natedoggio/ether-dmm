import { describe, expect, test } from "bun:test";
import m10 from "../packages/1.0.0/manifest.json";
import m11 from "../packages/1.1.0/manifest.json";
import s10 from "../packages/1.0.0/settings.schema.json";
import s11 from "../packages/1.1.0/settings.schema.json";
import f10 from "../packages/1.0.0/tests/fixtures.json";
import f11 from "../packages/1.1.0/tests/fixtures.json";
import m101 from "../packages/1.0.1/manifest.json";
import s101 from "../packages/1.0.1/settings.schema.json";
import f101 from "../packages/1.0.1/tests/fixtures.json";
import m120 from "../packages/1.2.0/manifest.json";
import s120 from "../packages/1.2.0/settings.schema.json";
import f120 from "../packages/1.2.0/tests/fixtures.json";
import m130 from "../packages/1.3.0/manifest.json";
import s130 from "../packages/1.3.0/settings.schema.json";
import f130 from "../packages/1.3.0/tests/fixtures.json";
import m131 from "../packages/1.3.1/manifest.json";
import s131 from "../packages/1.3.1/settings.schema.json";
import f131 from "../packages/1.3.1/tests/fixtures.json";
import en from "../i18n/en.json";
import { feedOrigin, normalizeSettings, validateSettings } from "../src/config.ts";
import { rig } from "./helpers.ts";
import { handle as handle10 } from "../src/entry-1.0.0.ts";
import { handle as handle11 } from "../src/entry-1.1.0.ts";
import { handle as handle101 } from "../src/entry-1.0.1.ts";
import { handle as handle120 } from "../src/entry-1.2.0.ts";
import { handle as handle130 } from "../src/entry-1.3.0.ts";
import { handle as handle131 } from "../src/entry-1.3.1.ts";

describe("packages", () => {
  test("1.0.0 and 1.1.0 differ only in version, description and the hints capability", () => {
    const strip = (m: any) => ({ ...m, version: "", description: "", ether: { ...m.ether, capabilities: [] } });
    expect(strip(m10)).toEqual(strip(m11));
    expect(m10.ether.capabilities).toEqual(["stream_source"]);
    expect(m11.ether.capabilities).toEqual(["stream_source", "debrid_cache_hints"]);
    expect(m11.ether.runtime.limits.poolSize).toBe(1);
    expect(m11.ether.permissions).toEqual({ network: ["debridmediamanager.com"], secrets: ["sponsorKey"] });
  });

  test("1.0.0 settings are 1.1.0's without the two switches (off by default) and the availability budget", () => {
    const extra = s11.fields.filter((f: any) => !s10.fields.some((g: any) => g.key === f.key));
    expect(extra.map((f: any) => [f.key, f.kind, f.default, f.min, f.max])).toEqual([
      ["shareHashes", "bool", false, undefined, undefined],
      ["includePrivate", "bool", false, undefined, undefined],
      ["availabilityPerMinute", "number", 25, 1, 25],
    ]);
    expect(s11.fields.filter((f: any) => s10.fields.some((g: any) => g.key === f.key))).toEqual(s10.fields);
    const feed = s10.fields.find((f: any) => f.key === "feedPerMinute") as any;
    expect([feed.kind, feed.default, feed.min, feed.max]).toEqual(["number", 20, 1, 20]);
  });

  test("each package's own bundle entry: its manifest, and hints only in 1.1.0", async () => {
    const hintsReq = { method: "POST", path: "/ether/debrid/hints", body: JSON.stringify({ candidates: [] }) };
    const r10 = await handle10(hintsReq);
    expect(r10.status).toBe(404);
    const r11 = await handle11(hintsReq);
    expect(r11.status).toBe(200);
    const man = async (h: typeof handle10) => (await h({ method: "GET", path: "/manifest.json" })).body as any;
    const [g10, g11] = [await man(handle10), await man(handle11)];
    expect([g10.version, g10.ether.capabilities]).toEqual(["1.0.0", ["stream_source"]]);
    expect([g11.version, g11.ether.capabilities]).toEqual(["1.1.0", ["stream_source", "debrid_cache_hints"]]);
    const keys = (m: any) => (m.ether.settings.fields as any[]).map((f) => f.key);
    expect(keys(g10)).toEqual(s10.fields.map((f: any) => f.key));
    expect(keys(g11)).toEqual(s11.fields.map((f: any) => f.key));
  });

  test("1.0.1 is 1.0.0 with ether.stremio and its own version; same settings and fixtures", () => {
    const { stremio, ...rest } = m101.ether as any;
    expect(stremio).toBe(true);
    expect({ ...m101, version: "", ether: rest }).toEqual({ ...m10, version: "" });
    expect(m101.version).toBe("1.0.1");
    expect(s101).toEqual(s10);
    const named = (f: any, v: string) => f.cases.map((c: any) => ({ ...c, name: c.name.replace(v, "<v>") }));
    expect(named(f101, "1.0.1")).toEqual(named(f10, "1.0.0"));
  });

  test("1.0.1's bundle entry: its manifest with ether.stremio, no hints route", async () => {
    const r = await handle101({ method: "POST", path: "/ether/debrid/hints", body: JSON.stringify({ candidates: [] }) });
    expect(r.status).toBe(404);
    const g = (await handle101({ method: "GET", path: "/manifest.json" })).body as any;
    expect([g.version, g.ether.stremio, g.ether.capabilities, g.ether.runtime.limits.poolSize]).toEqual(["1.0.1", true, ["stream_source"], 1]);
    expect((g.ether.settings.fields as any[]).map((f) => f.key)).toEqual(s101.fields.map((f: any) => f.key));
  });

  test("1.2.0 is 1.0.1 with its own description and 1.1.0's settings less the private switch, declaring only the search-time hints capability", () => {
    expect(m120.ether.capabilities).toEqual(["stream_source", "debrid_cache_hints_search"]);
    expect(m120.ether.capabilities).not.toContain("debrid_cache_hints");
    const strip = (m: any) => ({ ...m, version: "", description: "", ether: { ...m.ether, capabilities: [] } });
    expect(strip(m120)).toEqual(strip(m101));
    expect([m120.version, m120.ether.stremio]).toEqual(["1.2.0", true]);
    // Says first that a sponsor key is needed, then 1.1.0's description.
    expect(m120.description).toStartWith("Requires a DMM sponsor key");
    // 1.1.0's settings without the private switch (Ether leaves private torrents out of a search ask);
    // only the first switch's hint says a search, not a Play, sends the hashes.
    const hint = (f: any) => (f.key === "shareHashes" ? { ...f, hint: "" } : f);
    expect(s120.fields.map(hint)).toEqual(s11.fields.filter((f: any) => f.key !== "includePrivate").map(hint));
    expect((s120.fields.find((f: any) => f.key === "shareHashes") as any).hint).toBe("$t:share_hashes_search_hint");
    expect(f120).toEqual(f11);
  });

  test("1.2.0's bundle entry: its manifest, the hints route and the 1.0.1 search timing", async () => {
    const r = await handle120({ method: "POST", path: "/ether/debrid/hints", body: JSON.stringify({ candidates: [] }) });
    expect([r.status, r.body]).toEqual([200, { cached: {} }]);
    const g = (await handle120({ method: "GET", path: "/manifest.json" })).body as any;
    expect([g.version, g.ether.stremio, g.ether.capabilities, g.ether.runtime.limits.poolSize]).toEqual([
      "1.2.0",
      true,
      ["stream_source", "debrid_cache_hints_search"],
      1,
    ]);
    expect((g.ether.settings.fields as any[]).map((f) => f.key)).toEqual(s120.fields.map((f: any) => f.key));
    const one = rig({ version: "1.2.0" });
    await one.stream("movie", "tt0000001", { "X-Ether-Deadline": new Date(one.clock.t + 20_000).toISOString() });
    expect(one.sent.map((s) => s.timeoutMs)).toEqual([8_000]);
  });

  test("1.3.0 is 1.2.0 with its own version and the season flag; same settings, 1.2.0's fixtures plus a season lookup", () => {
    expect(m130.ether.contributes.source).toEqual({ ...m120.ether.contributes.source, season: true });
    const strip = (m: any) => ({ ...m, version: "", ether: { ...m.ether, contributes: {} } });
    expect(strip(m130)).toEqual(strip(m120));
    expect(m130.version).toBe("1.3.0");
    expect(s130).toEqual(s120);
    expect(f130.cases.slice(0, f120.cases.length)).toEqual(f120.cases);
    expect(f130.cases.slice(f120.cases.length)).toMatchObject([
      { method: "GET", path: "/stream/series/tt0000002:1:1.json", query: { season: "1" }, wantStatus: 200, wantFields: { streams: [] } },
    ]);
  });

  test("1.3.0's bundle entry: its manifest with the season flag, the hints route, 1.0.1's search timing and season errors", async () => {
    const r = await handle130({ method: "POST", path: "/ether/debrid/hints", body: JSON.stringify({ candidates: [] }) });
    expect([r.status, r.body]).toEqual([200, { cached: {} }]);
    const g = (await handle130({ method: "GET", path: "/manifest.json" })).body as any;
    expect([g.version, g.ether.stremio, g.ether.capabilities, g.ether.contributes.source.season]).toEqual([
      "1.3.0",
      true,
      ["stream_source", "debrid_cache_hints_search"],
      true,
    ]);
    const one = rig({ version: "1.3.0" });
    await one.stream("movie", "tt0000001", { "X-Ether-Deadline": new Date(one.clock.t + 20_000).toISOString() });
    expect(one.sent.map((s) => s.timeoutMs)).toEqual([8_000]);
  });

  test("1.3.1 is 1.3.0 with its own version: same manifest otherwise, settings and fixtures", () => {
    expect({ ...m131, version: "" }).toEqual({ ...m130, version: "" });
    expect(m131.version).toBe("1.3.1");
    expect(s131).toEqual(s130);
    expect(f131).toEqual(f130);
  });

  test("1.3.1's bundle entry: its manifest; offline with no key an empty answer without the flag", async () => {
    const g = (await handle131({ method: "GET", path: "/manifest.json" })).body as any;
    expect([g.version, g.ether.capabilities, g.ether.contributes.source.season]).toEqual(["1.3.1", ["stream_source", "debrid_cache_hints_search"], true]);
    // No key offline: the plugin is not set up, so no flag, as in 1.3.0.
    const res = await handle131({ method: "GET", path: "/stream/movie/tt0000001.json" });
    expect([res.status, res.body]).toEqual([200, { streams: [] }]);
  });

  test("1.0.0 fixtures include a direct hints POST answering 404", () => {
    expect(f10.cases.find((c: any) => c.path === "/ether/debrid/hints")).toMatchObject({ method: "POST", wantStatus: 404 });
  });

  test("the LICENSE carries the vendored SDK's notice", async () => {
    const text = await Bun.file(new URL("../LICENSE", import.meta.url)).text();
    expect(text).toContain("Copyright (c) 2026 natedoggio");
    expect(text).toContain("Ether plugin SDK");
    expect(text).toContain("638543695044d763363c7b55d73b6b5bca9bc571");
  });

  test("every $t: key has English copy, hints are one clause without dots", () => {
    const refs = JSON.stringify([m11, s11, m120, s120]).match(/\$t:[a-z_]+/g) ?? [];
    for (const r of refs) expect((en as Record<string, string>)[r.slice(3)]).toBeTruthy();
    for (const [k, v] of Object.entries(en)) {
      if (k.endsWith("_hint")) {
        expect(v.length).toBeLessThanOrEqual(120);
        expect(v.replace(/\.$/, "")).not.toContain(".");
      }
      expect(v).not.toMatch(/[—–!]|\b(simply|just|easily)\b/i);
    }
  });

  test("fixtures: 1.1.0 holds 1.0.0's cases (but the 404) plus the hints ones", () => {
    const names10 = f10.cases.filter((c: any) => c.path !== "/ether/debrid/hints").map((c: any) => c.name);
    const names11 = f11.cases.map((c: any) => c.name);
    expect(names11.slice(0, names10.length)).toEqual(names10);
    expect(f11.cases.slice(names10.length).every((c: any) => c.path === "/ether/debrid/hints")).toBe(true);
  });
});

describe("settings", () => {
  test("feed address must be https on DMM's host with no path", () => {
    expect(feedOrigin("https://debridmediamanager.com")).toBe("https://debridmediamanager.com");
    expect(feedOrigin("https://DebridMediaManager.com/")).toBe("https://debridmediamanager.com");
    for (const bad of [
      "http://debridmediamanager.com",
      "https://debridmediamanager.com.example.org",
      "https://x.debridmediamanager.com",
      "https://debridmediamanager.com:8443",
      "https://user@debridmediamanager.com",
      "https://debridmediamanager.com/api",
      "https://debridmediamanager.com?a=1",
      "https://example.org",
      "",
      42,
    ]) {
      expect(feedOrigin(bad)).toBe("");
    }
  });

  test("configure: field errors, never the key", async () => {
    const r = rig();
    // The SDK checks the schema (number range) first; the plugin's own rules follow.
    const range = await r.call("POST", "/ether/configure", { resultCap: 500, sponsorKey: "not-echoed" });
    expect(range.body).toEqual({ errors: { "/resultCap": "must be at most 200" } });
    const bad = await r.call("POST", "/ether/configure", {
      feedUrl: "https://example.org",
      services: ["rd", "pm"],
      resultCap: 15.5,
      sponsorKey: "not-echoed",
    });
    expect(bad.status).toBe(200);
    expect(Object.keys((bad.body as any).errors).sort()).toEqual(["/feedUrl", "/resultCap", "/services"]);
    expect(JSON.stringify([range.body, bad.body])).not.toContain("not-echoed");
    const ok = await r.call("POST", "/ether/configure", { services: ["tb"], resultCap: 200, shareHashes: true, feedPerMinute: 1, availabilityPerMinute: 25 });
    expect(ok.body).toEqual({ errors: {} });
    expect((await r.call("POST", "/ether/configure", { feedPerMinute: 21 })).body).toEqual({ errors: { "/feedPerMinute": "must be at most 20" } });
    expect((await r.call("POST", "/ether/configure", { availabilityPerMinute: 0 })).body).toEqual({ errors: { "/availabilityPerMinute": "must be at least 1" } });
    expect(validateSettings({ feedPerMinute: 2.5, availabilityPerMinute: 26 })).toEqual({
      "/feedPerMinute": "Choose a whole number from 1 to 20.",
      "/availabilityPerMinute": "Choose a whole number from 1 to 25.",
    });
    const empty = await r.call("POST", "/ether/configure", {});
    expect(empty.body).toEqual({ errors: {} });
  });

  test("normalize: defaults, clamps and canonical service order", () => {
    expect(normalizeSettings({})).toEqual({
      feedUrl: "https://debridmediamanager.com",
      services: ["rd", "ad"],
      resultCap: 100,
      feedPerMinute: 20,
      availabilityPerMinute: 25,
      shareHashes: false,
      includePrivate: false,
    });
    expect(normalizeSettings({ feedPerMinute: 50, availabilityPerMinute: -3 })).toMatchObject({ feedPerMinute: 20, availabilityPerMinute: 1 });
    expect(normalizeSettings({ services: ["tb", "rd"], resultCap: 3, shareHashes: "yes" })).toMatchObject({
      services: ["rd", "tb"],
      resultCap: 10,
      shareHashes: false,
    });
    expect(validateSettings({ services: [] })).toHaveProperty("/services");
  });
});
