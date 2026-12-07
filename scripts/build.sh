#!/bin/sh
# Builds, checks and packs every version of the plugin.
#
#   ETHER_SRC=<path to an Ether checkout> ETHER_HINT_SRC=<another> \
#   ETHER_SEASON_SRC=<another> scripts/build.sh
#
# Needs Go and unzip. Uses the Ether checkouts only to build their `ether` CLI
# (out of tree, into build/bin); nothing is written into them. ETHER_SRC's
# CLI checks 1.0.0 to 1.1.0, ETHER_HINT_SRC's (a checkout with the
# debrid_cache_hints_search capability) checks 1.2.0, ETHER_SEASON_SRC's (one
# with debrid_cache_hints_search and ether.contributes.source.season) checks
# 1.3.0 and 1.3.1. VERSIONS="1.3.0" builds only the versions named, and only their
# checkouts are needed. Each
# version gets its own bundle (src/entry-<version>.ts). After packing, each
# archive is unpacked and its fixtures run against the packed bundle.
#
# Optional: BUN=<bun binary> runs the TypeScript unit tests first;
# ETHER_BASE=<an ether CLI without the hook, e.g. a release> also checks and
# tests 1.0.0 with it.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT="$ROOT/build"
VERSIONS="${VERSIONS:-1.0.0 1.0.1 1.1.0 1.2.0 1.3.0 1.3.1}"
ID=community.natedoggio.dmm

wants() { case " $VERSIONS " in *" $1 "*) return 0 ;; esac; return 1; }
if wants 1.0.0 || wants 1.0.1 || wants 1.1.0; then
  : "${ETHER_SRC:?set ETHER_SRC to an Ether checkout (one with the debrid_cache_hints hook for 1.1.0)}"
fi
if wants 1.2.0; then
  : "${ETHER_HINT_SRC:?set ETHER_HINT_SRC to an Ether checkout with debrid_cache_hints_search (for 1.2.0)}"
fi
if wants 1.3.0 || wants 1.3.1; then
  : "${ETHER_SEASON_SRC:?set ETHER_SEASON_SRC to an Ether checkout with debrid_cache_hints_search and source.season (v0.3.30 or later, for 1.3.0 and 1.3.1)}"
fi

mkdir -p "$OUT/bin" "$OUT/dist"

if [ -n "${BUN:-}" ]; then
  echo "== unit tests"
  (cd "$ROOT" && "$BUN" test)
fi

if [ -n "${ETHER_SRC:-}" ]; then
  echo "== ether CLI"
  (cd "$ETHER_SRC" && CGO_ENABLED=0 go build -trimpath -o "$OUT/bin/ether" ./cmd/ether)
fi
if wants 1.2.0; then
  echo "== ether CLI for 1.2.0"
  (cd "$ETHER_HINT_SRC" && CGO_ENABLED=0 go build -trimpath -o "$OUT/bin/ether-hint" ./cmd/ether)
fi
if wants 1.3.0 || wants 1.3.1; then
  echo "== ether CLI for 1.3.0 and 1.3.1"
  (cd "$ETHER_SEASON_SRC" && CGO_ENABLED=0 go build -trimpath -o "$OUT/bin/ether-season" ./cmd/ether)
fi

for v in $VERSIONS; do
  ETHER="$OUT/bin/ether"
  if [ "$v" = 1.2.0 ]; then ETHER="$OUT/bin/ether-hint"; fi
  if [ "$v" = 1.3.0 ] || [ "$v" = 1.3.1 ]; then ETHER="$OUT/bin/ether-season"; fi
  echo "== $v: bundle"
  mkdir -p "$OUT/dist/$v"
  (cd "$ROOT/tools/bundle" && CGO_ENABLED=0 go run . "$ROOT" "src/entry-$v.ts" "$OUT/dist/$v/plugin.js")

  pkg="$OUT/pkg/$v"
  rm -rf "$pkg"
  mkdir -p "$pkg/dist" "$pkg/tests"
  cp "$ROOT/packages/$v/manifest.json" "$ROOT/packages/$v/settings.schema.json" "$pkg/"
  cp "$ROOT/packages/$v/tests/fixtures.json" "$pkg/tests/"
  cp "$OUT/dist/$v/plugin.js" "$pkg/dist/plugin.js"
  cp -R "$ROOT/i18n" "$ROOT/assets" "$pkg/"
  cp "$ROOT/README.md" "$ROOT/LICENSE" "$pkg/"

  echo "== $v: check with $(basename "$ETHER")"
  "$ETHER" plugin check "$pkg"
  echo "== $v: test"
  "$ETHER" plugin test "$pkg"
  echo "== $v: pack"
  "$ETHER" plugin pack -o "$OUT/$ID-$v.etherpkg" "$pkg"

  echo "== $v: check and test the packed archive"
  "$ETHER" plugin check "$OUT/$ID-$v.etherpkg"
  un="$OUT/unpacked/$v"
  rm -rf "$un"
  mkdir -p "$un/tests"
  unzip -q "$OUT/$ID-$v.etherpkg" -d "$un"
  cp "$ROOT/packages/$v/tests/fixtures.json" "$un/tests/"
  "$ETHER" plugin test "$un"

  if [ "$v" = 1.0.0 ] && [ -n "${ETHER_BASE:-}" ]; then
    echo "== $v: check and test with $(basename "$ETHER_BASE")"
    "$ETHER_BASE" plugin check "$OUT/$ID-$v.etherpkg"
    "$ETHER_BASE" plugin test "$un"
  fi
done

echo "== packages"
for v in $VERSIONS; do
  f="$OUT/$ID-$v.etherpkg"
  printf '%s  %s bytes  %s\n' "$(sha256sum "$f" | cut -d' ' -f1)" "$(wc -c <"$f" | tr -d ' ')" "$(basename "$f")"
done
