# Vendored Ether plugin SDK

The files in this folder are copied unchanged from the Ether repository
(`https://github.com/braedonsaunders/ether`), `sdk/typescript/src/`, at commit
`638543695044d763363c7b55d73b6b5bca9bc571` (the branch that adds the
`debrid_cache_hints` hook and its `debridCacheHints` route). Ether's hosted
runtime cannot resolve `node_modules`, so the plugin imports them by relative
path and the bundle includes them.

The SDK package declares the MIT licence (`sdk/typescript/package.json`,
`"license": "MIT"`); the files carry no notice of their own. `testing.ts` is
used by the unit tests only and is not part of the bundle.
