// Differential fuzz of the strict reader (src/strict.ts) against a conformant
// XML 1.0 parser: Python's expat through xml.etree (tests/xml-oracle.py, run
// as a batch subprocess; test-side only, not in the package). Property, for
// every generated document: if the strict reader accepts it, the oracle
// parses it to completion (feed and close) without error, and the oracle's
// rss/channel/item elements (title, size and link text, enclosure
// attributes, torznab:attr name/value pairs in order, IMDb ids) and its
// response offset/total equal the strict reader's. (Round 4: the reader
// accepts only whole documents; a document cut short is refused.)
//
// Documents start from valid pages in the reader's language and get 1-3
// random mutations. Seeded; DMM_FUZZ_N sets the count (default 20,000; the
// recorded long run used 200,000), DMM_FUZZ_SEED the seed, DMM_FUZZ_DIR where
// the batch files go (default a fresh folder under the system temp folder).

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, unlinkSync, writeFileSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strictCheck, type StrictPage } from "../src/strict.ts";
import { mutate, rng, validPage } from "./xml-gen.ts";

const N = Number(process.env.DMM_FUZZ_N ?? 20_000);
const SEED = Number(process.env.DMM_FUZZ_SEED ?? 20261207);
const BATCH = 10_000;

interface Job {
  id: number;
  doc: string;
  offset: number;
  strict: ReturnType<typeof strictCheck>;
}

function rawOf(p: StrictPage) {
  return p.raw.map((it) => ({
    texts: Object.fromEntries([...it.texts].sort()),
    enclosure: it.enclosure ? Object.fromEntries([...it.enclosure].sort()) : null,
    attrs: it.attrs,
    imdb: it.imdb,
  }));
}
const sortObj = (o: Record<string, unknown> | null) => (o ? Object.fromEntries(Object.entries(o).sort()) : null);

/** Runs the oracle on a few documents (whole mode). */
function oracleOk(docs: string[]): boolean[] {
  const dir = mkdtempSync(join(process.env.DMM_FUZZ_DIR ?? tmpdir(), "dmm-oracle-"));
  const inPath = join(dir, "in.jsonl");
  const outPath = join(dir, "out.jsonl");
  writeFileSync(inPath, docs.map((doc, id) => JSON.stringify({ id, doc, mode: "whole" })).join("\n") + "\n");
  const run = Bun.spawnSync(["python3", "-I", new URL("./xml-oracle.py", import.meta.url).pathname, inPath, outPath]);
  if (run.exitCode !== 0) throw new Error(`oracle failed: ${run.stderr}`);
  const out = readFileSync(outPath, "utf8").trim().split("\n").map((l) => JSON.parse(l).ok as boolean);
  unlinkSync(inPath);
  unlinkSync(outPath);
  rmdirSync(dir);
  return out;
}

describe("strict reader vs a conformant XML 1.0 parser (expat): differential fuzz", () => {
  test("the oracle itself: it refuses what XML 1.0 refuses (the review documents) and reads what it allows", () => {
    const ok = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><torznab:response offset="0" total="1"/><item><title>A&#0000046;B</title></item></channel></rss>`;
    const bad = [
      ok.replace("A&#0000046;B", "A&#x1;B"), ok.replace("A&#0000046;B", "A\u0001B"), ok.replace("<?xml version", "<?xml\u00a0version"),
      ok.replace("A&#0000046;B", "A&#xfffe;B"), ok.replace("<?xml version", "<?xml\u000cversion"), ok.replace("A&#0000046;B", "A&nbsp;B"),
      ok.replace("A&#0000046;B", "A]]>B"), ok.replace("<item>", "<item><!-- a -- b -->"), ok.replace("<item>", "<x:item>").replace("</item>", "</x:item>"),
    ];
    expect(oracleOk([ok, ...bad])).toEqual([true, ...bad.map(() => false)]);
  });

  test(`${N} mutated documents (seed ${SEED})`, () => {
    const py = Bun.spawnSync(["python3", "-I", "-c", "import xml.parsers.expat as e; print(e.EXPAT_VERSION)"]);
    if (py.exitCode !== 0) throw new Error("python3 with expat is needed for this test");
    const dir = process.env.DMM_FUZZ_DIR ?? mkdtempSync(join(tmpdir(), "dmm-fuzz-"));
    const oracle = new URL("./xml-oracle.py", import.meta.url).pathname;
    console.log(`xml fuzz: seed ${SEED}, ${N} documents, oracle ${String(py.stdout).trim()}`);
    const rnd = rng(SEED);
    const tally = { accepted: 0, rejected: 0, oracleRejectedButAccepted: 0, itemMismatches: 0, responseMismatches: 0, oracleAcceptedButRejected: 0, acceptedItems: 0, mutated: 0, valid: 0, mutatedAccepted: 0 };
    const problems: string[] = [];
    for (let from = 0; from < N; from += BATCH) {
      const jobs: Job[] = [];
      for (let id = from; id < Math.min(N, from + BATCH); id++) {
        const offset = [0, 100, 200][Math.floor(rnd() * 3)];
        let doc = validPage(rnd, offset);
        // Most documents get 1-3 mutations; some stay valid so the acceptance side is exercised.
        const m = rnd() < 0.15 ? 0 : 1 + Math.floor(rnd() * 3);
        for (let k = 0; k < m; k++) doc = mutate(doc, rnd, offset);
        if (m > 0) tally.mutated++;
        else tally.valid++;
        const strict = strictCheck(doc, offset);
        if (m > 0 && !("bad" in strict)) tally.mutatedAccepted++;
        jobs.push({ id, doc, offset, strict });
      }
      const inPath = join(dir, `fuzz-${SEED}-${from}.in.jsonl`);
      const outPath = join(dir, `fuzz-${SEED}-${from}.out.jsonl`);
      writeFileSync(inPath, jobs.map((j) => JSON.stringify({ id: j.id, doc: j.doc, mode: "whole" })).join("\n") + "\n");
      const run = Bun.spawnSync(["python3", "-I", oracle, inPath, outPath]);
      if (run.exitCode !== 0) throw new Error(`oracle failed: ${run.stderr}`);
      const results = readFileSync(outPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      unlinkSync(inPath);
      unlinkSync(outPath);
      expect(results.length).toBe(jobs.length);
      for (let k = 0; k < jobs.length; k++) {
        const j = jobs[k];
        const o = results[k];
        expect(o.id).toBe(j.id);
        if ("bad" in j.strict) {
          tally.rejected++;
          if (o.ok) tally.oracleAcceptedButRejected++;
          continue;
        }
        tally.accepted++;
        tally.acceptedItems += j.strict.items.length;
        const ctx = `seed ${SEED} doc ${j.id}: ${JSON.stringify(j.doc).slice(0, 4000)}`;
        if (!o.ok) {
          tally.oracleRejectedButAccepted++;
          if (problems.length < 5) problems.push(`oracle rejects (${o.err}) what the reader accepts: ${ctx}`);
          continue;
        }
        const mine = rawOf(j.strict);
        const theirs = o.items.map((it: any) => ({ texts: sortObj(it.texts), enclosure: sortObj(it.enclosure), attrs: it.attrs, imdb: it.imdb }));
        if (!Bun.deepEquals(mine, theirs)) {
          tally.itemMismatches++;
          if (problems.length < 5) problems.push(`items differ: ${JSON.stringify(mine).slice(0, 800)} vs ${JSON.stringify(theirs).slice(0, 800)}: ${ctx}`);
        }
        const resp = j.strict.response ?? null;
        if (!Bun.deepEquals(resp, o.response === null ? null : sortObj(o.response))) {
          tally.responseMismatches++;
          if (problems.length < 5) problems.push(`response differs: ${JSON.stringify(resp)} vs ${JSON.stringify(o.response)}: ${ctx}`);
        }
      }
    }
    if (process.env.DMM_FUZZ_DIR === undefined) rmdirSync(dir);
    console.log(`xml fuzz tally: ${JSON.stringify(tally)}`);
    expect(problems).toEqual([]);
    expect([tally.oracleRejectedButAccepted, tally.itemMismatches, tally.responseMismatches]).toEqual([0, 0, 0]);
    // The run exercised both sides: valid pages accepted with items, mutated ones refused.
    expect(tally.accepted).toBeGreaterThan(N * 0.12);
    expect(tally.rejected).toBeGreaterThan(N * 0.5);
    expect(tally.acceptedItems).toBeGreaterThan(N * 0.2);
  }, 900_000);
});
