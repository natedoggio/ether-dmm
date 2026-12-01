// Hosted entry for package 1.0.1: 1.0.0 with ether.stremio, so Ether gives
// /stream/* its add-on deadline; searches follow that deadline (ADDON_TIMING).
// No cache-hints route (a POST to it answers 404).

import manifest from "../packages/1.0.1/manifest.json";
import schema from "../packages/1.0.1/settings.schema.json";
import { install } from "./entry.ts";
import { ADDON_TIMING } from "./feed.ts";

export const { handle } = install(manifest, schema, false, ADDON_TIMING);
