// Hosted entry for package 1.3.0: 1.2.0 (ether.stremio, ADDON_TIMING, the
// search-time hints route) that also declares ether.contributes.source.season.
// Ether's episode pin drawer then asks it a season lookup once instead of
// asking per episode; that lookup's answer passes an upstream failure on as
// one error status (SEASON_ANSWERS) instead of an empty answer.

import manifest from "../packages/1.3.0/manifest.json";
import schema from "../packages/1.3.0/settings.schema.json";
import { install } from "./entry.ts";
import { ADDON_TIMING } from "./feed.ts";
import { SEARCH_HINTS_TIMING } from "./hints.ts";

export const { handle } = install(manifest, schema, true, ADDON_TIMING, SEARCH_HINTS_TIMING, true);
