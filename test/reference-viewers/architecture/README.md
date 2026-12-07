# Streaming architecture measurements

Run from the tiled-vtkjs checkout in WSL. Install the reference viewer packages
with the shared lock.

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
