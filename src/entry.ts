// Shared by the package entries: builds the plugin from one package's
// manifest, schema and timings and hands Ether its handler.

import type { Manifest, MaybePromise, RawRequest, RawResponse } from "./sdk/types.ts";
import { createDmm } from "./plugin.ts";
import { NATIVE_TIMING, type Timing } from "./feed.ts";
import { PLAY_HINTS_TIMING, type HintsTiming } from "./hints.ts";

export function install(
  manifest: Record<string, any>,
  schema: unknown,
  cacheHints: boolean,
  timing: Timing = NATIVE_TIMING,
  hintsTiming: HintsTiming = PLAY_HINTS_TIMING,
  seasonAnswers = false,
  incompleteAnswers = false,
): { handle(req: RawRequest): MaybePromise<RawResponse> } {
  const dmm = createDmm({
    manifest: { ...manifest, ether: { ...manifest.ether, settings: schema } } as unknown as Manifest,
    cacheHints,
    timing,
    hintsTiming,
    seasonAnswers,
    incompleteAnswers,
  });
  const handle = (req: RawRequest): MaybePromise<RawResponse> => dmm.handle(req);
  const g = globalThis as Record<string, unknown>;
  if (typeof g.ether === "object" && g.ether !== null) g.handle = handle;
  return { handle };
}
