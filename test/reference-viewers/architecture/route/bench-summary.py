"""Static forced-repaint bench summary and same-camera image difference.

usage: python3 bench-summary.py <a-run.json> <b-run.json>
Prints per-run frame statistics over the 300-frame bench and the RGB difference
between the two runs' settled 'benchref' readbacks.
"""
import base64, json, sys
import numpy as np


def frames(r):
    a, b = r["bench"]["range"]
    f = r["frames"][a:b]
    ev = {e["label"]: e["t"] for e in r["events"]}
    raf = [i for t, i in r["raf"] if ev["bench-start"] <= t <= ev["bench-end"]]
    q = lambda xs, p: float(np.percentile(xs, p))
    wait = [x["wait"] for x in f]
    total = [x["end"] - x["t"] for x in f]
    return {
        "frames": len(f), "displayed": r["bench"]["snapshot"]["displayed"], "drawnTiles": r["bench"]["snapshot"]["drawnTiles"],
        "settled": r["bench"]["stillSettled"],
        "queueWaitP50": q(wait, 50), "queueWaitP95": q(wait, 95),
        "frameP50": q(total, 50), "frameP95": q(total, 95),
        "cpuPrepP50": q([x["prep"] for x in f], 50), "cpuSubmitP50": q([x["submit"] for x in f], 50),
        "rafP50": q(raf, 50), "rafP95": q(raf, 95),
    }


def image(r):
    g = next(s for s in r["shots"] if s["tag"] == "benchref")
    return np.frombuffer(base64.b64decode(g["b64"]), np.uint8).reshape(g["h"], g["w"], 3).astype(np.int16)


a, b = (json.load(open(p)) for p in sys.argv[1:3])
out = {"a": sys.argv[1], "b": sys.argv[2], "aStats": frames(a), "bStats": frames(b)}
d = np.abs(image(a) - image(b))
out["diff"] = {"maxAbs": int(d.max()), "meanAbs": float(d.mean()), "fracOver8": float((d.max(axis=2) > 8).mean()), "fracOver32": float((d.max(axis=2) > 32).mean())}
print(json.dumps(out, indent=1))
