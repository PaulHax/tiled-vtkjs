"""Counts Gaussian adapter refusal events (flag T builds) after the orbit and shows the first few.

usage: python3 stuck-adapter-events.py <run.json>...
"""
import json, sys
from collections import Counter

for f in sys.argv[1:]:
    r = json.load(open(f))
    ev = {e["label"]: e["t"] for e in r["events"]}
    start, end = ev.get("orbit-start"), ev.get("orbit-end")
    if end is None:
        continue
    adapter = [e for e in (r.get("dbgEvents") or []) if e[1] not in ("draw",) and e[0] >= start]
    c = Counter(e[1] for e in adapter)
    late = Counter(e[1] for e in adapter if e[0] >= end + 30000)
    fin = r.get("final") or {}
    print(f"{f.split('/')[-1]:12s} drawn {fin.get('drawnTiles')} maxDepth {fin.get('maxDepth')} after orbit {dict(c)} in last 10 s {dict(late)}")
    for e in [x for x in adapter if x[1] != "submit-grow"][:3]:
        print(f"   {(e[0] - end) / 1000:7.3f}s {json.dumps(e[1:])[:400]}")
    grows = [x for x in adapter if x[1] == "submit-grow"][:3]
    for e in grows:
        print(f"   {(e[0] - end) / 1000:7.3f}s {json.dumps(e[1:])[:300]}")
