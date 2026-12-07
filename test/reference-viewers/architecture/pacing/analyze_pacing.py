"""Per-run and per-variant pacing/sharpness metrics for pacing.mjs output.

usage: python3 analyze_pacing.py <dir> [refreshMs=16.67]
Writes <dir>/summary.json and prints one table per phase (median over reps).
"""
import base64, glob, json, os, sys
import numpy as np

d = sys.argv[1]
REFRESH = float(sys.argv[2]) if len(sys.argv) > 2 else 1000 / 60
LATE = 1.5 * REFRESH


def pct(v, q):
    return float(np.percentile(v, q)) if len(v) else None


def decode(g):
    return np.frombuffer(base64.b64decode(g["b64"]), np.uint8).reshape(g["h"], g["w"], 3)


def gray(a):
    return a.astype(np.float32) @ np.array([0.299, 0.587, 0.114], np.float32)


def lap_var(g):
    l = -4 * g[1:-1, 1:-1] + g[:-2, 1:-1] + g[2:, 1:-1] + g[1:-1, :-2] + g[1:-1, 2:]
    return float(l.var())


def persistent_after(rows, ok):
    t = None
    for r in rows:
        if r["since"] < 0:
            continue
        if ok(r):
            t = r["since"] if t is None else t
        else:
            t = None
    return t


def phase_metrics(r, name):
    ev = {e["label"]: e for e in r["events"]}
    t0, t1, tr = ev[f"{name}-start"]["t"], ev[f"{name}-end"]["t"], ev[f"{name}-ref"]["t"]
    n0, nr = ev[f"{name}-start"]["node"], ev[f"{name}-ref"]["node"]
    frames = sorted((f for f in r["frames"] if t0 <= f["raf"] <= t1), key=lambda f: f["raf"])
    intervals = [b["raf"] - a["raf"] for a, b in zip(frames, frames[1:])]
    ticks = [i for t, i in r["raf"] if t0 <= t <= t1]
    waits = [f["wait"] for f in frames if f.get("wait") is not None]
    samples = [s for s in r["samples"] if "q" in s and t0 <= s["t"] <= tr]
    qint = sum((1 - a["q"]) * (b["t"] - a["t"]) for a, b in zip(samples, samples[1:]))
    tileQ = [mq[2] for s in samples for mq in s["memberQ"] if mq[1]]
    sse = [x for s in samples for x in s["effSse"] if x is not None]
    lt = [dur for t, dur in r["longtasks"] if t0 <= t <= tr]
    reqs = [q for q in r["requests"] if n0 <= q["t"] <= nr]
    started = sum(1 for q in reqs if q["kind"] == "start")
    aborted = sum(1 for q in reqs if q["kind"] == "fail" and "ABORT" in (q.get("error") or "").upper())
    shots = [g for g in r["shots"] if "b64" in g]
    ref = next((g for g in shots if g["tag"] == f"{name}ref"), None)
    rows = []
    if ref is not None:
        ra = decode(ref).astype(np.int16)
        rs = lap_var(gray(decode(ref)))
        for g in shots:
            if g["tag"] != name:
                continue
            a = decode(g)
            diff = np.abs(a.astype(np.int16) - ra)
            rows.append({"t": g["t"] - t0, "since": g["t"] - t1, "sharp": lap_var(gray(a)) / rs if rs else None,
                         "mad": float(diff.mean()), "frac32": float((diff.max(axis=2) > 32).mean())})
    during = [x["sharp"] for x in rows if x["since"] < 0]
    post = [x["sharp"] for x in rows if 0 <= x["since"] <= 5000]
    inflight = [f.get("inFlight", 0) for f in frames]
    skips = [s["loopSkips"] for s in samples if s.get("loopSkips") is not None]
    dur = t1 - t0
    return {
        "motionMs": dur,
        "frames": len(frames), "fps": len(frames) / dur * 1000 if dur else None,
        "tickRenderFraction": len(frames) / len(ticks) if ticks else None,
        "presentP50": pct(intervals, 50), "presentP95": pct(intervals, 95), "presentP99": pct(intervals, 99),
        "missFraction": float(np.mean(np.array(intervals) > LATE)) if intervals else None,
        "rafP50": pct(ticks, 50), "rafP95": pct(ticks, 95), "rafP99": pct(ticks, 99),
        "rafMissFraction": float(np.mean(np.array(ticks) > LATE)) if ticks else None,
        "cpuP50": pct([f["cpu"] for f in frames], 50), "cpuP95": pct([f["cpu"] for f in frames], 95),
        "gpuWaitP50": pct(waits, 50), "gpuWaitP95": pct(waits, 95),
        "maxInFlight": max(inflight) if inflight else None,
        "inFlightSkips": (max(skips) - min(skips)) if skips else None,
        "minQ": min((s["q"] for s in samples), default=None), "qDeficitMs": qint,
        "minTileQ": min(tileQ) if tileQ else None, "maxEffSse": max(sse) if sse else None,
        "sharpMinDuring": min(during) if during else None,
        "sharpMean0to5s": float(np.mean(post)) if post else None,
        "sharpMin0to5s": float(np.min(post)) if post else None,
        "timeToSharp80Ms": persistent_after(rows, lambda x: x["sharp"] is not None and x["sharp"] >= 0.8),
        "timeToMatchMs": persistent_after(rows, lambda x: x["mad"] <= 3 and x["frac32"] <= 0.02),
        "settleMs": r.get(f"{name}SettleMs"),
        "requestsStarted": started, "requestsAborted": aborted,
        "longTasks": len(lt), "longTaskMs": float(sum(lt)),
    }


runs = {}
for path in sorted(glob.glob(os.path.join(d, "*.json"))):
    base = os.path.basename(path)[:-5]
    if base.startswith("warm") or base == "summary":
        continue
    r = json.load(open(path))
    if r.get("error") or "frames" not in r:
        runs[base] = {"error": (r.get("error") or "no frames")[:300]}
        continue
    phases = sorted({e["label"][:-6] for e in r["events"] if e["label"].endswith("-start")})
    runs[base] = {"variant": r["variant"], "url": r["url"], "adapter": r.get("adapter"),
                  "loop": r.get("loop"), "telemetry": r.get("telemetry"),
                  "finalCam": r["final"]["cam"],
                  "phases": {p: phase_metrics(r, p) for p in phases}}

variants = {}
for name, m in runs.items():
    if "error" in m:
        print("ERROR", name, m["error"][:200])
        continue
    variants.setdefault(m["variant"], []).append(m)

agg = {}
for v, ms in variants.items():
    agg[v] = {}
    for p in ms[0]["phases"]:
        keys = ms[0]["phases"][p].keys()
        agg[v][p] = {}
        for k in keys:
            vals = [m["phases"][p][k] for m in ms if m["phases"].get(p, {}).get(k) is not None]
            agg[v][p][k] = float(np.median(vals)) if vals else None
        agg[v][p]["n"] = len(ms)

json.dump({"runs": runs, "median": agg}, open(os.path.join(d, "summary.json"), "w"), indent=1)
cols = ["presentP50", "presentP95", "presentP99", "missFraction", "fps", "tickRenderFraction", "rafP95", "gpuWaitP50", "gpuWaitP95",
        "maxInFlight", "inFlightSkips", "minQ", "minTileQ", "sharpMinDuring", "sharpMean0to5s", "timeToSharp80Ms", "timeToMatchMs",
        "requestsStarted", "requestsAborted", "longTasks", "longTaskMs"]
phases = sorted({p for v in agg.values() for p in v})
for p in phases:
    print("==", p, "(median over reps)")
    print("variant".ljust(14), " ".join(c[:9].rjust(9) for c in cols), " n")
    for v, a in agg.items():
        if p not in a:
            continue
        fmt = lambda x: "-".rjust(9) if x is None else (f"{x:9.3f}" if abs(x) < 10 else f"{x:9.0f}")
        print(v.ljust(14), " ".join(fmt(a[p].get(c)) for c in cols), int(a[p]["n"]))
