// Document generator for tests/xml-fuzz.test.ts: valid pages in the strict
// reader's language, and mutations of them (test-side only).

export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NS_T = "http://torznab.com/schemas/2015/feed";
const NS_A = "http://www.w3.org/2005/Atom";
const IGNORED = ["pubDate", "lastBuildDate", "ttl", "generator", "category", "comments", "description", "language", "docs", "files", "grabs", "imdb", "imdbid", "tvdbid", "tmdbid", "season", "episode", "year", "genre", "tag", "minimumratio", "minimumseedtime", "uploadvolumefactor", "leechers", "publishdate", "pubdate", "image", "copyright", "webMaster", "managingEditor"];
const ATTR_NAMES = ["size", "seeders", "peers", "infohash", "magneturl", "cachedon", "downloadvolumefactor", "category", "files", "grabs", "imdbid", "tvdbid", "minimumratio", "x_1"];
/** Characters a mutation inserts or writes over: markup, quotes, white space of every kind, controls, non-characters, surrogates, BOM. */
const PALETTE = [
  "<", ">", "&", ";", '"', "'", "=", "/", "!", "?", "[", "]", "-", "#", "x", "X", "0", "1", "9", "a", "f", "F", ":", "_", ".",
  " ", "\t", "\r", "\n", "\r\n", "\f", "\v", " ", "\u0085", " ", "\u0000", "\u0001", "\u0008", "\u001f", "\u007f",
  "﻿", "￾", "￿", "\ud800", "\udc00", "😀", "\u{10000}", "\u{10ffff}", "é", "Ω", "]]>", "<!--", "-->",
  "<![CDATA[", "<?", "?>", "</", "/>", "&amp;", "&lt;", "&#", "&#x",
];
/** Numeric reference values at the edges of XML's Char production. */
const REF_VALUES = [0, 1, 8, 9, 0xa, 0xb, 0xc, 0xd, 0x1f, 0x20, 0x7f, 0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xfffd, 0xfffe, 0xffff, 0x10000, 0x10ffff, 0x110000, 0x7fffffff];
const PROTO = ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__", "isPrototypeOf"];

function refForms(v: number, pick: (n: number) => number): string {
  const pad = "0".repeat(pick(4) === 0 ? pick(12) : 0);
  switch (pick(5)) {
    case 0:
      return `&#${pad}${v};`;
    case 1:
      return `&#x${pad}${v.toString(16)};`;
    case 2:
      return `&#x${pad}${v.toString(16).toUpperCase()};`;
    case 3:
      return `&#X${v.toString(16)};`;
    default:
      return pick(2) ? `&#${v}` : `&#x${v.toString(16)}`; // no ";"
  }
}

/** A valid page in the strict reader's language (and well-formed XML). */
export function validPage(rnd: () => number, offset: number): string {
  const pick = (n: number) => Math.floor(rnd() * n);
  const one = <T>(xs: readonly T[]): T => xs[pick(xs.length)];
  const S = () => one(["", "", " ", "\n", "\r\n", "\t", "\n  ", "\r\n\t\t"]);
  const S1 = () => one([" ", " ", "\n", "\r\n", "\t", " \n\t"]);
  const q = () => (pick(3) === 0 ? "'" : '"');
  const attr = (n: string, v: string) => {
    const qq = q();
    return `${S1()}${n}${one(["", " ", "\t"])}=${one(["", " ", "\n"])}${qq}${v}${qq}`;
  };
  /** Text with references and non-ASCII, never "<", bare "&" or "]]>". */
  const text = (base: string) => {
    // Inserted between whole characters and references, never inside one.
    const t = base.match(/&[a-z]+;|[\s\S]/gu) ?? [];
    const k = pick(4);
    for (let i = 0; i < k; i++) {
      const at = pick(t.length + 1);
      const add = one(["&amp;", "&lt;", "&gt;", "&quot;", "&apos;", "&#46;", "&#x2e;", "&#0000046;", "&#x00002E;", "é", "Ω", "\u{1F600}", "&#x1F600;", "&#128512;", "]", "]]", "\t", "\r\n", "\r", "\n", "﻿", " ", "'", '"', ">"]);
      t.splice(at, 0, add);
    }
    return t.join("");
  };
  const attrText = (base: string) => text(base).replace(/["']/g, (c) => (c === '"' ? "&quot;" : "&apos;"));
  const decl = () => {
    let d = `<?xml${S1()}version${one(["", " "])}=${one(["", " "])}${(() => {
      const qq = q();
      return `${qq}1.0${qq}`;
    })()}`;
    if (pick(3)) d += `${S1()}encoding=${(() => {
      const qq = q();
      return `${qq}${one(["UTF-8", "utf-8", "Utf-8"])}${qq}`;
    })()}`;
    if (pick(4) === 0) d += `${S1()}standalone=${(() => {
      const qq = q();
      return `${qq}${one(["yes", "no"])}${qq}`;
    })()}`;
    return d + S() + "?>";
  };
  /** An empty element as the language has it: "/>" (no end tag). */
  const empty = (n: string, attrs = "") => `<${n}${attrs}${S()}/>`;
  const textEl = (n: string, v: string, attrs = "") => (v === "" && pick(2) ? `<${n}${attrs}${S()}/>` : `<${n}${attrs}>${v}</${n}${S()}>`);
  const atom = pick(2) === 0;
  const hashHex = () => Array.from({ length: 40 }, () => "0123456789abcdef"[pick(16)]).join("");
  const item = (k: number) => {
    const h = hashHex();
    const magnet = `magnet:?xt=urn:btih:${h}&amp;dn=Show.${k}`;
    const parts: string[] = [];
    parts.push(textEl("title", text(`Neutral.Show.S01E0${k}.R${pick(1000)}-GRP`)));
    if (pick(2)) parts.push(textEl("guid", h, pick(2) ? attr("isPermaLink", "false") : ""));
    if (pick(2)) parts.push(textEl("size", String(pick(10 ** 9)), ""));
    if (pick(2)) parts.push(textEl("link", magnet));
    if (pick(2)) parts.push(empty("enclosure", attr("url", magnet) + (pick(2) ? attr("length", String(pick(10 ** 9))) : "") + (pick(2) ? attr("type", "application/x-bittorrent") : "")));
    const names = ATTR_NAMES.filter(() => pick(2) === 0);
    for (const n of names) {
      const v = n === "infohash" ? h : n === "magneturl" ? magnet : n === "cachedon" ? one(["rd", "ad", "rd,ad"]) : attrText(String(pick(500)));
      parts.push(empty("torznab:attr", attr("name", n) + attr("value", v)));
      if (n === "category" && pick(2)) parts.push(empty("torznab:attr", attr("name", "category") + attr("value", String(5000 + pick(100)))));
    }
    for (let i = pick(3); i > 0; i--) {
      const n = one(IGNORED);
      parts.push(textEl(n, text("v"), n === "category" && pick(2) ? attr("domain", "x") : ""));
    }
    for (let i = parts.length - 1; i > 0; i--) {
      const j = pick(i + 1);
      [parts[i], parts[j]] = [parts[j], parts[i]];
    }
    return `<item${S()}>${parts.map((p) => S() + p).join("")}${S()}</item${S()}>`;
  };
  const kids: string[] = [];
  if (pick(2)) kids.push(textEl("title", text("DMM")));
  if (pick(2)) kids.push(textEl("description", text("Debrid Media Manager")));
  if (pick(3) === 0) kids.push(textEl("link", "https://debridmediamanager.com/"));
  if (pick(4) === 0) kids.push(textEl("language", "en-us"));
  if (atom && pick(2)) kids.push(empty("atom:link", attr("href", "https://x/api") + attr("rel", "self") + attr("type", "application/rss+xml")));
  for (let i = pick(3); i > 0; i--) kids.push(textEl(one(IGNORED), text("c")));
  const n = pick(5);
  const total = offset + n + pick(3) * pick(200);
  const resp = empty("torznab:response", (pick(4) === 0 ? attr("total", String(total)) + attr("offset", String(offset)) : attr("offset", String(offset)) + attr("total", String(total))));
  kids.splice(pick(kids.length + 1), 0, resp);
  for (let k = 1; k <= n; k++) kids.push(item(k));
  const rssAttrs = [attr("version", "2.0"), attr("xmlns:torznab", NS_T), ...(atom ? [attr("xmlns:atom", NS_A)] : [])];
  for (let i = rssAttrs.length - 1; i > 0; i--) {
    const j = pick(i + 1);
    [rssAttrs[i], rssAttrs[j]] = [rssAttrs[j], rssAttrs[i]];
  }
  return (
    (pick(10) === 0 ? "﻿" : "") +
    (pick(10) < 7 ? decl() + S() : S()) +
    `<rss${rssAttrs.join("")}${S()}>${S()}<channel${S()}>${kids.map((k) => S() + k).join("")}${S()}</channel${S()}>${S()}</rss${S()}>${S()}`
  );
}

/** One random mutation. */
export function mutate(doc: string, rnd: () => number, offset: number): string {
  const pick = (n: number) => Math.floor(rnd() * n);
  const one = <T>(xs: readonly T[]): T => xs[pick(xs.length)];
  const at = () => pick(doc.length + 1);
  /** A position just after one of `chars` (inside a tag, a reference, a value or the declaration). */
  const near = (chars: string) => {
    const spots: number[] = [];
    for (let i = 0; i < doc.length; i++) if (chars.includes(doc[i])) spots.push(i + 1);
    return spots.length ? one(spots) + pick(3) : at();
  };
  const ins = (i: number, s: string) => doc.slice(0, i) + s + doc.slice(i);
  const sub = (from: string | RegExp, to: any) => doc.replace(from, to);
  const itemStart = () => {
    const k = doc.indexOf("<item");
    return k < 0 ? doc.indexOf("</channel") : k;
  };
  const fakeItem = `<item><title>Other.Show.S01E01</title><torznab:attr name="infohash" value="${"f".repeat(40)}"/></item>`;
  switch (pick(46)) {
    case 0: return ins(at(), one(PALETTE));
    case 1: { const i = at(); return doc.slice(0, i) + doc.slice(i + 1 + pick(3)); }
    case 2: { const i = pick(doc.length); return doc.slice(0, i) + one(PALETTE) + doc.slice(i + 1); }
    case 3: return ins(near("<"), one(PALETTE));
    case 4: return ins(near("&"), one(PALETTE));
    case 5: return ins(near("\"'"), one(PALETTE));
    case 6: return ins(near("="), one(PALETTE));
    case 7: return doc.slice(0, at()); // cut anywhere
    case 8: return ins(near(">"), `<!-- ${one(["note", "a -- b", "<item>", "</item>"])} -->`);
    case 9: return ins(near(">"), `<![CDATA[${one(["x", "<item>", "]]", fakeItem])}]]>`);
    case 10: return ins(near(">"), `<?pi ${one(["x", "<item>"])}?>`);
    case 11: return sub(/\?>|^/, (m) => m + `<!DOCTYPE rss [<!ENTITY e "x">]>`) ;
    case 12: return ins(near(">"), one(["&nbsp;", "&e;", "&AMP;", "&amp", "& ", "&#;", "&#x;", "&;", "&lt", "&apos;", "&#38;", "&#x26;"]));
    case 13: return ins(near(">"), "]]>");
    case 14: { const i = itemStart(); return ins(i, `<catalog xmlns="urn:example:catalog">${fakeItem}</catalog>`); }
    case 15: return sub("</item>", fakeItem + "</item>");
    case 16: return ins(itemStart(), `<extra>${fakeItem}</extra>`);
    case 17: return ins(itemStart(), `<torznab:response offset="${offset}" total="9"/>`);
    case 18: return sub("</item>", `<torznab:response offset="${offset}" total="9"/></item>`);
    case 19: return sub(/offset=(["'])\d+\1/, `offset="${offset + one([1, -1, 100])}"`);
    case 20: return sub("</item>", `<torznab:attr name="infohash" value="${"e".repeat(40)}"/></item>`);
    case 21: return sub("</item>", "");
    case 22: return sub("</channel", "</channel><channel></channel");
    case 23: return doc + one(["<rss/>", "x", "<!-- c -->", "<?pi?>", "﻿", " \r\n", "\u0000"]);
    case 24: return ins(near(">"), String.fromCodePoint(one([0, 1, 8, 0xb, 0xc, 0x1f, 0x7f, 0x85, 0xa0, 0xfeff, 0xfffe, 0xffff, 0xe000, 0xfffd, 0x10000, 0x10ffff])));
    case 25: return ins(near(">"), one(["\ud800", "\udc00", "􏿿", "\ud800\ud800"]));
    case 26: return ins(near(">"), refForms(one(REF_VALUES), pick));
    case 27: return ins(near("&\"'"), refForms(one(REF_VALUES), pick));
    case 28: return sub(/version=/, one([" version=", "\fversion=", "\vversion=", "  version="]));
    case 29: return sub(/(<\?xml[^?]*?)(\?>)/, `$1 ${one(['encoding="UTF-16"', 'encoding="ISO-8859-1"', 'encoding="utf8"', 'encoding="UTF-8 "', 'encoding=""', 'standalone="maybe"', 'version="1.1"', 'encoding="UTF-8" encoding="UTF-8"'])}$2`);
    case 30: return sub(/<\?xml[^>]*\?>/, one(['<?xml version="1.1"?>', "<?xml?>", '<?xml version="1.0" ?>', "<?xml version='1.0\"?>", '<?xml  version="1.0"standalone="no"?>', '<?XML version="1.0"?>', '<?xml-stylesheet href="a"?>', ' <?xml version="1.0"?>']));
    case 31: { const i = near("\"'"); const c = doc[i - 1]; return c === '"' || c === "'" ? doc.slice(0, i - 1) + (c === '"' ? "'" : '"') + doc.slice(i) : doc; }
    case 32: return sub(/<(item|enclosure|torznab:attr|guid|rss|channel)(\s|>|\/)/, (m, n, e) => `<${n} ${one(["name", "url", "a", "version", "isPermaLink", "xml:lang"])}="1"${e}`);
    case 33: return sub(/<(channel|item|rss)(\s|>)/, (m, n, e) => `<${n} ${one([`xmlns:torznab="urn:other"`, `xmlns="urn:x"`, `xmlns:torznab=""`, `xmlns:atom="${NS_A}"`, `xmlns:x="urn:x"`])}${e}`);
    case 34: return sub(/<item(\s|>)/, (m, e) => `<x:item xmlns:x="urn:x"${e}`);
    case 35: return sub(/<title>/, `<${one(PROTO)}${pick(2) ? ` ${one(PROTO)}="1"` : ""}/><title>`);
    case 36: return sub(/<item>/, `<item ${one(PROTO)}="1">`);
    case 37: return sub(/<title>/, `<${"n".repeat(60 + pick(20))}/><title>`);
    case 38: return sub(/<(title|item|channel|rss|size|link)([\s>])/, (m, n, e) => `<${n[0].toUpperCase()}${n.slice(1)}${e}`);
    case 39: return sub(/total=(["'])\d+\1/, `total="${one(["", "+5", " 5", "5 ", "1e3", "-1", "0x10", "9999999999", "&#53;"])}"`);
    case 40: return sub(/name=(["'])[a-z_0-9]+\1/, `name="${one(["InfoHash", "", "1x", "a".repeat(33), "x-y", "constructor", "__proto__", "info hash"])}"`);
    case 41: return sub(/(<torznab:attr[^>]*?)(\s*\/>)/, `$1 value="dup"$2`);
    case 42: return ins(near(">"), "</item>");
    case 43: return sub(/<\/(title|size|link)>/, (m, n) => `</${n}x>`);
    case 44: return sub(/(<rss[^>]*)>/, "$1/>");
    default: return ins(near(">"), `<${one(["image", "size", "title", "torznab:attr", "atom:link", "newznab:attr"])}>${one(["", "x", "<url>u</url>"])}</${one(["image", "size", "title"])}>`);
  }
}

