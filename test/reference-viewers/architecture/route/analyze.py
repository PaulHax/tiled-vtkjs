"""Per-run and per-variant metrics for the Polish close-zoom route.

usage: python3 analyze.py <dir-with-runs> [<dir> ...]
Each run is <variant>-<rep>.json with <variant>-<rep>.images.json beside it.
Writes summary.json in the first directory and prints a table.
"""
import glob, json, os, sys
import numpy as np


def pct(values, q):
    return float(np.percentile(values, q)) if len(values) else None


def persistent_after(rows, ok, key="tSinceGestureEnd"):
    """First time after gesture end from which every later row satisfies ok."""
    t = None
    for row in rows:
        if row[key] < 0:
            continue
        if ok(row):
            t = row[key] if t is None else t
        else:
            t = None
    return t


def phase_metrics(r, img, phase, start, end, ref):
    ev = {e["label"]: e["t"] for e in r["events"]}
    t0, t1, tr = ev[start], ev[end], ev[ref]
    samples = [s for s in r["samples"] if "q" in s]
    motion = [s for s in samples if t0 <= s["t"] <= t1]
    window = [s for s in samples if t0 <= s["t"] <= tr]
    after = [s for s in samples if t1 <= s["t"] <= tr]
    intervals = [s["interval"] for s in motion if s.get("interval")]
    raf = [i for t, i in r["raf"] if t0 <= t <= t1]
    frames = [f for f in r["frames"] if t0 <= f["t"] <= t1]
    # quality integral over [start, ref] as a step function
    qint = 0.0
    for a, b in zip(window, window[1:]):
        qint += (1 - a["q"]) * (b["t"] - a["t"])
    cuts = 0
    prev_adj = None
    for s in window:
        if s["adj"] and s["adj"].startswith("emergency-cut") and s["adj"] != prev_adj:
            cuts += 1
        prev_adj = s["adj"]
    # displayed-splat collapses: displayed halves between consecutive frames
    collapses = []
    for a, b in zip(window, window[1:]):
        if a["displayed"] > 50000 and b["displayed"] < 0.5 * a["displayed"]:
            collapses.append({"t": b["t"] - t1, "from": [a["drawnTiles"], a["maxDepth"], a["displayed"]], "to": [b["drawnTiles"], b["maxDepth"], b["displayed"]], "q": b["q"], "regime": b["regime"]})
    root_ms = 0.0
    for a, b in zip(after, after[1:]):
        if a["maxDepth"] <= 1:
            root_ms += b["t"] - a["t"]
    # first time after gesture end the member reports nothing pending
    ready = next((s["t"] - t1 for s in after if not s["qPending"] and s["rPendingTiles"] == 0 and s["rPendingJobs"] == 0 and s["subJobs"] == 0 and not s["pendingSort"] and not s["pendingPrep"]), None)
    rows = img["phases"].get(phase, {}).get("rows", [])
    post = [row for row in rows if 0 <= row["tSinceGestureEnd"] <= 5000]
    return {
        "motionMs": t1 - t0,
        "presentIntervalP50": pct(intervals, 50), "presentIntervalP95": pct(intervals, 95), "presentIntervalP99": pct(intervals, 99),
        "presentedFrames": len(intervals),
        "rafP50": pct(raf, 50), "rafP95": pct(raf, 95), "rafP99": pct(raf, 99),
        "cpuPrepareP50": pct([f["prep"] for f in frames], 50), "cpuPrepareP95": pct([f["prep"] for f in frames], 95),
        "queueWaitP50": pct([f["wait"] for f in frames], 50), "queueWaitP95": pct([f["wait"] for f in frames], 95),
        "minQ": min((s["q"] for s in window), default=None),
        "qDeficitMs": qint,
        "emergencyCuts": cuts,
        "displayCollapses": collapses,
        "rootOnlyMsAfterGesture": root_ms,
        "memberIdleAfterEndMs": ready,
        "maxDesiredDepth": max((s["desiredMaxDepth"] for s in window), default=None),
        "minDrawnMaxDepthAfterEnd": min((s["maxDepth"] for s in after), default=None),
        "sharpRelMean0to5s": float(np.mean([row["sharpRel"] for row in post])) if post and all(row["sharpRel"] is not None for row in post) else None,
        "sharpRelMin0to5s": float(np.min([row["sharpRel"] for row in post])) if post and all(row["sharpRel"] is not None for row in post) else None,
        "timeToSharp80Ms": persistent_after(rows, lambda row: row["sharpRel"] is not None and row["sharpRel"] >= 0.8),
        "timeToMatchMs": persistent_after(rows, lambda row: row["mad"] <= 3 and row["frac32"] <= 0.02),
        "settleWaitMs": r.get("zoomSettleAfterHoldMs" if phase == "zoom" else "orbitSettleAfterHoldMs"),
    }


def main():
    dirs = sys.argv[1:]
    runs = {}
    for d in dirs:
        for path in sorted(glob.glob(os.path.join(d, "*.json"))):
            if path.endswith(".images.json") or path.endswith("summary.json"):
                continue
            name = os.path.basename(path)[:-5]
            r = json.load(open(path))
            if r.get("error") or "samples" not in r:
                runs[name] = {"error": r.get("error", "no samples")[:300]}
                continue
            img_path = path[:-5] + ".images.json"
            img = json.load(open(img_path)) if os.path.exists(img_path) else {"phases": {}}
            runs[name] = {
                "url": r["url"], "adapter": r["adapter"], "started": r["started"],
                "finalCamZ": r["final"]["camZ"],
                "zoom": phase_metrics(r, img, "zoom", "zoom-start", "zoom-end", "zoom-ref"),
                "orbit": phase_metrics(r, img, "orbit", "orbit-start", "orbit-end", "orbit-ref"),
            }
    json.dump(runs, open(os.path.join(dirs[0], "summary.json"), "w"), indent=1)
    cols = ["presentIntervalP50", "presentIntervalP95", "presentIntervalP99", "rafP95", "queueWaitP95", "minQ", "qDeficitMs", "emergencyCuts", "rootOnlyMsAfterGesture", "sharpRelMean0to5s", "timeToSharp80Ms", "timeToMatchMs", "memberIdleAfterEndMs"]
    for phase in ("zoom", "orbit"):
        print("==", phase)
        print("run".ljust(14), " ".join(c[:12].rjust(12) for c in cols), "collapses")
        for name, m in runs.items():
            if "error" in m:
                print(name.ljust(14), "ERROR", m["error"][:100])
                continue
            p = m[phase]
            fmt = lambda v: ("-" if v is None else (f"{v:.3f}" if isinstance(v, float) and abs(v) < 10 else f"{v:.0f}" if isinstance(v, (int, float)) else str(v))).rjust(12)
            print(name.ljust(14), " ".join(fmt(p[c]) for c in cols), len(p["displayCollapses"]), [round(c["t"]) for c in p["displayCollapses"]])


main()
