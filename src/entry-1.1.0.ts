// Hosted entry for package 1.1.0: its own manifest and settings schema, with
// the cache-hints route.

import manifest from "../packages/1.1.0/manifest.json";
import schema from "../packages/1.1.0/settings.schema.json";
import { install } from "./entry.ts";

export const { handle } = install(manifest, schema, true);
