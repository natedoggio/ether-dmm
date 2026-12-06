// A small hand-written reader for DMM's Torznab XML. The hosted runtime has
// no DOM parser, and the SDK's feed helper drops torznab:attr elements, so
// this reads exactly what the plugin needs: title, info hash, size, DMM's
// cachedon attribute, the response total and an <error code=…>. DMM's docs
// say each item's download is a magnet built from the info hash but do not
// list the item's elements, so the hash is read from an infohash attribute,
// the enclosure, a magneturl attribute or the link, and the size from a size
// element, a size attribute or the enclosure length. Seeders are not read:
// DMM's are synthetic (100 when cached, 1 when not).

const MAX_XML_CHARS = 4 * 1024 * 1024;
const MAX_ITEMS = 200;
const HEX40 = /^[0-9a-fA-F]{40}$/;
const BASE32_32 = /^[A-Z2-7]{32}$/i;
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export interface FeedItem {
  title: string;
  infoHash: string;
  size: number;
  /** Raw cachedon attribute ("rd,ad"), or undefined when the item has none. */
  cachedOn?: string;
}

export interface ParsedFeed {
  items: FeedItem[];
  /** <torznab:response total="…"> when present. */
  total?: number;
  errorCode?: string;
  errorDescription?: string;
  /** The body is neither an RSS channel nor an <error>: not a feed at all. */
  notFeed?: boolean;
  /** How many whole <item> elements the page held, titled or not (paging counts these, not the rows read). */
  rawItems?: number;
  /** A whole document: it ends with `</channel></rss>`, was not cut at the size limit and closes every item it opens. */
  wellFormed?: boolean;
}

export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (all, e: string) => {
    switch (e) {
      case "amp": return "&";
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return '"';
      case "apos": return "'";
    }
    const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return all;
    try {
      return String.fromCodePoint(code);
    } catch {
      return all;
    }
  });
}

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? "");
  return out;
}

function text(block: string, tag: string): string {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i");
  const m = re.exec(block);
  if (!m) return "";
  const raw = m[1].trim();
  if (raw.startsWith("<![CDATA[") && raw.endsWith("]]>")) return raw.slice(9, -3);
  return decodeEntities(raw);
}

function base32ToHex(s: string): string {
  let bits = 0, value = 0, out = "";
  for (const ch of s.toUpperCase()) {
    const i = B32.indexOf(ch);
    if (i < 0) return "";
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out += ((value >> bits) & 255).toString(16).padStart(2, "0");
    }
  }
  return out.length === 40 ? out : "";
}

export function normalizeHash(raw: string): string {
  const s = (raw || "").trim();
  if (HEX40.test(s)) return s.toLowerCase();
  if (BASE32_32.test(s)) return base32ToHex(s);
  return "";
}

function hashFromMagnet(magnet: string): string {
  const m = /[?&]xt=urn:btih:([A-Za-z0-9]+)/i.exec(magnet || "");
  return m ? normalizeHash(m[1]) : "";
}

function nonNegInt(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw.trim())) return undefined;
  const n = Number(raw.trim());
  return Number.isSafeInteger(n) ? n : undefined;
}

export function parseTorznab(input: string): ParsedFeed {
  const xml = (input || "").slice(0, MAX_XML_CHARS);
  const err = /<error\b([^>]*)\/?>/i.exec(xml);
  if (err && !/<channel\b/i.test(xml)) {
    const a = attrs(err[1]);
    return { items: [], errorCode: a.code || "error", errorDescription: a.description || "" };
  }
  if (!/<rss\b/i.test(xml) || !/<channel\b/i.test(xml)) return { items: [], notFeed: true };
  const out: ParsedFeed = { items: [] };
  const opened = (xml.match(/<item[\s>]/gi) ?? []).length;
  const closed = (xml.match(/<\/item>/gi) ?? []).length;
  out.rawItems = closed;
  if ((input || "").length <= MAX_XML_CHARS && opened === closed && /<\/channel>\s*<\/rss>\s*$/i.test(xml)) out.wellFormed = true;
  const resp = /<(?:torznab|newznab):response\b([^>]*)\/?>/i.exec(xml);
  if (resp) {
    const total = nonNegInt(attrs(resp[1]).total);
    if (total !== undefined) out.total = total;
  }
  const itemRe = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  let m: RegExpExecArray | null;
  while (out.items.length < MAX_ITEMS && (m = itemRe.exec(xml)) !== null) {
    const block = m[1];
    const title = text(block, "title").trim();
    if (!title) continue;
    let infoHash = "";
    let size = nonNegInt(text(block, "size")) ?? 0;
    let cachedOn: string | undefined;
    let magnet = "";
    const encRe = /<enclosure\b([^>]*)\/?>/gi;
    let e: RegExpExecArray | null;
    while ((e = encRe.exec(block)) !== null) {
      const a = attrs(e[1]);
      const len = nonNegInt(a.length);
      if (!size && len) size = len;
      if (!magnet && /^magnet:/i.test(a.url || "")) magnet = a.url;
    }
    const attrRe = /<(?:torznab|newznab):attr\b([^>]*)\/?>/gi;
    while ((e = attrRe.exec(block)) !== null) {
      const a = attrs(e[1]);
      const name = (a.name || "").toLowerCase();
      const value = (a.value || "").trim();
      switch (name) {
        case "infohash":
          infoHash = normalizeHash(value) || infoHash;
          break;
        case "magneturl":
          if (!magnet) magnet = value;
          break;
        case "size": {
          const n = nonNegInt(value);
          if (n) size = n;
          break;
        }
        case "cachedon":
          cachedOn = value;
          break;
      }
    }
    if (!infoHash) infoHash = hashFromMagnet(magnet) || hashFromMagnet(text(block, "link"));
    const item: FeedItem = { title, infoHash, size };
    if (cachedOn !== undefined) item.cachedOn = cachedOn;
    out.items.push(item);
  }
  return out;
}
