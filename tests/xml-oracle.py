# Test-side oracle for tests/xml-fuzz.test.ts (not part of the package): reads
# documents with Python's expat through xml.etree.ElementTree (a conformant,
# namespace-aware XML 1.0 parser) and reports what the strict reader is
# compared with. Run as: python3 -I xml-oracle.py <in.jsonl> <out.jsonl>
#
# Each input line: {"id": n, "doc": "<text>", "mode": "whole" | "cut"}.
# "whole" parses the document to completion (feed, then close); "cut" feeds
# it without closing (not used by the fuzz since round 4).
# Each output line: {"id": n, "ok": bool, "err"?: str, "items": [...],
# "response": {"offset", "total"} | null}, where items are rss/channel/item
# elements closed so far: {"texts": {title, size, link (when present)},
# "enclosure": {attributes} | null, "attrs": [[name, value], ...],
# "imdb": [values of imdb / imdbid torznab:attrs and child elements]}.

import json
import sys
import xml.etree.ElementTree as ET

NS = "{http://torznab.com/schemas/2015/feed}"


def read(doc: str, mode: str):
    data = doc.encode("utf-8", "surrogatepass")
    parser = ET.XMLPullParser(events=("start", "end"))
    items = []
    response = None
    stack = []

    def drain():
        nonlocal response
        for ev, el in parser.read_events():
            if ev == "start":
                stack.append(el.tag)
                if el.tag == NS + "response" and stack[:-1] == ["rss", "channel"] and response is None:
                    response = {"offset": el.attrib.get("offset"), "total": el.attrib.get("total")}
            else:
                if el.tag == "item" and stack[:-1] == ["rss", "channel"]:
                    texts = {}
                    enclosure = None
                    attrs = []
                    imdb = []
                    for c in el:
                        if c.tag in ("imdb", "imdbid"):
                            imdb.append(c.text or "")
                        elif c.tag == NS + "attr" and c.attrib.get("name") in ("imdb", "imdbid"):
                            imdb.append(c.attrib.get("value"))
                        if c.tag in ("title", "size", "link") and c.tag not in texts:
                            texts[c.tag] = c.text or ""
                        elif c.tag == "enclosure" and enclosure is None:
                            enclosure = dict(c.attrib)
                        elif c.tag == NS + "attr":
                            attrs.append([c.attrib.get("name"), c.attrib.get("value")])
                    items.append({"texts": texts, "enclosure": enclosure, "attrs": attrs, "imdb": imdb})
                stack.pop()

    try:
        parser.feed(data)
        drain()
        if mode == "whole":
            parser.close()
            drain()
        return {"ok": True, "items": items, "response": response}
    except Exception as e:  # ParseError, and an encoding expat does not know (LookupError)
        return {"ok": False, "err": f"{type(e).__name__}: {e}", "items": items, "response": response}


def main():
    src, dst = sys.argv[1], sys.argv[2]
    with open(src, encoding="utf-8") as f, open(dst, "w", encoding="utf-8") as out:
        for line in f:
            job = json.loads(line)
            res = read(job["doc"], job["mode"])
            res["id"] = job["id"]
            out.write(json.dumps(res) + "\n")


main()
