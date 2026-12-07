"""Sharpness, quality and drawn-depth curves after each gesture, one line per run.

usage: python3 plot-curves.py <out.png> <run.json> [<run.json> ...]
Needs <run>.images.json beside each run (images.py).
"""
import json, sys
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

out, paths = sys.argv[1], sys.argv[2:]
fig, axes = plt.subplots(3, 2, figsize=(13, 10), sharex="col")
colors = plt.rcParams["axes.prop_cycle"].by_key()["color"]
variants = sorted({p.split("/")[-1].split("-")[0] for p in paths})
for path in paths:
    name = path.split("/")[-1][:-5]
    color = colors[variants.index(name.split("-")[0]) % len(colors)]
    r = json.load(open(path))
    img = json.load(open(path[:-5] + ".images.json"))
    ev = {e["label"]: e["t"] for e in r["events"]}
    for col, (phase, start, end, ref) in enumerate((("zoom", "zoom-start", "zoom-end", "zoom-ref"), ("orbit", "orbit-start", "orbit-end", "orbit-ref"))):
        rows = img["phases"].get(phase, {}).get("rows", [])
        axes[0][col].plot([x["tSinceGestureEnd"] / 1000 for x in rows], [x["sharpRel"] for x in rows], color=color, label=name, alpha=0.8)
        s = [x for x in r["samples"] if "q" in x and ev[start] <= x["t"] <= ev[ref]]
        t = [(x["t"] - ev[end]) / 1000 for x in s]
        axes[1][col].step(t, [x["q"] for x in s], where="post", color=color, alpha=0.8)
        axes[2][col].step(t, [x["maxDepth"] for x in s], where="post", color=color, alpha=0.8)
        axes[0][col].set_title(f"{phase}: time since gesture end (s)")
for col in range(2):
    axes[0][col].set_ylabel("sharpness / settled (Laplacian var)")
    axes[1][col].set_ylabel("governor viewQualityFraction")
    axes[2][col].set_ylabel("deepest drawn tile depth")
    for row in range(3):
        axes[row][col].axvline(0, color="k", lw=0.5)
        axes[row][col].grid(alpha=0.3)
axes[0][0].legend(fontsize=7, ncol=2)
fig.tight_layout()
fig.savefig(out, dpi=110)
print("wrote", out)
