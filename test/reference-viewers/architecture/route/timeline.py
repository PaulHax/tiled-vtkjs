"""Per-depth latency timeline after a gesture from a TRACE=1 route run.

usage: python3 timeline.py <run.json> <id-to-uri.json> [zoom|orbit]
For every tile in the settled frame's drawn set, plus its ancestors that were drawn
on the way, finds (relative to gesture end): first desired, first requested,
queue queued/active/ready, network start/response/end, submitted (admitted to the
renderer), and presented (drawn). Prints per-depth medians of each stage and the
gaps between them; writes <run>.timeline.json.
"""
import json, sys
from collections import defaultdict
import numpy as np

run_path, map_path = sys.argv[1:3]
phase = sys.argv[3] if len(sys.argv) > 3 else "zoom"
r = json.load(open(run_path))
id_uri = json.load(open(map_path))
uri_id = {u: i for i, u in id_uri.items()}
ev = {e["label"]: e["t"] for e in r["events"]}
start, end, ref = ev[f"{phase}-start"], ev[f"{phase}-end"], ev[f"{phase}-ref"]

first = defaultdict(dict)
for t, tid, s in r["tileTrace"]:
    if t < start or t > ref:
        continue
    tokens = []
    i = 0
    while i < len(s):
        if s[i] == "q":
            tokens.append(s[i:i + 2]); i += 2
        else:
            tokens.append(s[i]); i += 1
    for tok in tokens:
        first[tid].setdefault(tok, t)
net = {}
for n in r.get("network", []):
    if "start" not in n:
        continue
    path = n["url"].split("/gaussian-city/")[-1]
    tid = uri_id.get(path)
    if tid is None or n["start"] < start - 1000 or n["start"] > ref:
        continue
    s0 = n["start"]
    net.setdefault(tid, {"netStart": s0, "netResponse": s0 + n["responseStart"], "netEnd": s0 + n["responseEnd"], "ttfb": n["responseStart"] - max(0, n["requestStart"]), "transfer": n["responseEnd"] - n["responseStart"]})

final_drawn = [tid for tid, st in first.items() if "P" in st]
depth = lambda tid: tid.count("/")
stages = ["D", "R", "qq", "qa", "netStart", "netResponse", "netEnd", "qr", "S", "P"]
rows = []
for tid, st in first.items():
    if "P" not in st and "S" not in st:
        continue
    row = {"id": tid, "depth": depth(tid)}
    for k in ["D", "R", "qq", "qa", "qr", "S", "P"]:
        if k in st:
            row[k] = st[k] - end
    for k, v in net.get(tid, {}).items():
        row[k] = v - end if k.startswith("net") else v
    rows.append(row)
by_depth = defaultdict(list)
for row in rows:
    by_depth[row["depth"]].append(row)
summary = {}
print(f"{phase}: times in ms relative to gesture end; median (count) per depth")
print("depth n   " + " ".join(s.rjust(9) for s in stages) + "     ttfb transfer")
for d in sorted(by_depth):
    rs = by_depth[d]
    med = {}
    for s in stages + ["ttfb", "transfer"]:
        vals = [x[s] for x in rs if s in x]
        med[s] = (float(np.median(vals)), len(vals)) if vals else (None, 0)
    summary[d] = med
    print(f"{d:5d} {len(rs):3d} " + " ".join((f"{med[s][0]:9.0f}" if med[s][0] is not None else "        -") for s in stages) + " " + " ".join((f"{med[s][0]:8.0f}" if med[s][0] is not None else "       -") for s in ("ttfb", "transfer")))
# Stage gaps per tile: where each tile's time went.
gaps = defaultdict(list)
pairs = [("D", "R", "desired->requested (selection/throttle)"), ("R", "netStart", "requested->network start (queue/concurrency)"), ("netStart", "netEnd", "network"), ("netEnd", "qr", "network end->decoded"), ("qr", "S", "decoded->admitted (admission/group)"), ("S", "P", "admitted->presented (publication/sort)")]
for row in rows:
    for a, b, label in pairs:
        if a in row and b in row:
            gaps[label].append(row[b] - row[a])
print("stage gaps over all traced tiles (median / p90 / n):")
for a, b, label in pairs:
    v = gaps[label]
    if v:
        print(f"  {label:45s} {np.median(v):7.0f} {np.percentile(v, 90):7.0f} {len(v):4d}")
pub = r.get("pubTrace", [])
json.dump({"phase": phase, "rows": rows, "perDepth": summary, "gaps": {k: [float(np.median(v)), float(np.percentile(v, 90)), len(v)] for k, v in gaps.items() if v}, "publications": [[p[0] - end] + p[1:] for p in pub if start <= p[0] <= ref]}, open(run_path[:-5] + f".timeline-{phase}.json", "w"), indent=1)
active = [n for n in r.get("network", []) if "start" in n and start <= n["start"] <= ref]
if active:
    # concurrency over time: how many tile requests are in flight
    events = sorted([(n["start"], 1) for n in active] + [(n["start"] + n["responseEnd"], -1) for n in active])
    cur = peak = 0
    for _, dlt in events:
        cur += dlt; peak = max(peak, cur)
    print(f"network: {len(active)} tile requests in window, peak in flight {peak}, median ttfb {np.median([n['responseStart'] - max(0, n['requestStart']) for n in active]):.0f} ms, median total {np.median([n['responseEnd'] for n in active]):.0f} ms")
print(f"publications in window: {sum(1 for p in pub if start <= p[0] <= ref)}")
