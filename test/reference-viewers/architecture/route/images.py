"""Sharpness and settled-reference difference for one route run.

usage: python3 images.py run.json [--png]
Writes run.images.json beside it (and PNGs of key grabs with --png).
"""
import base64, json, sys, os
import numpy as np
from PIL import Image

path = sys.argv[1]
png = "--png" in sys.argv
r = json.load(open(path))
ev = {e["label"]: e["t"] for e in r["events"]}
base = path[:-5]


def decode(g):
    a = np.frombuffer(base64.b64decode(g["b64"]), np.uint8).reshape(g["h"], g["w"], 3)
    return a


def gray(a):
    return a.astype(np.float32) @ np.array([0.299, 0.587, 0.114], np.float32)


def lap_var(gimg):
    l = (-4 * gimg[1:-1, 1:-1] + gimg[:-2, 1:-1] + gimg[2:, 1:-1] + gimg[1:-1, :-2] + gimg[1:-1, 2:])
    return float(l.var())


def grad_mean(gimg):
    gx = np.diff(gimg, axis=1)[:-1, :]
    gy = np.diff(gimg, axis=0)[:, :-1]
    return float(np.sqrt(gx * gx + gy * gy).mean())


shots = [g for g in r["shots"] if "b64" in g]
refs = {g["tag"]: decode(g) for g in shots if g["tag"] in ("zoomref", "orbitref", "fitted")}
out = {"events": ev, "phases": {}}
for phase, ref_tag, start_label, end_label in (("zoom", "zoomref", "zoom-start", "zoom-end"), ("orbit", "orbitref", "orbit-start", "orbit-end")):
    if ref_tag not in refs:
        continue
    ref = refs[ref_tag].astype(np.int16)
    ref_g = gray(refs[ref_tag])
    ref_sharp = lap_var(ref_g)
    rows = []
    for i, g in enumerate(s for s in shots if s["tag"] == phase):
        a = decode(g)
        d = np.abs(a.astype(np.int16) - ref)
        gi = gray(a)
        rows.append({
            "t": g["t"] - ev[start_label],
            "tSinceGestureEnd": g["t"] - ev[end_label],
            "lapVar": lap_var(gi),
            "gradMean": grad_mean(gi),
            "sharpRel": lap_var(gi) / ref_sharp if ref_sharp else None,
            "mad": float(d.mean()),
            "frac32": float((d.max(axis=2) > 32).mean()),
        })
        if png and (i % 4 == 0):
            Image.fromarray(a).save(f"{base}-{phase}-{i:03d}-{int(g['t'] - ev[start_label])}ms.png")
    if png:
        Image.fromarray(refs[ref_tag]).save(f"{base}-{ref_tag}.png")
    out["phases"][phase] = {"refLapVar": ref_sharp, "refGradMean": grad_mean(ref_g), "rows": rows}
json.dump(out, open(base + ".images.json", "w"))
for phase, p in out["phases"].items():
    print(phase, "ref lapVar", round(p["refLapVar"], 1))
    for row in p["rows"][:: max(1, len(p["rows"]) // 25)]:
        print(f"  t={row['t']:7.0f} sinceEnd={row['tSinceGestureEnd']:7.0f} sharpRel={row['sharpRel']:.3f} mad={row['mad']:.2f} frac32={row['frac32']:.3f}")
