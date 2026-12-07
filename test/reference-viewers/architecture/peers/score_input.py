"""Input feel from `run.mjs --mode input` runs.

usage: python3 score_input.py <dir containing <viewer>/run.json> ...
Wheel notch: time from the wheel event until the camera eye has covered 50/90/98% of its
final displacement (a jump completes in one frame, an eased zoom takes hundreds of ms).
Flick: eye displacement at pointer release and after it (inertia distance and duration).
"""
import glob, json, os, sys
import numpy as np

out = {}
for d in sys.argv[1:]:
    for rp in sorted(glob.glob(os.path.join(d, "*", "run.json"))):
        r = json.load(open(rp))
        if r.get("mode") != "input" or "phases" not in r:
            out[os.path.basename(os.path.dirname(rp))] = {"error": r.get("error")}
            continue
        ev = r.get("events", [])
        res = {"viewer": r["viewer"], "gpu": r.get("gpu"), "adapter": r.get("adapter")}
        for ph in r["phases"]:
            s = np.array(ph["samples"])
            if len(s) < 3:
                continue
            t, eye = s[:, 0], s[:, 1:4]
            lo, hi = t[0], t[-1]
            if ph["name"].startswith("wheel"):
                te = [e[1] for e in ev if e[0] == "wheel" and lo <= e[1] <= hi]
                if not te:
                    res[ph["name"]] = {"error": "no wheel event"}
                    continue
                t_ev = te[0]
                base = eye[t <= t_ev][-1] if (t <= t_ev).any() else eye[0]
                disp = np.linalg.norm(eye - base, axis=1)
                final = disp[-1]
                after = t > t_ev
                def reach(f):
                    idx = np.where(after & (disp >= f * final))[0]
                    return float(t[idx[0]] - t_ev) if len(idx) and final > 1e-6 else None
                res[ph["name"]] = {"displacementM": float(final), "t50ms": reach(0.5), "t90ms": reach(0.9), "t98ms": reach(0.98),
                                   "framesTo98": int(np.sum(after & (disp < 0.98 * final) & (t < t_ev + 3000))) + 1 if final > 1e-6 else None}
            else:
                down = [e[1] for e in ev if e[0] == "pointerdown" and lo <= e[1] <= hi]
                up = [e[1] for e in ev if e[0] == "pointerup" and lo <= e[1] <= hi]
                if not down or not up:
                    res[ph["name"]] = {"error": "no pointer events"}
                    continue
                base = eye[t <= down[0]][-1] if (t <= down[0]).any() else eye[0]
                disp = np.linalg.norm(eye - base, axis=1)
                at_up = disp[t <= up[-1]][-1] if (t <= up[-1]).any() else 0.0
                final = disp[-1]
                step = np.r_[0, np.linalg.norm(np.diff(eye, axis=0), axis=1)]
                moving = np.where((t > up[-1]) & (step > max(1e-4, 0.002 * final)))[0]
                res[ph["name"]] = {"atReleaseM": float(at_up), "finalM": float(final), "afterReleaseM": float(np.linalg.norm(eye[-1] - eye[t <= up[-1]][-1])) if (t <= up[-1]).any() else None,
                                   "keepsMovingMs": float(t[moving[-1]] - up[-1]) if len(moving) else 0.0}
        out[os.path.basename(os.path.dirname(rp))] = res
print(json.dumps(out, indent=1))
json.dump(out, open(os.path.join(sys.argv[1], "input-summary.json"), "w"), indent=1)
