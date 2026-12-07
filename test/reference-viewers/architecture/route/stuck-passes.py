"""Prints consecutive member selection passes from a stuck.mjs run built with flag T.

usage: python3 stuck-passes.py <run.json> [count] [fromSecondsAfterOrbitEnd]
Shows each pass's kept queue selection diff, exclusions, admissions, cancels and drawn set,
relative to the previous pass, plus draw/omit/blockGroup events in between.
"""
import json, sys

r = json.load(open(sys.argv[1]))
count = int(sys.argv[2]) if len(sys.argv) > 2 else 8
ev = {e["label"]: e["t"] for e in r["events"]}
end = ev["orbit-end"]
start_s = float(sys.argv[3]) if len(sys.argv) > 3 else None
passes = r["passes"]
if start_s is None:
    sel = passes[-count:]
else:
    sel = [p for p in passes if p["t"] - end >= start_s * 1000][:count]
first = passes.index(sel[0])
prev = passes[first - 1] if first > 0 else None
events = r.get("dbgEvents") or []
for p in sel:
    kept = set(p.get("kept") or [])
    pk = set(prev.get("kept") or []) if prev else set()
    print(f"t={(p['t'] - end) / 1000:8.3f}s resolved={p.get('resolvedId')} unchanged={p.get('unchanged')} refreshAgain={p.get('refreshAgain')}")
    print(f"   kept +{sorted(kept - pk)} -{sorted(pk - kept)} (n={len(kept)})")
    ex = {k: v for k, v in (p.get("excluded") or {}).items() if not v.startswith("submitted")}
    print(f"   excluded(non-submitted) {ex}")
    print(f"   adm {p.get('adm')}")
    print(f"   cancels {p.get('cancels')} retires {p.get('retires')}")
    if not prev or prev.get("drawn") != p.get("drawn") or prev.get("requested") != p.get("requested") or prev.get("desired") != p.get("desired"):
        print(f"   drawn {p.get('drawn')}")
        print(f"   requested {p.get('requested')}")
        print(f"   desired {p.get('desired')}")
        print(f"   blocked {p.get('blocked')}")
    nxt = passes[passes.index(p) + 1]["t"] if passes.index(p) + 1 < len(passes) else 1e30
    for e in events:
        if p["t"] <= e[0] < nxt and e[1] != "draw":
            print("   event", e[1:])
    prev = p
