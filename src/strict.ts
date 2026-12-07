// 1.3.1: a fail-closed reading of one Torznab page, used only to decide which
// rows of a season lookup cut short may be answered with "incomplete": true.
// Every other answer reads pages with torznab.ts (1.3.0's parser, unchanged).
//
// It accepts a small language of well-formed XML 1.0 documents in the shape
// of DMM's feed (the layout read live on 2026-11-28, as tests/helpers.ts
// reproduces it) and refuses everything else: then the page is a gap and
// the lookup answers what 1.3.0 answers. The language:
//   - every character a legal XML Char (#x9 #xA #xD #x20-#xD7FF #xE000-#xFFFD
//     #x10000-#x10FFFF); white space is S (space, tab, CR, LF) only;
//   - an optional byte order mark, an optional XML declaration (version 1.0,
//     optional encoding UTF-8 in any case, optional standalone yes or no),
//     white space, one <rss>, white space; no comment, processing
//     instruction, DOCTYPE or CDATA section anywhere;
//   - references only to amp lt gt quot apos and to legal characters (decimal
//     or hex with a lower-case x, any number of leading zeros);
//   - attribute values quoted, without "<"; no attribute twice;
//   - <rss version="2.0" xmlns:torznab="…/2015/feed" [xmlns:atom="…/Atom"]>
//     holding one <channel>; namespaces only there, nothing else bound;
//   - channel children: item; exactly one empty torznab:response (offset,
//     total); empty atom:link (href rel type, with the atom namespace); and
//     text elements from TEXT (ignored);
//   - item children, directly inside the item: text elements from TEXT
//     (title exactly once and not blank, size and link at most once; the
//     rest ignored), at most one empty enclosure (url length type), and empty
//     torznab:attr (name, value) whose name matches ATTR_NAME (size,
//     infohash, magneturl and cachedon at most once each; the rest ignored);
//   - a text element holds character data only (no element), and carries
//     no attribute but isPermaLink or domain;
//   - element and attribute names are matched as exact strings.
// A document that stops early is refused ("cut"): only whole documents count.
// Each item also reports the IMDb ids it names (torznab:attr or text element
// imdb / imdbid), so a caller can refuse a page naming another title.

import { normalizeHash, type FeedItem } from "./torznab.ts";

/** Why a page is refused: a word naming the rule (tests read it to see which rule refused a page). */
export type ReaderReason = string;

/** An item's fields as read, before torznab.ts's derivation (tests compare them with an XML parser). */
export interface RawItem {
  /** title, size and link as read (references decoded, line ends normalised), when present. */
  texts: Map<string, string>;
  /** The enclosure's attributes (normalised), when there is one. */
  enclosure?: Map<string, string>;
  /** Every torznab:attr, in document order: [name, value]. */
  attrs: Array<[string, string]>;
  /** The values of imdb / imdbid torznab:attrs and text elements, in document order. */
  imdb: string[];
}

export interface StrictPage {
  /** Every closed item, in document order, derived as torznab.ts derives it. */
  items: FeedItem[];
  /** The same items' fields as read. */
  raw: RawItem[];
  /** The total of the one torznab:response, when it was read. */
  total?: number;
  /** That element's attributes as read. */
  response?: { offset: string; total: string };
}

export interface StrictBad {
  bad: ReaderReason;
  /** The offending element or attribute name (or torznab:attr name) as the feed had it; callers that show it must map it. */
  name?: string;
  /** Items closed before the refusal. */
  items: number;
}

const NS_TORZNAB = "http://torznab.com/schemas/2015/feed";
const NS_ATOM = "http://www.w3.org/2005/Atom";

/** A character outside XML 1.0's Char production (lone surrogates included: the u flag reads code points). */
const NOT_CHAR = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

/** Simple text elements accepted in the channel and in an item; only an item's title, size and link are read. */
export const IGNORED_TEXT = [
  "pubdate", "lastbuilddate", "ttl", "generator", "category", "comments", "description", "language", "docs", "image",
  "managingeditor", "webmaster", "copyright", "files", "grabs", "imdb", "imdbid", "tvdbid", "tmdbid", "season", "episode",
  "year", "genre", "tag", "minimumratio", "minimumseedtime", "uploadvolumefactor", "leechers", "publishdate",
  "pubDate", "lastBuildDate", "managingEditor", "webMaster", "publishDate",
] as const;

type Kind = "rss" | "channel" | "item" | "response" | "atom-link" | "text" | "enclosure" | "attr";
interface Spec {
  kind: Kind;
  attrs: ReadonlySet<string>;
}
const NONE: ReadonlySet<string> = new Set();
const TEXT_ATTRS: ReadonlySet<string> = new Set(["isPermaLink", "domain"]);
const textSpecs = (names: readonly string[]): Array<[string, Spec]> => names.map((n) => [n, { kind: "text", attrs: TEXT_ATTRS }]);

const ROOT: ReadonlyMap<string, Spec> = new Map([["rss", { kind: "rss", attrs: new Set(["version", "xmlns:torznab", "xmlns:atom"]) }]]);
const RSS: ReadonlyMap<string, Spec> = new Map([["channel", { kind: "channel", attrs: NONE }]]);
const CHANNEL: ReadonlyMap<string, Spec> = new Map<string, Spec>([
  ["item", { kind: "item", attrs: NONE }],
  ["torznab:response", { kind: "response", attrs: new Set(["offset", "total"]) }],
  ["atom:link", { kind: "atom-link", attrs: new Set(["href", "rel", "type"]) }],
  ...textSpecs(["title", "description", "link", "language", ...IGNORED_TEXT]),
]);
const ITEM: ReadonlyMap<string, Spec> = new Map<string, Spec>([
  ["enclosure", { kind: "enclosure", attrs: new Set(["url", "length", "type"]) }],
  ["torznab:attr", { kind: "attr", attrs: new Set(["name", "value"]) }],
  ...textSpecs(["title", "guid", "link", "comments", "pubDate", "size", "description", "category", ...IGNORED_TEXT]),
]);
/** Item text elements read (at most once each). */
const ITEM_READ: ReadonlySet<string> = new Set(["title", "size", "link"]);
/** torznab:attr names: any of this form; those read at most once each. */
const ATTR_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const ATTR_READ: ReadonlySet<string> = new Set(["size", "infohash", "magneturl", "cachedon"]);
const ENTITIES: ReadonlyMap<string, string> = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"]]);
const ENTITY_NAMES = [...ENTITIES.keys()];
const DIGITS = /^\d{1,9}$/;

class Bad {
  constructor(readonly reason: ReaderReason, readonly name?: string) {}
}
/** Names whose values are IMDb ids (torznab:attr name or item text element). */
const IMDB_NAMES: ReadonlySet<string> = new Set(["imdb", "imdbid"]);

const isChar = (c: number) =>
  c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || (c >= 0x10000 && c <= 0x10ffff);

function nonNegInt(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw.trim())) return undefined;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : undefined;
}

function hashFromMagnet(magnet: string): string {
  const m = /[?&]xt=urn:btih:([A-Za-z0-9]+)/i.exec(magnet || "");
  return m ? normalizeHash(m[1]) : "";
}

/** The item as torznab.ts derives it from the same fields. */
function derive(raw: RawItem, read: ReadonlyMap<string, string>): FeedItem {
  const title = (raw.texts.get("title") ?? "").trim();
  if (!title) throw new Bad("no-title");
  let size = nonNegInt(raw.texts.get("size")) ?? 0;
  let magnet = "";
  let infoHash = "";
  let cachedOn: string | undefined;
  if (raw.enclosure) {
    const len = nonNegInt(raw.enclosure.get("length"));
    if (!size && len) size = len;
    const url = raw.enclosure.get("url") ?? "";
    if (/^magnet:/i.test(url)) magnet = url;
  }
  for (const [name, v] of read) {
    const value = v.trim();
    if (name === "infohash") infoHash = normalizeHash(value) || infoHash;
    else if (name === "magneturl") {
      if (!magnet) magnet = value;
    } else if (name === "size") {
      const n = nonNegInt(value);
      if (n) size = n;
    } else if (name === "cachedon") cachedOn = value;
  }
  if (!infoHash) infoHash = hashFromMagnet(magnet) || hashFromMagnet((raw.texts.get("link") ?? "").trim());
  const item: FeedItem = { title, infoHash, size };
  if (cachedOn !== undefined) item.cachedOn = cachedOn;
  return item;
}

/** The page in the language, or undefined when it is not. `offset` is the offset asked for. */
export function strictPage(xml: string, offset: number): StrictPage | undefined {
  const r = strictCheck(xml, offset);
  return "bad" in r ? undefined : r;
}

/** strictPage with the reason for a refusal. Throws only on a fault of its own (callers fail closed). */
export function strictCheck(xml: string, offset: number): StrictPage | StrictBad {
  const page: StrictPage = { items: [], raw: [] };
  try {
    readDocument(xml, offset, page);
  } catch (e) {
    if (e instanceof Bad) return { bad: e.reason, ...(e.name !== undefined ? { name: e.name } : {}), items: page.items.length };
    throw e;
  }
  return page;
}

interface Tag {
  name: string;
  spec: Spec;
  attrs: Map<string, string>;
  empty: boolean;
}

function readDocument(s: string, offset: number, page: StrictPage): void {
  if (typeof s !== "string") throw new Bad("char");
  if (NOT_CHAR.test(s)) throw new Bad("char");
  const n = s.length;
  let i = 0;

  /** The character at the cursor; the end of input is a cut. */
  const at = (): string => {
    if (i >= n) throw new Bad("cut");
    return s[i];
  };
  /** Exactly `t` (a cut when the input ends inside it). */
  const lit = (t: string, reason: ReaderReason, name?: string): void => {
    for (let k = 0; k < t.length; k++, i++) {
      if (i >= n) throw new Bad("cut");
      if (s.charCodeAt(i) !== t.charCodeAt(k)) throw new Bad(reason, name);
    }
  };
  /** S: space, tab, CR, LF. Returns how many. */
  const ws = (): number => {
    const from = i;
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
    return i - from;
  };
  /** One of `options` in quotes (the XML declaration's values). */
  const quoted = (options: readonly string[], anyCase: boolean): void => {
    const q = at();
    if (q !== '"' && q !== "'") throw new Bad("xml-decl");
    i++;
    const from = i;
    for (;;) {
      const part = anyCase ? s.slice(from, i).toLowerCase() : s.slice(from, i);
      if (!options.some((o) => o.startsWith(part))) throw new Bad("xml-decl");
      if (at() === q) break;
      i++;
    }
    const v = anyCase ? s.slice(from, i).toLowerCase() : s.slice(from, i);
    if (!options.includes(v)) throw new Bad("xml-decl");
    i++;
  };
  const eqDecl = (): void => {
    ws();
    lit("=", "xml-decl");
    ws();
  };
  const xmlDecl = (): void => {
    lit("<?xml", "processing-instruction");
    if (ws() === 0) {
      at();
      throw new Bad("xml-decl");
    }
    lit("version", "xml-decl");
    eqDecl();
    quoted(["1.0"], false);
    let w = ws();
    if (w > 0 && at() === "e") {
      lit("encoding", "xml-decl");
      eqDecl();
      quoted(["utf-8"], true);
      w = ws();
    }
    if (w > 0 && at() === "s") {
      lit("standalone", "xml-decl");
      eqDecl();
      quoted(["yes", "no"], false);
      ws();
    }
    lit("?>", "xml-decl");
  };

  /** After "&": one of the five entities or a reference to a legal character; its text. */
  const ref = (): string => {
    i++;
    if (at() === "#") {
      i++;
      const hex = at() === "x";
      if (hex) i++;
      let v = 0;
      let digits = 0;
      for (;;) {
        const c = at().charCodeAt(0);
        const d = c >= 0x30 && c <= 0x39 ? c - 0x30 : hex && c >= 0x61 && c <= 0x66 ? c - 0x57 : hex && c >= 0x41 && c <= 0x46 ? c - 0x37 : -1;
        if (d < 0) break;
        v = v * (hex ? 16 : 10) + d;
        digits++;
        i++;
        if (v > 0x10ffff) throw new Bad("char-ref");
      }
      if (digits === 0 || s[i] !== ";") throw new Bad("char-ref");
      i++;
      if (!isChar(v)) throw new Bad("char-ref");
      return String.fromCodePoint(v);
    }
    const from = i;
    for (;;) {
      const part = s.slice(from, i);
      if (!ENTITY_NAMES.some((e) => e.startsWith(part))) throw new Bad("entity");
      if (at() === ";") break;
      i++;
    }
    const v = ENTITIES.get(s.slice(from, i));
    if (v === undefined) throw new Bad("entity");
    i++;
    return v;
  };

  /** Character data up to the next "<": references decoded, line ends normalised (XML 1.0 section 2.11); no "]]>". */
  const chars = (): string => {
    let out = "";
    let from = i;
    for (;;) {
      if (i >= n) throw new Bad("cut");
      const c = s.charCodeAt(i);
      if (c === 0x3c) return out + s.slice(from, i);
      if (c === 0x26) {
        out += s.slice(from, i) + ref();
        from = i;
      } else if (c === 0x0d) {
        out += s.slice(from, i) + "\n";
        i++;
        if (at() === "\n") i++;
        from = i;
      } else {
        if (c === 0x5d && s.startsWith("]]>", i)) throw new Bad("cdata-end");
        i++;
      }
    }
  };

  /** A quoted attribute value: references decoded, white space normalised (XML 1.0 section 3.3.3, CDATA type). */
  const attValue = (name: string): string => {
    const q = at();
    if (q !== '"' && q !== "'") throw new Bad("unquoted-attr", name);
    i++;
    let out = "";
    let from = i;
    for (;;) {
      const c = at();
      if (c === q) {
        out += s.slice(from, i);
        i++;
        return out;
      }
      if (c === "<") throw new Bad("lt-in-attr", name);
      if (c === "&") {
        out += s.slice(from, i) + ref();
        from = i;
      } else if (c === "\r") {
        out += s.slice(from, i) + " ";
        i++;
        if (at() === "\n") i++;
        from = i;
      } else if (c === "\t" || c === "\n") {
        out += s.slice(from, i) + " ";
        i++;
        from = i;
      } else i++;
    }
  };

  /** A name up to white space, "=", "/" or ">"; exactly one of `names`. */
  const name = (names: { has(k: string): boolean }, reason: ReaderReason): string => {
    const from = i;
    for (;;) {
      if (i >= n) throw new Bad("cut");
      const c = s.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x3d || c === 0x2f || c === 0x3e) break;
      i++;
      if (i - from > 64) throw new Bad(reason, s.slice(from, i));
    }
    const got = s.slice(from, i);
    if (!names.has(got)) throw new Bad(reason, got);
    return got;
  };

  /** After "<" of a start tag: the element (one of `children`), its attributes, and whether it is empty ("/>"). */
  const openTag = (children: ReadonlyMap<string, Spec>, reason: ReaderReason): Tag => {
    const nm = name(children, reason);
    const spec = children.get(nm)!;
    const attrs = new Map<string, string>();
    for (;;) {
      const w = ws();
      const c = at();
      if (c === ">") {
        i++;
        return { name: nm, spec, attrs, empty: false };
      }
      if (c === "/") {
        i++;
        lit(">", "bad-tag", nm);
        return { name: nm, spec, attrs, empty: true };
      }
      if (w === 0) throw new Bad("bad-tag", nm);
      const an = name(spec.attrs, "unknown-xml-attr");
      if (attrs.has(an)) throw new Bad("dup-xml-attr", an);
      ws();
      lit("=", "bad-attr", an);
      ws();
      attrs.set(an, attValue(an));
    }
  };

  /** At "<": "close" after "</", "open" after "<" of a start tag; a comment, CDATA, DOCTYPE or PI is refused. */
  const markup = (): "open" | "close" => {
    lit("<", "stray-text");
    const c = at();
    if (c === "/") {
      i++;
      return "close";
    }
    if (c === "!") throw new Bad(s.startsWith("!--", i) ? "comment" : s.startsWith("![CDATA[", i) ? "cdata" : s.startsWith("!DOCTYPE", i) ? "doctype" : "declaration");
    if (c === "?") throw new Bad("processing-instruction");
    return "open";
  };
  /** After "</": the end tag of `nm`. */
  const close = (nm: string): void => {
    lit(nm, "mismatched-close");
    ws();
    lit(">", "mismatched-close");
  };
  /** A text element's content and end tag (none when empty). */
  const textElement = (t: Tag): string => {
    if (t.empty) return "";
    const v = chars();
    if (markup() === "open") throw new Bad("element-in-text", t.name);
    close(t.name);
    return v;
  };

  const item = (): void => {
    const texts = new Map<string, string>();
    const read = new Map<string, string>();
    const attrs: Array<[string, string]> = [];
    const imdb: string[] = [];
    let enclosure: Map<string, string> | undefined;
    for (;;) {
      ws();
      if (markup() === "close") {
        close("item");
        break;
      }
      const t = openTag(ITEM, "unknown-item-child");
      if (t.spec.kind === "enclosure") {
        if (!t.empty || enclosure) throw new Bad("enclosure");
        enclosure = t.attrs;
      } else if (t.spec.kind === "attr") {
        const nm = t.attrs.get("name");
        const v = t.attrs.get("value");
        if (!t.empty || nm === undefined || v === undefined) throw new Bad("attr-shape");
        if (!ATTR_NAME.test(nm)) throw new Bad("attr-name", nm);
        if (ATTR_READ.has(nm)) {
          if (read.has(nm)) throw new Bad("dup-attr-name", nm);
          read.set(nm, v);
        }
        attrs.push([nm, v]);
        if (IMDB_NAMES.has(nm)) imdb.push(v);
      } else {
        const v = textElement(t);
        if (IMDB_NAMES.has(t.name)) imdb.push(v);
        if (ITEM_READ.has(t.name)) {
          if (texts.has(t.name)) throw new Bad("dup-item-child", t.name);
          texts.set(t.name, v);
        }
      }
    }
    const raw: RawItem = { texts, attrs, imdb, ...(enclosure ? { enclosure } : {}) };
    page.items.push(derive(raw, read));
    page.raw.push(raw);
  };

  const channel = (atom: boolean): void => {
    let responses = 0;
    for (;;) {
      ws();
      if (markup() === "close") {
        close("channel");
        break;
      }
      const t = openTag(CHANNEL, "unknown-channel-child");
      if (t.spec.kind === "item") {
        if (t.empty) throw new Bad("empty-item");
        item();
      } else if (t.spec.kind === "response") {
        if (!t.empty) throw new Bad("response-shape");
        if (++responses > 1) throw new Bad("second-response");
        const o = t.attrs.get("offset");
        const tot = t.attrs.get("total");
        if (o === undefined || tot === undefined) throw new Bad("response-shape");
        if (!DIGITS.test(o) || Number(o) !== offset) throw new Bad("offset-echo");
        if (!DIGITS.test(tot)) throw new Bad("total-value");
        page.total = Number(tot);
        page.response = { offset: o, total: tot };
      } else if (t.spec.kind === "atom-link") {
        if (!t.empty || !atom) throw new Bad("atom-link");
      } else textElement(t);
    }
    if (responses !== 1) throw new Bad("no-response");
  };

  if (s.charCodeAt(0) === 0xfeff) i = 1;
  if (s.startsWith("<?", i)) xmlDecl();
  ws();
  if (markup() === "close") throw new Bad("root");
  const root = openTag(ROOT, "root");
  if (root.empty) throw new Bad("root");
  if (root.attrs.get("version") !== "2.0") throw new Bad("rss-attr", "version");
  if (root.attrs.get("xmlns:torznab") !== NS_TORZNAB) throw new Bad("rss-attr", "xmlns:torznab");
  const atom = root.attrs.has("xmlns:atom");
  if (atom && root.attrs.get("xmlns:atom") !== NS_ATOM) throw new Bad("rss-attr", "xmlns:atom");
  ws();
  if (markup() === "close") throw new Bad("no-channel");
  if (openTag(RSS, "unknown-rss-child").empty) throw new Bad("empty-channel");
  channel(atom);
  ws();
  if (markup() === "open") throw new Bad("after-channel");
  close("rss");
  ws();
  if (i < n) throw new Bad("after-rss");
}
