# DMM cached torrents for Ether

> **Requires a DMM sponsorship.** This plugin only works with your own Debrid
> Media Manager sponsor key, which DMM gives to its sponsors. Without a key it
> returns no results. It is not affiliated with DMM.

A source plugin for [Ether](https://github.com/braedonsaunders/ether). When you
open a movie or an episode, it asks Debrid Media Manager (DMM) which torrents
its users already hold on Real-Debrid, AllDebrid or TorBox, and lists them
as streams. Each result is named after the services that hold it, for example
`DMM [RD+] [AD+]`, so Ether can sort cached results first.

Version 1.1.0 can also tell Ether which torrents from your *other* sources are
cached, when you press Play; version 1.2.0 does it when a title's search
completes instead. That part is off until you switch it on. Its requests and
limits were checked against the live DMM service (see "What DMM's
documentation does not say").

## What you need

- A DMM sponsor key, your own. DMM gives one to its sponsors. The plugin does
  nothing without it: the health check says it needs attention, the settings
  test says to add the key, and searches return no results.
- Of the services you can pick, only TorBox needs linking: DMM reads
  Real-Debrid and AllDebrid from its own records, but asks TorBox with the
  TorBox key linked to your DMM account. Without one, DMM refuses every feed
  request that includes TorBox (error 102). The settings test says so; the
  plugin then pauses only searches that include TorBox, and Real-Debrid,
  AllDebrid and the availability check carry on.

## What is sent, and when

All requests go to `https://debridmediamanager.com` and nowhere else. The
plugin is only allowed that host, and the feed address setting refuses any
other.

- **When you open a movie or an episode** (Ether asks its sources for
  streams), the plugin sends requests to DMM's cached Torznab feed: the
  title's IMDb id, for an episode its season and episode number, for a
  season search (Ether looking for season packs) the season only, the
  services you picked, and your sponsor key. Titles without an IMDb id are
  not searched. A movie lookup sends one feed request; a second is sent only
  when your result cap is above 100 and the first page was full. Ether may
  perform several lookups for one episode under different episode numbers.
  The limiter counts every request.
- **Episode lookups.** DMM's episode search leaves season packs out, so an
  episode lookup also uses the season's first page (the season only, 100
  results) and adds the packs that cover the season and any other releases
  that name exactly that episode; Ether picks the episode's file inside a
  pack itself. A doubtful release name is left out rather than offered. The
  season page is kept in the plugin's memory for five minutes.
  - Cold (no kept season page): two feed requests, sent together, when the
    limiter has room for both; otherwise the episode request only, and no
    packs that time.
  - Warm (season page kept): no request when the kept page held the whole
    season; otherwise at most one, the episode request.
  - Packs come only from the season's first 100 results, so for a
    long-running show with many releases some packs are not offered.
    Season 0 (specials) is searched with the episode request only, without
    the season page.
- **Season lookups** (Ether looking for season packs). The first page is the
  kept season page when there is one (no request), otherwise one feed
  request; a second page is fetched if the result cap, the limiter and the
  time left allow. So a season lookup can send no request at all.
- Only a feed answer that looks whole (every item closed, the closing tags
  present, and DMM's result total at least the number of items) is kept. A
  cut page still answers the lookup that fetched it, but is not kept. This
  is a plausibility check, not a full XML validation: a page that is damaged
  in another way could be kept for up to five minutes.
- **When you test the settings**, it sends one feed request for a fixed title
  to check that the key works.
- **Version 1.1.0, only with "Send other sources' hashes to DMM" on**: when
  you press Play and Ether gathers torrents from your other sources, the
  plugin sends their info hashes (at most 100 per service) and your sponsor
  key to DMM's availability check, once for Real-Debrid and once for
  AllDebrid, for the services the torrents could play from. Nothing else
  about the title or you is sent. It waits at most 350 ms per availability
  request; if DMM is slower, Ether goes on without the answer.
- **Version 1.2.0, only with that switch on**: the same request, sent when a
  title's search completes rather than at Play (see below).
- The key always travels in the `x-api-key` request header, never in a URL,
  so access logs that record request URLs do not record it.

Time limits, so the plugin stays inside Ether's own: a 1.1.0 cache-hint call waits
at most 350 ms per availability request, and a search at most 2.5 seconds for
each feed request (2 seconds for the first of two pages). A search counts
its time from its own start, keeping time back to answer (Ether's deadline
is given in whole seconds, which could cost a search up to about two
seconds); so does a cache-hint call (too coarse for its 500 ms). The
settings test works to the deadline Ether gives the call, keeping time back
to answer, and waits at most 2.5 seconds for its feed request. With too
little time left, the plugin sends nothing.

Version 1.0.1 is 1.0.0 with `ether.stremio` set, so Ether gives its stream
searches the deadline it gives Stremio add-ons (20 seconds in Ether 0.3.26)
instead of a native plugin's 3 seconds. A 1.0.1 search works to the
deadline Ether sends with the call, keeping the same time back to answer,
and waits for DMM at most 15 seconds in all; each feed request waits at
most 8 seconds, and a second page is asked only while 3 seconds are left.
The settings test waits at most 8 seconds for its feed request. These
limits cover the plugin's waiting for DMM's answers, not Ether's own
bookkeeping once an answer has arrived, so they do not bound the whole
call. When Ether gives less time, every limit shrinks to it. With `ether.stremio`, Ether 0.3.26
also lists the plugin's roles as it does an add-on's, and does not switch
the plugin off after repeated failures; they still show in its health.

Version 1.2.0 needs Ether v0.3.29 or later (the `debrid_cache_hints_search`
capability). It is 1.0.1 (the same searches and time limits) with 1.1.0's
cache hints, asked at a different moment: Ether asks once per completed
title search, in the background, and not when Play checks its shortlist.
The marks can therefore appear on a later look at a title's results rather
than the first. Ether asks
you to approve that capability when you install or update to 1.2.0.

What changes for you, with "Send other sources' hashes to DMM" on: results
from your other indexers get DMM's cached marks when the search completes,
before Ether ranks them, so cached ones can come first. Nothing is asked at
Play itself: a Play that has to search first asks when that search
completes, unless playback has already started. Ether sends at most 100
torrents per search and asks about one title at most once in 30 minutes. It
leaves out any torrent that has a copy marked private among the search's
results; a torrent whose private copy Ether had already dropped as a
duplicate counts as public. So 1.2.0 has no "Include private tracker
torrents" switch, and a value saved by 1.1.0 has no effect on these asks.

Time limits: Ether gives this call at most 2 seconds (less when the search
has less left) and says when it ends, to the millisecond. The plugin works
to that time less 200 ms, at most 1.8 seconds from its start (also when
Ether sends no usable deadline), and gives each availability request
whatever is left; with less than 250 ms left it sends nothing. One request
per service covers 100 torrents. A service that has not answered in time
adds nothing; it is never reported as not cached.

Version 1.2.0 estimates same-key usage from DMM's replies. Other tools can
spend capacity between replies. Earlier versions count only local requests.

Version 1.3.0 needs Ether v0.3.30 or later. It is 1.2.0 that also declares
`ether.contributes.source.season`. Ether's "Pin a release for every
episode" then asks it the season lookup once and fills every episode row
from that answer, instead of asking per episode. In 1.3.0 a season lookup
reads the whole season: the season page (kept or fetched), then DMM's
further pages of 100 requested together, as many as its result total says
are left, and one more at a time while the last page comes back full
(counting every item DMM sent). DMM's total only sizes the requests: it can
be low, and with several services it grows from page to page, so a short
page is the season's end. A season of five full pages takes about two page
times. It stops at 500 rows (five feed requests); a season with more is
answered from its first 500. Each group of pages starts only if it leaves
max(4, a quarter of "Feed requests a minute") requests in the minute for
episode and movie lookups. A whole season is kept in the plugin's memory
for five minutes, so a reopened drawer or another profile sends nothing.
The result cap applies per episode, not to the whole answer (packs, and
releases naming no episode of the season, each have a cap of the same
size); a release naming several episodes is kept only while each of them
has room. Single episodes and packs come as DMM names them; a row that
carries the sponsor key anywhere is dropped. DMM lists torrents, not their
files, so no stream claims a file: Ether reads each release's season and
episode numbers from its name. A season that cannot be read whole is one
error, never a part of it: 503 `rate_limited` for a rate limit (DMM's 429,
the minute's budget or the reserve), 503 `upstream_unavailable` for a
failure or a timeout on any page or too little time left, 502 `auth` for a
refused key and 502 `invalid_settings` when Ether blocks DMM's host because
it is also set up as an indexer. None carries Retry-After, so Ether neither
pauses the plugin's other lookups nor keeps the failed answer. A title DMM
does not know (HTTP 404, Torznab error 300, or a feed with no rows) answers
an empty list. Error texts in 1.3.0 (health, the settings test, these
errors) are fixed words; nothing DMM wrote, not even its error code when
the plugin does not know it, is passed on. Episode and movie lookups, a
missing key and a pool other than 1 answer as in 1.2.0. The manifest has no
field for a minimum Ether version, so an older Ether installs 1.3.0 too: it
ignores the flag and asks per episode as with 1.2.0; its season-pack lookup
then gets the season answer above, can send up to five feed requests, and
shows the errors above instead of an empty answer.

### Version 1.3.1: a partial season instead of an error

Version 1.3.1 is 1.3.0 with one change, to the season lookup only. Ether
v0.3.32 lets a source add `"incomplete": true` to a stream answer: Ether
shows the streams, does not keep the answer and asks again next time.

Where 1.3.0's season lookup reads its first page and then ends in a failure
that may pass (DMM unreachable, a 5xx, not a feed, Torznab error 900, a page
cut off mid-feed, a 429, a timeout, too little time left, the minute's
budget or the reserve kept for episode and movie lookups), 1.3.1 answers the
streams of the whole pages it did read, flagged incomplete, instead of
1.3.0's 503.

Which pages count:

- Pages count from the first page, in order, and stop at the first gap.
  Nothing after a gap is answered.
- A page counts only if it arrived whole, is well-formed XML 1.0 and is
  exactly in the shape of DMM's feed: one `rss` and `channel`, DMM's
  namespaces, one `torznab:response` echoing the offset asked for, and items
  holding only the fields DMM sends plus other plain RSS and Torznab text
  fields. A page with comments, CDATA, processing instructions, a DOCTYPE,
  foreign elements or entities beyond XML's five is a gap.
- A page cut off anywhere is a gap and gives nothing, whatever whole items
  it holds.
- A page is a gap if 1.3.0's reader reads its total or items differently, if
  its total differs from the first page's, or if it is short of a full page
  without ending exactly at the total.
- A page is a gap if an item names an IMDb id other than the show's, in a
  Torznab `imdb`/`imdbid` attribute or element or in the title's
  `{imdb-tt…}` tag. A malformed tag counts as another id.

What stays as in 1.3.0:

- Episode, movie and specials lookups, and every season lookup that 1.3.0
  answers with a result or with a failure that will not pass (a refused key,
  Ether's block, DMM rejecting a later page with a 4xx or a Torznab error
  other than 900, a pool other than 1).
- The requests sent, what is kept and for how long, and what is logged:
  1.3.1 logs nothing 1.3.0 does not.
- The page checks run only after 1.3.0's own answer is settled, and only
  where that answer is a 503 that may pass. Any fault in them gives 1.3.0's
  answer. With no stream among the counted rows the answer is 1.3.0's error.
- A flagged answer is never kept as the whole season.
- The flag is sent only to an Ether that reads it. Ether v0.3.32 sends
  `hostApiVersion` 2 with each call and older Ether none; without it 1.3.1
  answers and sends exactly as 1.3.0.

Known limits of 1.3.1:

- The check for another title reads the id attributes, the id elements and
  the title tag. An id that appears only in a magnet's display name or in an
  item's link is not read. Such a row is one DMM's feed itself returned, and
  1.3.0 shows the same row whenever the whole season loads.
- Checking the pages takes a few milliseconds on a large page, on lookups
  where 1.3.0 answers a 503 that may pass. A season opened again within those
  few milliseconds of the five-minute mark can ask DMM for the first page
  again where 1.3.0 would reuse the one it kept.
- To judge a first page kept from an earlier lookup, 1.3.1 keeps a reference
  to that page's answer beside 1.3.0's state, for as long as 1.3.0 keeps the
  page. Nothing 1.3.0 does reads it.
- Where one batch of pages holds both a failure that may pass and one that
  will not, 1.3.1 answers the one that will not (a refused key or Ether's
  block first), where 1.3.0 answers 503.
- The partial answer has been tested against generated and hand-made pages,
  not yet seen on a live DMM failure. If DMM's real feed carries a field the
  check does not know, the page is a gap and 1.3.1 behaves as 1.3.0.

If Ether cannot read the plugin's settings, the plugin sends nothing (a
search gets no DMM results, the settings test fails and health says why)
rather than fall back to the default services and limits.

The key is stored by Ether as a sealed secret. The plugin never writes it to
its own storage or logs; the record of a refused key is named by a one-way
fingerprint of the key.

## What a result shows

Each stream is named after the services that hold it (`DMM [RD+] [AD+]`),
carries the release name and the size, and nothing else. The feed's seeder
counts are left out: DMM's documentation says they are made up (100 when
cached, 1 when not), and passing them on would skew how Ether ranks results
against your other sources.

## The two switches (1.1.0, 1.2.0)

| Setting | Default | What it does |
|---|---|---|
| Send other sources' hashes to DMM | Off | When off, the plugin never contacts DMM about torrents from your other sources. |
| Include private tracker torrents (1.1.0 only) | Off | When off, torrents Ether marks as private are left out even with the first switch on. It does nothing while the first switch is off. |

Only hashes DMM lists as cached are reported back, and Real-Debrid results
whose names Real-Debrid is known to refuse are left out.

## Rate limits

DMM's documented limits, and how the plugin keeps to them:

| What | DMM's limit | Counted on |
|---|---|---|
| Feed searches | 20 a minute (DMM may set a sponsor lower) | your sponsor key |
| Feed searches | 20 every 10 seconds | your address |
| Availability checks (1.1.0, 1.2.0) | 25 availability calls a minute | your sponsor key |
| Availability checks (1.1.0, 1.2.0) | 2,500 availability hashes a minute | your address (documented) |

Feed and availability have separate counts shared across keys. Completed
rows count for 60 seconds through 1.1.0 and 61.5 seconds in 1.2.0. Unfinished
reservations can count 15 seconds longer. Two settings let you leave room:
"Feed requests a minute" (1 to 20, default 20) and, in 1.1.0 and 1.2.0,
"Availability checks a minute" (1 to 25, default 25). Version 1.2.0
estimates same-key usage from DMM's replies. Other tools can spend capacity
between replies. Earlier versions count only local requests. In 1.2.0, a
lower limit reported by DMM is remembered only while the plugin runs, a
reading taken just before the plugin restarts is lost, and a request of its
own that is still in flight can hide other tools' usage until the next reply,
so an occasional refused request remains possible; it costs nothing at DMM.

- A search that finds no room sends nothing; a kept season page can still
  answer it.
- A cache-hint call that finds no room sends no availability requests. In
  1.2.0 it can write pending readings or pauses before returning an empty
  answer.
- On a 429 with usable rate headers, 1.2.0 uses its rolling count.
  Otherwise the plugin pauses for Retry-After, defaulting to one minute. In
  1.2.0, restarting before the pause is written can end it early. This
  applies to availability 429 pauses and to key pauses from availability 401
  or 403 responses.
- If DMM refuses the key (error 100, wrong key, or 101, lapsed sponsorship),
  the plugin stops sending with that key for an hour. Error 102 (no TorBox
  key at DMM) pauses only searches that include TorBox. Testing the settings
  checks the key again and ends the pause when it works; a refusal the test
  sees starts the pause the same way.

The count lives in the plugin's storage and needs one plugin instance at a
time, so the manifest asks Ether for an instance pool of 1. If Ether runs the
plugin with any other pool size, or its storage fails, the plugin sends
nothing rather than risk going over the limit. A damaged record is reset,
closed for one minute; a damaged record of a refused key becomes a
one-minute pause. Ether also caps the source at 600 searches an hour.

## When DMM cannot answer

This source does not make a search fail on its own account: Ether's own time
limit for the call, or its limit of 600 searches an hour for the source, can
still end or refuse a call, and the other sources are unaffected then. When
the key is paused, the minute's
budget is used up, DMM is down or slow, Ether blocks the host (below), or DMM
answers with something that is not a feed, the search simply gets no results
from DMM (or the first page's results, if a second page failed; for an
episode, the results of whichever of its two requests worked, or of the kept
season page). The
plugin's health check then says why and when it clears; when one of an
episode's two requests worked and the other failed, health can still read
OK. The settings test reports the same problems as a failure, never as a
working connection.

## Known limit: the console season view

Ether queues eligible episodes, runs up to four episode searches at once and
starts a separate pack search (with 1.3.0 on Ether v0.3.30 or later, the
drawer asks this plugin once for the season instead). With one plugin instance (the pool of 1 the
limiter needs), the calls wait for each other, and later ones can report
"plugin is busy" and get no DMM results that time. Play asks for one episode
but shares the plugin instance, so it can meet contention.

## Proxies and indexers in Ether

- The plugin's requests follow Ether's outbound setting for add-ons and
  plugins: **server settings, General, "How Ether reaches the internet", Send sources
  through a proxy, "Stremio addons and plugins"**. The "Indexers and built-in sites" switch does
  not apply to plugins.
- Ether keeps plugins away from hosts it uses as indexers. If
  `debridmediamanager.com` is also set up in Ether as a Torznab or Newznab
  indexer (or as the Prowlarr address), Ether refuses every request this
  plugin makes to it before anything is sent, and the plugin yields nothing.
  The health check and the settings test say so. Use either the indexer or
  this plugin, not both.

## What DMM's documentation does not say

Written from DMM's public documentation of its Torznab endpoint and its
sponsor API. On 2026-11-28 the feed was checked against the live service
with a real key: feed requests with the key in the `x-api-key` header; the
item layout (title, the info hash as guid and `infohash` attribute, size,
the magnet in the link, enclosure and `magneturl` attribute, `cachedon` on
paths naming several services, and the result total); movie, episode and
season answers; and the wrong-key answer (HTTP 200 with error 100). The
plugin still reads the hash and size from every plausible place, and removes
a trailing `{imdb-tt…}` from titles.

Live availability checks confirmed the call limits and 429 behavior. The
plugin accepts the following response forms.

- The availability answer's JSON. The documentation says only that
  `available` lists the hashes found cached, with their files, and that a
  hash missing from it is unknown. The plugin reads `available` as an array
  (of rows or bare hashes) or as a map keyed by hash, and each entry's files
  as an array or a map. A missing entry tells Ether nothing. The
  Real-Debrid name rule is applied only to names an entry actually carries.
- The availability check's error answers. Version 1.2.0 uses its rolling
  count on a 429 with usable rate headers. Otherwise it pauses for
  Retry-After, defaulting to one minute, as does 1.1.0. A 401 or 403 is
  treated as a refused key. In 1.2.0, restarting before such a pause is
  written can end it early.
- Whether the 2,500-a-minute item budget is shared between availability and
  DMM's other per-address endpoints (identify, media info). This plugin uses
  only availability.

The availability check of versions 1.1.0 and 1.2.0 must be checked against
the live service, with a real key, before either is published.



## Build and check

Needs Go and checkouts of Ether (for its `ether` command line tool). Version
1.1.0 needs an Ether build with the `debrid_cache_hints` capability, version
1.2.0 one with `debrid_cache_hints_search` (Ether v0.3.29 or later). One
v0.3.29 checkout serves for both. Version 1.3.0 needs one with both
`debrid_cache_hints_search` and `source.season` (Ether v0.3.30 or later); a
v0.3.30 checkout serves for all three. Version 1.3.1 is checked with the
same `ETHER_SEASON_SRC` (the CLI does not read the `incomplete` field).

```sh
ETHER_SRC=/path/to/ether ETHER_HINT_SRC=/path/to/ether-with-search-hints \
  ETHER_SEASON_SRC=/path/to/ether-v0.3.30 scripts/build.sh
VERSIONS=1.3.0 ETHER_SEASON_SRC=... scripts/build.sh   # only the versions named
```

This builds `ether` from each checkout into `build/bin` (`ether` from
`ETHER_SRC` for 1.0.0 to 1.1.0, `ether-hint` from `ETHER_HINT_SRC` for 1.2.0;
the checkouts themselves are not changed), bundles each version's own entry (`src/entry-<version>.ts`, which
embeds that version's manifest and settings) into
`build/dist/<version>/plugin.js`, stages every version under `build/pkg/`, runs
`ether plugin check` and `ether plugin test` on each, packs
`build/community.natedoggio.dmm-<version>.etherpkg`, then checks each archive and
runs its fixtures again against the unpacked archive, printing sizes and
SHA-256 sums. Set `ETHER_BASE=<an ether binary without the hook>` to also check
and test 1.0.0 with it.

Unit tests run offline with Bun:

```sh
bun test
```

Set `BUN=<path to bun>` for the build script to run them first.

## Layout

- `src/`: the plugin (one source for every version, one small entry file per
  version, which also sets that version's time limits); `src/sdk/` is the Ether TypeScript SDK, copied unchanged (see
  `src/sdk/NOTICE.md` and `LICENSE`).
- `packages/<version>/`: what differs per version: the manifest, the settings
  schema and the `ether plugin test` fixtures.
- `i18n/`, `assets/`: copy and icon, shared.
- `tools/bundle/`: a small esbuild program that writes the bundle.
- `marketplace/`: a draft catalogue entry for 1.0.0, and a note on what
  publishing 1.1.0 still needs.

## Licence

MIT. See `LICENSE`, which also carries the notice for the bundled SDK.
