// Hosted entry for package 1.0.0: its own manifest and settings schema, and
// no cache-hints route (a POST to it answers 404).

import manifest from "../packages/1.0.0/manifest.json";
import schema from "../packages/1.0.0/settings.schema.json";
import { install } from "./entry.ts";

export const { handle } = install(manifest, schema, false);
