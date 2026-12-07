"""Lists .glb requests that started but neither finished nor failed by the end of a stuck.mjs run.

usage: python3 stuck-hung.py <run.json>...
Times are seconds relative to the orbit end.
"""
import json, sys

for f in sys.argv[1:]:
    r = json.load(open(f))
    ev = {e["label"]: e for e in r["events"]}
    if "orbit-end" not in ev:
        continue
    endn = ev["orbit-end"]["node"]
    open_ = {}
    for q in r.get("requests", []):
        if q[1] == "start":
            open_.setdefault(q[2], []).append(q[0])
        elif open_.get(q[2]):
            open_[q[2]].pop(0)
    hung = {k: [round((t - endn) / 1000, 1) for t in v] for k, v in open_.items() if v}
    fin = r.get("final") or {}
    print(f"{f.split('/')[-1]:16s} drawn {fin.get('drawnTiles')} maxDepth {fin.get('maxDepth')} hung requests {hung}")
