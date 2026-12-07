"""Classifies stuck.mjs runs and summarises the member's steady state after the orbit.

usage: python3 stuck-analyze.py [-v] <run.json>...
Per run: final drawn tiles / max depth, absolute sharpness (variance of Laplacian of the
480x320 centre readback) at the orbit-final frame, .glb request starts/aborts after the
orbit, selection passes after the orbit, and (with -v) the final per-tile states.
"""
import base64, json, sys
from collections import Counter
import numpy as np

verbose = "-v" in sys.argv
files = [a for a in sys.argv[1:] if a != "-v"]


def lapvar(shot):
    a = np.frombuffer(base64.b64decode(shot["b64"]), np.uint8).reshape(shot["h"], shot["w"], 3).astype(np.float32)
    g = a @ np.array([0.299, 0.587, 0.114], np.float32)
    lap = -4 * g[1:-1, 1:-1] + g[:-2, 1:-1] + g[2:, 1:-1] + g[1:-1, :-2] + g[1:-1, 2:]
    return float(lap.var())


rows = []
for f in files:
    r = json.load(open(f))
    ev = {e["label"]: e for e in r.get("events", [])}
    fin = r.get("final") or {}
    if "orbit-end" not in ev:
        print(f, "incomplete", r.get("error", "")[:200]); continue
    o_node = ev["orbit-start"]["node"]
    o_end = ev["orbit-end"]["t"]
    shots = {s["tag"]: s for s in r.get("shots", []) if "b64" in s}
    sharp_final = lapvar(shots["orbitfinal"]) if "orbitfinal" in shots else None
    sharp_zoom = lapvar(shots["zoomref"]) if "zoomref" in shots else None
    obs = [(round((s["t"] - o_end) / 1000), round(lapvar(s), 2)) for s in r["shots"] if s.get("tag", "").startswith("obs") and "b64" in s]
    req = [q for q in r.get("requests", []) if q[0] >= o_node]
    starts = Counter(q[2] for q in req if q[1] == "start")
    fails = sum(1 for q in req if q[1] == "fail")
    passes = [p for p in (r.get("passes") or []) if p["t"] >= o_end]
    last_pass = (passes[-1]["t"] - o_end) / 1000 if passes else None
    stuck = fin.get("drawnTiles") == 1 and fin.get("maxDepth") == 0
    form = ""
    if stuck or (fin.get("maxDepth") or 99) < 8:
        form = "churn" if sum(starts.values()) > 500 else "silent"
    name = f.split("/")[-1][:-5]
    rows.append((name, stuck, form))
    print(f"{name:14s} final drawn {fin.get('drawnTiles')!s:>3} maxDepth {fin.get('maxDepth')!s:>3} sharp(final) {sharp_final and round(sharp_final, 2)!s:>5} "
          f"sharp(zoomref) {sharp_zoom and round(sharp_zoom, 2)!s:>5} {'STUCK' if stuck else 'ok   '} {form:6s} glb starts {sum(starts.values()):5d} aborts {fails:5d} "
          f"top {starts.most_common(3)} passes>end {len(passes)} last {last_pass and round(last_pass, 1)} s")
    if verbose:
        print("   sharpness over time (s after orbit end, lapvar):", obs)
        fi = r.get("finalInspect")
        if fi:
            print("   drawn", fi["drawn"], "presented", fi.get("presented"), "submitted", fi["submitted"])
            print("   desired", fi["desired"])
            print("   requested", fi["requested"])
            print("   memoryConstrained", fi["memoryConstrained"], "refusal", fi["rendererRefusal"], "resource", fi["resourceState"], "blockedGroups", fi["blockedGroups"], "unavailable", fi["unavailable"])
            print("   queue", fi["queue"])
            print("   passes", fi["selectionPasses"], "skipped", fi["skipped"], "refreshing", fi["refreshing"], "refreshAgain", fi["refreshAgain"], "drawSetDirty", fi["drawSetDirty"])
            print("   states [id, tileState, queue, readiness, retained, blocked, unavailable, inDemand]:")
            for s in fi["states"]:
                print("     ", s)
        if passes:
            p = passes[-1]
            print("   last pass:", {k: p.get(k) for k in ("resolvedId", "unchanged", "kept", "excluded", "adm", "cancels", "retires", "drawn")})
print("stuck", sum(1 for _, s, _ in rows if s), "of", len(rows), Counter(f for _, s, f in rows if f))
