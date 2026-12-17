#!/usr/bin/env bash
# Run from the package root with the peer dependencies, TLS and GPU lock configured.
# A prime run populates the tile cache. Only offline runs count toward the score.
set -eu
root=${TILED_VTKJS_PEER_DATA:?Set TILED_VTKJS_PEER_DATA to an external evidence directory}
mode=${1:?Use prime or score}
case "$mode" in
  prime) rounds=1; flags=() ;;
  score) rounds=3; flags=(--offline) ;;
  *) echo 'Use prime or score' >&2; exit 2 ;;
esac
peer=test/reference-viewers/architecture/peers
npm run build
node "$peer/build-native.mjs" . "$root/builds/native-current"
node "$peer/build-peers.mjs" . "$root/builds/peers"
for ((round=1;round<=rounds;round++)); do
  case "$round" in
    1) order=native,maplibre,cesium ;;
    2) order=maplibre,cesium,native ;;
    3) order=cesium,native,maplibre ;;
  esac
  for route in local wide; do
    track=()
    if [[ $route == wide ]]; then track=(--terrain-extremes); fi
    for pass in detail pace visual; do
      case "$pass" in
        detail) options=(--level-tiles) ;;
        pace) options=(--capture=0) ;;
        visual)
          if [[ $round != 1 ]]; then continue; fi
          options=()
          ;;
      esac
      node "$peer/run.mjs" --scene terrain --terrain-parity --viewers "$order" \
        --net cold --link shared --repeat "$round" --out "$root/$mode/$route-$pass" \
        "${track[@]}" "${options[@]}" "${flags[@]}"
    done
  done
done
if [[ $mode == score ]]; then
  python3 "$peer/terrain_score.py" "$root/score/"{local,wide}-{detail,pace}
fi
