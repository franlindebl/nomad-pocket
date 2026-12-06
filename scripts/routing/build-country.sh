#!/usr/bin/env bash
# Builds the offline routing pack of one country (docs/MAPS_NAVIGATION_PLAN.md, phase 2):
# Geofabrik extract(s) + admin boundaries (admins.sh, or CI's cache of them) → Valhalla tiles → the pack, its
# emergency points, and its street names, named places and house numbers (search) → parts
# of at most 1900 MiB (GitHub Release assets stop at 2 GiB) and a JSON fragment for the
# manifest (manifest.py).
#
# Usage: scripts/routing/build-country.sh <pack id from packs.json> <work dir>
# A pack id is a country id, or a part of a country too big for one pack ("us-west", with
# "region": "us" in packs.json).
# Needs curl, python3 with pyosmium and shapely, osmium-tool, and the Valhalla tools: run inside
# ghcr.io/valhalla/valhalla (CI does: apt-get install osmium-tool python3-pyosmium python3-shapely), or
# on a host with docker, which then runs each Valhalla tool in that image.
# Output: <work dir>/out/<pack>.tar[.partNN], <pack>.pois.tsv (plus official points: step 6a), <pack>.streets.tsv,
# <pack>.places.tsv, <pack>.addresses.tsv, <pack>.crossings.tsv, <country>.packs.json
set -euo pipefail

COUNTRY="$1"
WORK="$(mkdir -p "$2" && cd "$2" && pwd)"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Keep in step with the engine the app embeds (modules/nomad-route: valhalla-mobile 0.6.4).
IMAGE="${VALHALLA_IMAGE:-ghcr.io/valhalla/valhalla:3.9.1}"
CONC="${CONC:-4}"
PART_BYTES=$((1900 * 1024 * 1024))
UA="NomadPocket-routing/1.0 (+https://github.com/franlindebl/nomad-pocket)"

# geofabrik: one extract path, or a list merged into one build (Spain + Canary Islands).
# clip: the extract is bigger than the country (Singapore in malaysia-singapore-brunei):
# cut it to the country's bbox from regions.json, with a margin for roads at the border.
read -r ISO CLIP REGION GEOFABRIK < <(python3 -I - "$HERE/packs.json" "$HERE/../../src/features/maps/regions.json" "$COUNTRY" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))["countries"][sys.argv[3]]
g = c["geofabrik"]
clip = "-"
if c.get("clip"):
    w, s, e, n = next(r["bbox"] for r in json.load(open(sys.argv[2]))["regions"] if r["id"] == c.get("region", sys.argv[3]))
    clip = f"{w - 0.05:.4f},{s - 0.05:.4f},{e + 0.05:.4f},{n + 0.05:.4f}"
print(c["iso"], clip, c.get("region", sys.argv[3]), *(g if isinstance(g, list) else [g]))
PY
)

OUT="$WORK/out"
mkdir -p "$WORK/src" "$OUT"
PBF="$WORK/src/$COUNTRY.osm.pbf"
log() { echo "[routing $COUNTRY] $*"; }
# Valhalla tools see the work dir as /w: natively through a symlink, else as a docker mount.
if command -v valhalla_build_tiles >/dev/null; then
  ln -sfn "$WORK" /w
  valhalla() { "$@"; }
else
  valhalla() { docker run --rm --user "$(id -u):$(id -g)" -v "$WORK:/w" "$IMAGE" "$@"; }
fi

# 1. Extracts (Geofabrik publishes an .md5 next to each file), merged when several.
#    A mirror answers 404 now and then, and an extract replaced during the download fails
#    its md5: start over a few minutes later (curl --retry skips both). "-latest" of a big
#    extract redirects to a mirror, which may not hold it (Germany, all of run 40407657017):
#    then the dated files of the last days, which Geofabrik serves itself.
# Since December 2026 Geofabrik keeps each extract in a folder of its own
# (south-america/guyana/guyana-latest.osm.pbf); packs.json keeps the extract's id path.
# The old URLs redirect, but not all of them (the US Virgin Islands' answer 404).
gf() { echo "https://download.geofabrik.de/$1/$(basename "$1")$2"; }
DAYS="$(python3 -I -c 'import datetime as d; t = d.datetime.now(d.timezone.utc); print(*((t - d.timedelta(days=n)).strftime("%y%m%d") for n in range(3)))')"
SRCS=()
STAMP=""
for G in $GEOFABRIK; do
  F="$WORK/src/$(basename "$G").osm.pbf"
  fetched=0
  for attempt in 1 2 3 4; do
    for V in latest $DAYS; do
      URL="$(gf "$G" "-$V.osm.pbf")"
      log "downloading $URL (attempt $attempt)"
      if curl -fsSL --retry 3 -A "$UA" -o "$F" "$URL" && EXPECTED="$(curl -fsSL --retry 3 -A "$UA" "$URL.md5" | cut -d' ' -f1)"; then
        ACTUAL="$( (md5sum "$F" 2>/dev/null || md5 -r "$F") | cut -d' ' -f1)"
        [[ "$EXPECTED" == "$ACTUAL" ]] && { fetched=1; break 2; }
        log "md5 mismatch"
      fi
    done
    [[ $attempt == 4 ]] || sleep $((attempt * 120))
  done
  [[ $fetched == 1 ]] || { log "download failed"; exit 1; }
  # The oldest extract dates the pack.
  S="$(osmium fileinfo -g header.option.osmosis_replication_timestamp "$F" || true)"
  [[ -z "$STAMP" || ( -n "$S" && "$S" < "$STAMP" ) ]] && STAMP="$S"
  SRCS+=("$F")
done
if (( ${#SRCS[@]} > 1 )); then
  osmium merge --overwrite "${SRCS[@]}" -o "$PBF"
  rm "${SRCS[@]}"
elif [[ "${SRCS[0]}" != "$PBF" ]]; then
  mv "${SRCS[0]}" "$PBF"
fi
if [[ "$CLIP" != "-" ]]; then
  log "cutting to $CLIP"
  osmium extract --overwrite -s smart -b "$CLIP" "$PBF" -o "$WORK/src/clipped.osm.pbf"
  mv "$WORK/src/clipped.osm.pbf" "$PBF"
fi
BUILD_DATE="$(echo "${STAMP:-$(date -u +%Y-%m-%d)}" | cut -c1-10 | tr -d -)"
log "data of $BUILD_DATE"

# 2. Admin boundaries (levels 2 and 4, complete relations; why, and what with none:
#    admins.sh). With ADMINS_CACHE (a base URL: CI's routing-admins release, refreshed monthly
#    by admin-boundaries.yml) they come from there; a country missing in it (new, or never
#    answered) asks Overpass through admins.sh and leaves the answer in <work dir>/cache for CI
#    to keep. Without ADMINS_CACHE, Overpass every time.
KEY="admins-${ISO//,/_}"
mkdir -p "$WORK/cache"
from_cache() { # <file name>
  [[ -n "${ADMINS_CACHE:-}" ]] && curl -fsSL --retry 3 -A "$UA" -o "$WORK/src/$1" "$ADMINS_CACHE/$1"
}
if from_cache "$KEY.osm.pbf" && (( $(osmium fileinfo -e -g data.count.relations "$WORK/src/$KEY.osm.pbf" 2>/dev/null || echo 0) > 0 )); then
  log "admin boundaries from the cache"
elif from_cache "$KEY.none"; then
  log "no admin boundaries for $ISO (cached)"
else
  bash "$HERE/admins.sh" "$ISO" "$WORK/cache"
  cp "$WORK/cache/$KEY".* "$WORK/src/"
fi
ADMINS="-"
if [[ -f "$WORK/src/$KEY.osm.pbf" ]] && (( $(osmium fileinfo -e -g data.count.relations "$WORK/src/$KEY.osm.pbf" 2>/dev/null || echo 0) > 0 )); then
  mv "$WORK/src/$KEY.osm.pbf" "$WORK/src/admins.osm.pbf"
  ADMINS=/w/admins.sqlite
else
  log "no admin boundaries in OSM for $ISO: building without them"
fi

# 3. The routing graph's input: the extract without the ways no route may use (private roads,
#    driveways, parking aisles, underground service roads; no-routing.py says why). Only for the
#    tiles and the border crossings: search, places and emergency points read the whole extract.
log "leaving private roads, driveways and parking aisles out of the routing graph"
osmium tags-filter --overwrite -R "$PBF" w/access=private,no w/service=driveway,parking_aisle w/tunnel=yes \
  -o "$WORK/src/closed.osm.pbf"
osmium cat --overwrite "$WORK/src/closed.osm.pbf" -f opl -o "$WORK/src/closed.opl"
python3 -I "$HERE/no-routing.py" "$WORK/src/closed.opl" > "$WORK/src/closed.ids"
log "$(wc -l < "$WORK/src/closed.ids" | tr -d ' ') ways left out"
osmium removeid --overwrite -i "$WORK/src/closed.ids" "$PBF" -o "$WORK/src/routing.osm.pbf"
rm "$WORK/src/closed.osm.pbf" "$WORK/src/closed.opl"
# 4. Valhalla tiles. build_tiles segfaults now and then in "Enhancing local graph"
#    (3.9.1): retry from scratch. Paths that don't exist instead of "" for unused inputs.
valhalla valhalla_build_config \
  --mjolnir-tile-dir /w/tiles --mjolnir-tile-extract /w/tiles.tar --mjolnir-admin "${ADMINS/#-//w/nonexistent/admins.sqlite}" \
  --mjolnir-timezone /w/nonexistent/tz.sqlite --mjolnir-traffic-extract /w/nonexistent/traffic.tar \
  --mjolnir-landmarks /w/nonexistent/landmarks.sqlite --mjolnir-concurrency "$CONC" > "$WORK/valhalla.json"
[[ "$ADMINS" == "-" ]] || valhalla valhalla_build_admins -c /w/valhalla.json /w/src/admins.osm.pbf > "$WORK/admins.log" 2>&1
built=0
for attempt in 1 2 3; do
  rm -rf "$WORK/tiles"
  log "building tiles (attempt $attempt)"
  if valhalla valhalla_build_tiles -c /w/valhalla.json /w/src/routing.osm.pbf > "$WORK/tiles.log" 2>&1; then built=1; break; fi
  tail -5 "$WORK/tiles.log"
done
[[ $built == 1 ]] || { log "valhalla_build_tiles failed"; exit 1; }
# No roads at all (Saint-Pierre-et-Miquelon cut from Newfoundland's extract, which stops
# short of it, gave an empty 20 KB pack): fail rather than publish a pack that routes nowhere.
[[ -n "$(find "$WORK/tiles" -name '*.gph' -print -quit)" ]] || { log "no roads in the extract"; exit 1; }

# 5. The pack: a tile extract (one tar, mmapped by the app).
extract() { # <tile dir under WORK> <pack id>
  valhalla bash -c "valhalla_build_config --mjolnir-tile-dir /w/$1 --mjolnir-tile-extract /w/out/$2.tar \
    --mjolnir-admin /w/nonexistent --mjolnir-timezone /w/nonexistent > /tmp/v.json && valhalla_build_extract -c /tmp/v.json" \
    > "$WORK/extract-$2.log" 2>&1
  log "pack $2: $(wc -c < "$OUT/$2.tar") bytes"
}
extract tiles "$COUNTRY"

# 6. Emergency points per pack (same filters as the app's Overpass query).
osmium tags-filter --overwrite "$PBF" \
  nwr/amenity=hospital,clinic,doctors,pharmacy,police,fire_station,drinking_water,water_point,shelter,fuel,townhall,embassy \
  nwr/healthcare=hospital,centre,clinic nwr/emergency=ambulance_station,defibrillator,assembly_point \
  nwr/military=barracks,base nwr/natural=spring nwr/shop=supermarket,hardware,doityourself nwr/office=diplomatic \
  -o "$WORK/src/pois.osm.pbf"
python3 -I "$HERE/emergency-points.py" "$WORK/src/pois.osm.pbf" "$OUT/$COUNTRY.pois.tsv"
# 6a. Points from official registers that OSM lacks (docs/OFFICIAL_POINTS.md: Spain's pharmacies,
#     hospitals and health centres), from
#     OFFICIAL_CACHE: CI's official-points release (official-points.yml, monthly), or a local
#     directory. Only countries with a <country>.official.tsv there. Never fatal: the pack then has OSM's.
if [[ -n "${OFFICIAL_CACHE:-}" ]]; then
  if [[ -d "$OFFICIAL_CACHE" ]]; then
    cp "$OFFICIAL_CACHE/$COUNTRY.official.tsv" "$WORK/src/official.tsv" 2>/dev/null || true
  else
    curl -fsSL --retry 3 -A "$UA" -o "$WORK/src/official.tsv" "$OFFICIAL_CACHE/$COUNTRY.official.tsv" 2>/dev/null || rm -f "$WORK/src/official.tsv"
  fi
  if [[ -s "$WORK/src/official.tsv" ]]; then
    python3 -I "$HERE/../official/merge.py" "$OUT/$COUNTRY.pois.tsv" "$WORK/src/official.tsv" || log "official points failed: OSM's only"
  fi
fi

# 7. Street and locality names for the app's search.
osmium tags-filter --overwrite "$PBF" w/highway n/place -o "$WORK/src/streets.osm.pbf"
python3 -I "$HERE/streets.py" "$WORK/src/streets.osm.pbf" "$OUT/$COUNTRY.streets.tsv"

# 6b. Every named place (any zoom) and every house number, for the same search.
osmium tags-filter --overwrite "$PBF" nwr/name nwr/addr:housenumber nwr/addr:block_number -o "$WORK/src/places.osm.pbf"
python3 -I "$HERE/places.py" "$WORK/src/places.osm.pbf" "$OUT/$COUNTRY.places.tsv" "$OUT/$COUNTRY.addresses.tsv"
rm -f "$WORK/src/places.osm.pbf"

# 6c. Where main roads and ferries cross the pack's border: the app joins routes across packs
#     there (docs/ROUTING_ACROSS_PACKS.md). A part of a split country ("us-west") is bounded by
#     its states inside its Geofabrik polygons. No boundaries, no crossings. Never fatal: a pack
#     without them still routes inside itself.
crossings() {
  osmium tags-filter --overwrite "$WORK/src/routing.osm.pbf" w/highway=motorway,trunk,primary,secondary,tertiary w/route=ferry,shuttle_train \
    -o "$WORK/src/roads.osm.pbf" || return 1
  osmium export --overwrite "$WORK/src/admins.osm.pbf" -f geojsonseq -o "$WORK/src/admins.geojsonseq" || return 1
  local polys=()
  if [[ "$REGION" != "$COUNTRY" ]]; then
    for G in $GEOFABRIK; do
      curl -fsSL --retry 3 -A "$UA" -o "$WORK/src/$(basename "$G").poly" "$(gf "$G" .poly)" || return 1
      polys+=("$WORK/src/$(basename "$G").poly")
    done
  fi
  python3 -I "$HERE/crossings.py" "$WORK/src/roads.osm.pbf" "$WORK/src/admins.geojsonseq" "$ISO" "$OUT/$COUNTRY.crossings.tsv" ${polys[@]+"${polys[@]}"}
}
if [[ "$ADMINS" != "-" ]] && ! crossings; then
  log "border crossings failed: published without them"
  rm -f "$OUT/$COUNTRY.crossings.tsv"
fi
rm -f "$WORK/src/roads.osm.pbf" "$WORK/src/routing.osm.pbf"

# 8. Parts for GitHub's 2 GiB asset limit (the app appends them back together).
for tar in "$OUT"/*.tar; do
  if (( $(wc -c < "$tar") > PART_BYTES )); then
    split -b "$PART_BYTES" -d -a 2 "$tar" "$tar.part"
    rm "$tar"
    log "split $(basename "$tar")"
  fi
done

python3 -I "$HERE/manifest.py" fragment "$OUT" "$COUNTRY" "$BUILD_DATE" "$REGION" > "$OUT/$COUNTRY.packs.json"
log "done: $(ls "$OUT" | wc -l) files"
