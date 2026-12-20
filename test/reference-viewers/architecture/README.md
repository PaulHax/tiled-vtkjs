# Streaming architecture measurements

Run from the tiled-vtkjs checkout in WSL. The shared lock is optional when
installing the reference viewer packages and coordinates access to the GPU
during benchmarks.

    export TILED_VTKJS_MACHINE_LOCK=/path/to/benchmark.lock
    flock -s "$TILED_VTKJS_MACHINE_LOCK" npm ci --prefix test/reference-viewers

The scripts use the Windows Chrome CDP bridge. The benchmark launcher checks
the GPU renderer before collecting timings.

## Measuring frame intervals

Run `peers/build-native.mjs` to instrument frames and long tasks. Missing
files or insertion points stop the build with the probe name. Drivers
sample the visible idle indicator throughout gestures and holds.

- `--diagnose-point-cache` lists cache owners and exposes pending nodes
  via `__pointAdmission()`.
- `--diagnose-uploads` groups pending uploads by source file.

## Peer routes

Set TILED_VTKJS_PEER_DATA to the data directory containing the recorded poses
under tracks/ and the cache under cache/. Build the peer pages and the
probe-enabled explorer under separate shared locks.

    bench=test/reference-viewers/architecture/peers
    flock -s "$TILED_VTKJS_MACHINE_LOCK" node "$bench/build-peers.mjs" . "$TILED_VTKJS_PEER_DATA/builds/peers"
    flock -s "$TILED_VTKJS_MACHINE_LOCK" node "$bench/build-native.mjs" . "$TILED_VTKJS_PEER_DATA/builds/native-current"

Set TILED_VTKJS_BENCH_TLS_KEY and TILED_VTKJS_BENCH_TLS_CERT to a local TLS
key and certificate for the loopback HTTP/2 benchmark servers. Then run
the peer driver.

    node "$bench/run.mjs" --scene city --viewers native,three,cesium --mode route --out <output-dir> --native-dist <native-dist>

For sustained close-up movement use `--scene city --city-street` for both
routes and references, with a separate output directory. The camera orbits
a street block, pans across it, moves closer, then turns again after an
eight-second pause. Use `--capture=0` to measure pacing. Each gesture reports
browser animation intervals and viewer paint intervals. Neither measures
physical display refresh.

The driver locks each viewer run independently. Use `--native-dist` to select
a separate probe build for startup, point history or other recorded variants. Run the scorer on the folder
containing the refs/ and route/ outputs.

### Simulating bandwidth and latency

`--net cold` delays each request by 100 ms. The default `--link per-response`
gives each response 40 Mbit/s. With `--link shared`, all active transfers
from both servers and the dataset cache divide that capacity equally.
These routes end in `-shared`.

Amsterdam fetches live 3DBAG and AHN data, including COPC ranges. For offline
runs, fill `--dataset-cache DIR` once with `--dataset-cache-mode record`.
Discard the recording times. Replay enforces the same network limits and
stops on missing entries.

Set `CACHE` to the recorded directory, `BUILD` to the `--diagnose-point-cache`
build and `OUT` to the results directory.

    node "$bench/run.mjs" --viewers native --scene amsterdam \
      --mode startup --link shared --net cold --dataset-cache "$CACHE" \
      --width 900 --height 720 --dpr 2 --capture 0 \
      --native-dist "$BUILD" --out "$OUT"

### Comparing runs

Check `network` first. Match each `SETTINGS` line to `settings` or
`settingsAtEnd` in `run.json`. These snapshots include URL, viewport, pixel
ratio, layers, memory limits and dataset budgets.

Startup `milestones` count milliseconds from navigation.

- `firstAllLayerPaint` requires visible content from the basemap and each
  enabled dataset.
- `pointsCovered` also requires a drawn ancestor for every requested point
  node. Coarse ancestors can satisfy this immediately. Without
  `--diagnose-point-cache`, this value stays null.

`score.py` summarizes paint and animation intervals through p99 for motion
(`gesturePaint`) and still views (`holdPaint`).

Collect new baselines for Amsterdam and city runs. The explorer uses
different Amsterdam data than the retired timing page. Check `SETTINGS`
for the city error target. The explorer ignores `splatQuality`, `sse` and
`depthSort`. Only harness pages honor `benchmarkSse` and those omit the
basemap. The reports lack per-tile stage timings.

## Surface tile counts

For the surface count, use the peer page build and cached terrain route.

    node test/reference-viewers/architecture/surface/count.mjs <peer-build> <cache-dir> <output-json>

This compares the aligned grid with the MapLibre render-to-texture tile list
at the 17 terrain route poses, with pitch set to 0 or 60 degrees and pixel
ratio set to 1 or 2. The prototype uses the route target elevation as a flat
surface and the current source error and imagery limits. It reports the
default CSS-pixel cut and a device-pixel sensitivity case. Counts are
untimed. The optional countHeadless.mjs uses the same flat height on both
sides and calls MapLibre's terrain tile cover without starting a browser.
