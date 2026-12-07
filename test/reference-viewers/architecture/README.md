# Streaming architecture measurements

Run from the tiled-vtkjs checkout in WSL. The shared lock is optional when
installing the reference viewer packages and coordinates access to the GPU
during benchmarks.

    export TILED_VTKJS_MACHINE_LOCK=/path/to/benchmark.lock
    flock -s "$TILED_VTKJS_MACHINE_LOCK" npm ci --prefix test/reference-viewers

The scripts use the Windows Chrome CDP bridge. The benchmark launcher checks
the GPU renderer before collecting timings.

## City and pacing routes

Build a probe-enabled explorer and serve it on loopback with the example Vite
config. Pass M for an unminified build with source maps.

    bench=test/reference-viewers/architecture
    flock -s "$TILED_VTKJS_MACHINE_LOCK" node "$bench/route/build-variant.mjs" A <distDir>
    flock -x "$TILED_VTKJS_MACHINE_LOCK" node "$bench/route/route.mjs" <port> <outPrefix>

Use TRACE=1 with the route to get the input for timeline.py, which also needs
the mapping from tile IDs to URIs. The images.py and analyze.py scripts
calculate sharpness and per-phase submission statistics.

The stuck.mjs, longtasks.mjs and pacing.mjs batch drivers take the lock for
each run. Analyze their output with the corresponding Python scripts. Python
analysis uses NumPy, Pillow and Matplotlib.

## Peer routes

Set TILED_VTKJS_PEER_DATA to the data directory containing the recorded poses
under tracks/ and the cache under cache/. Build the peer pages and the
probe-enabled explorer under separate shared locks.

    bench=test/reference-viewers/architecture/peers
    flock -s "$TILED_VTKJS_MACHINE_LOCK" node "$bench/build-peers.mjs" . "$TILED_VTKJS_PEER_DATA/builds/peers"
    flock -s "$TILED_VTKJS_MACHINE_LOCK" node "$bench/build-native.mjs" . <native-dist>

Set TILED_VTKJS_BENCH_TLS_KEY and TILED_VTKJS_BENCH_TLS_CERT to a local TLS
key and certificate for the loopback HTTP/2 benchmark servers. Then run
the peer driver.

    node "$bench/run.mjs" --scene city --viewers native,three,cesium --mode route --out <output-dir> --native-dist <native-dist>

The driver locks each viewer run independently. Run the scorer on the folder
containing the refs/ and route/ outputs.

## Selection and surface gates

Run the selection matrix with the reference viewer packages installed.

    SELECTION_GATE_OUT=<output-dir> flock -s "$TILED_VTKJS_MACHINE_LOCK" npx vitest run test/selection/gateG1.test.ts

The gate compares B-all, B-skip, and B-adaptive against the actual reference
traversal and against A using common seeds 1 through 30. It reports paired
quartiles, median and worst seed for zoom and pan at 8, 16 and 25 slots.
The display bars are zero holes, zero root-only frames and at most three
regressions in each qualifying run. The 15% comparison is suspended pending
review. The output includes the raw matrix, summaries and per-frame traces
of the three specified B-skip outliers. A pairing is omitted when either
cut fails to reach the ideal within the recorded tail.

For the surface count, use the peer page build and cached terrain route.

    node test/reference-viewers/architecture/surface/count.mjs <peer-build> <cache-dir> <output-json>

This compares the aligned grid with the MapLibre render-to-texture tile list
at the 17 terrain route poses, with pitch set to 0 or 60 degrees and pixel
ratio set to 1 or 2. The prototype uses the route target elevation as a flat
surface and the current source error and imagery limits. It reports the
default CSS-pixel cut and a device-pixel sensitivity case. Counts are
untimed. The optional countHeadless.mjs uses the same flat height on both
sides and calls MapLibre's terrain tile cover without starting a browser.
