// Hosted entry for package 1.2.0: 1.0.1's feed (ether.stremio, ADDON_TIMING)
// with the cache-hints route, declared as debrid_cache_hints_search only, so
// Ether asks it once per completed title search and never at Play. The route
// works to the deadline Ether gives the ask (SEARCH_HINTS_TIMING).

import manifest from "../packages/1.2.0/manifest.json";
import schema from "../packages/1.2.0/settings.schema.json";
import { install } from "./entry.ts";
import { ADDON_TIMING } from "./feed.ts";
import { SEARCH_HINTS_TIMING } from "./hints.ts";

export const { handle } = install(manifest, schema, true, ADDON_TIMING, SEARCH_HINTS_TIMING);
