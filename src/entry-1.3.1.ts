// Hosted entry for package 1.3.1: 1.3.0 whose season lookup, where 1.3.0
// ends after its first page in a failure that may pass, answers the intact
// pages read before the first gap with "incomplete": true (Ether v0.3.32)
// instead of a 503. Every other answer is 1.3.0's.

import manifest from "../packages/1.3.1/manifest.json";
import schema from "../packages/1.3.1/settings.schema.json";
import { install } from "./entry.ts";
import { ADDON_TIMING } from "./feed.ts";
import { SEARCH_HINTS_TIMING } from "./hints.ts";

export const { handle } = install(manifest, schema, true, ADDON_TIMING, SEARCH_HINTS_TIMING, true, true);
