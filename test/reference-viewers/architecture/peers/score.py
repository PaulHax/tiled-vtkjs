"""Scores peer benchmark runs.

usage: python3 score.py <sceneDir> [--filmstrip-repeat 1]

<sceneDir>/route/<viewer>-r<k>-<net>/run.json   route runs (screencast frames beside them)
<sceneDir>/refs/<viewer>/run.json               settled references (one jpg per ref pose)
Writes <sceneDir>/summary.json, <sceneDir>/filmstrip.png, <sceneDir>/curves.png.
"""
import glob, json, math, os, re, sys
import numpy as np
from PIL import Image, ImageDraw

scene_dir = sys.argv[1]
film_repeat = int(sys.argv[sys.argv.index("--filmstrip-repeat") + 1]) if "--filmstrip-repeat" in sys.argv else 1
REFRESH = 1000 / 60


def gray(a):
    return a[..., :3].astype(np.float32) @ np.array([0.299, 0.587, 0.114], np.float32)


def lap_var(g):
    l = -4 * g[1:-1, 1:-1] + g[:-2, 1:-1] + g[2:, 1:-1] + g[1:-1, :-2] + g[1:-1, 2:]
    return float(l.var())


def pct(xs, p):
    return float(np.percentile(xs, p)) if len(xs) else None


def crop_box(run):
    r = run["rect"]
    if run["scene"] == "city":
        zx, zy = (run["track"].get("zoomAt") or [455, 365])
        cx, cy, w, h = zx, zy, 480, 320
    else:
        cx, cy, w, h = r["x"] + r["width"] / 2, r["y"] + r["height"] / 2, 480, 320
    x0 = int(max(r["x"], min(r["x"] + r["width"] - w, cx - w / 2)))
    y0 = int(max(r["y"], min(r["y"] + r["height"] - h, cy - h / 2)))
    return (x0, y0, x0 + w, y0 + h)


def load(path, box):
    return np.asarray(Image.open(path).convert("RGB").crop(box))


def seg_at(track, t):
    for s in track["segments"]:
        if t < s["t1"]:
            return s
    return track["segments"][-1]


def ref_for(track, seg_name):
    """Settled reference that applies to frames of a segment: the pose the segment ends at."""
    order = [s["name"] for s in track["segments"]]
    holds = {r.get("hold") for r in track["refs"] if r.get("hold")}
    i = order.index(seg_name)
    for name in order[i:i + 2]:
        if name in holds:
            return name
    return None


def intervals(ts, lo, hi):
    ts = sorted(t for t in ts if lo <= t <= hi)
    return list(np.diff(ts)) if len(ts) > 1 else []


def pacing(xs):
    if not xs:
        return None
    xs = np.array(xs)
    return {"n": int(len(xs)), "p50": pct(xs, 50), "p95": pct(xs, 95), "p99": pct(xs, 99), "max": float(xs.max()),
            "over1_5": float((xs > 1.5 * REFRESH).mean())}


def depth_of(path):
    m = re.search(r"/tiles/(\d+)/(\d+)\.glb", path)
    return int(m.group(1)) if m else None


def concurrency(reqs):
    ev = []
    for q in reqs:
        if "t1" in q:
            ev += [(q["t0"], 1), (q["t1"], -1)]
    ev.sort()
    cur = peak = 0
    for _, d in ev:
        cur += d
        peak = max(peak, cur)
    return peak


def hold_pose_anchor(run, hold, rows):
    """Use the first compositor capture of the final pose as the comparison anchor."""
    absolute = run["t0"] + hold["t0"]
    poses = run.get("poses") or []
    paints = run.get("frames") or []
    first_pose = next((record for record in poses if record[0] >= absolute), None)
    if first_pose is None or not paints:
        return hold["t0"]

    tagged = run.get("paintPoseTimes")
    if tagged:
        submitted = next((end for start, end, pose in tagged if pose is not None and pose >= absolute), None)
    else:
        # The archived driver runs its pose callback after the renderer on a
        # shared rAF tick. The next tick is the first eligible scene paint.
        earliest_tick = next((ts for ts in run.get("raf", []) if ts > first_pose[0]), first_pose[0])
        submitted = next((end for start, end, *_ in paints if start >= earliest_tick), None)
    if submitted is None:
        return hold["t1"]

    # The capture timestamp is the compositor frame's start. The first
    # compositor tick after submission can present the submitted camera.
    presentation = next((ts for ts in run.get("raf", []) if ts > submitted), submitted)
    return next((r["t"] for r in rows if r["t"] >= presentation - run["t0"]), hold["t1"])


def score_run(run_dir, refs):
    run = json.load(open(os.path.join(run_dir, "run.json")))
    if run.get("error") or "t0" not in run:
        return {"dir": run_dir, "error": run.get("error", "no route")}
    tr = run["track"]
    t0 = run["t0"]
    box = crop_box(run)
    ref_imgs = {}
    for r in refs.get("refs", []):
        ref_imgs[r["name"]] = load(os.path.join(refs["dir"], r["file"]), box)
    ref_sharp = {k: lap_var(gray(v)) for k, v in ref_imgs.items()}
    rows = []
    prev = None
    for f in run.get("screencast", []):
        t = f["ts"] - t0
        if t < -500 or t > tr["duration"] + 200:
            continue
        img = load(os.path.join(run_dir, f["file"]), box)
        g = gray(img)
        s = seg_at(tr, max(0, t))
        rn = ref_for(tr, s["name"])
        row = {"t": t, "seg": s["name"], "kind": s["kind"], "lap": lap_var(g), "ref": rn}
        if rn in ref_imgs:
            ref = ref_imgs[rn]
            d = np.abs(img.astype(np.int16) - ref.astype(np.int16))
            row["sharpRel"] = row["lap"] / ref_sharp[rn] if ref_sharp[rn] else None
            row["mad"] = float(d.mean())
            row["frac32"] = float((d.max(axis=2) > 32).mean())
            blank = img.max(axis=2) < 12
            ref_blank = ref.max(axis=2) < 12
            row["holes"] = float((blank & ~ref_blank).mean())
        row["step"] = float(np.abs(g - prev).mean()) if prev is not None else None
        prev = g
        rows.append(row)
    segs = {s["name"]: s for s in tr["segments"]}
    out = {"dir": run_dir, "viewer": run["viewer"], "repeat": run.get("repeat"), "net": run.get("net"), "gpu": run.get("gpu"),
           "url": run.get("url"), "settings": run.get("settings"), "initialSettleMs": run.get("initialSettleMs"),
           "frames": len(rows), "captureFps": len(rows) / (tr["duration"] / 1000) if rows else 0, "gestures": {}, "holds": {}}
    # Pacing by segment kind.
    paints = [p - t0 for p in run.get("paints", [])]
    raf = [p - t0 for p in run.get("raf", [])]
    # Preserve intervals crossing two consecutive movements, but exclude idle time.
    spans = []
    for s in tr["segments"]:
        if spans and spans[-1][0] == s["kind"] and spans[-1][2] == s["t0"]:
            spans[-1] = (s["kind"], spans[-1][1], s["t1"])
        else:
            spans.append((s["kind"], s["t0"], s["t1"]))
    for kind in ("gesture", "hold"):
        for label, ticks in (("Paint", paints), ("Raf", raf)):
            out[kind + label] = pacing([
                dt for k, lo, hi in spans if k == kind
                for dt in intervals(ticks, lo, hi)
            ])
    out["longTasksMs"] = float(sum(d for _, d in run.get("longtasks", [])))
    # Gesture metrics: minimum relative sharpness while moving, time to sharp after.
    for s in tr["segments"]:
        if s["kind"] != "gesture":
            continue
        name = s["name"]
        i = [x["name"] for x in tr["segments"]].index(name)
        hold = tr["segments"][i + 1] if i + 1 < len(tr["segments"]) else None
        if hold and hold["kind"] != "hold":
            hold = None
        span = [r for r in rows if s["t0"] <= r["t"] < (hold["t1"] if hold else s["t1"]) and r.get("sharpRel") is not None]
        moving = [r for r in span if r["t"] < s["t1"]]
        after = [r for r in span if r["t"] >= s["t1"]]
        g = {
            "durMs": s["dur"],
            "paint": pacing(intervals(paints, s["t0"], s["t1"])),
            "raf": pacing(intervals(raf, s["t0"], s["t1"])),
        }
        if span:
            sharp_t = None
            for k in range(len(span)):
                if all(r["sharpRel"] >= 0.8 for r in span[k:]):
                    sharp_t = span[k]["t"]
                    break
            match_t = None
            for k in range(len(span)):
                if all(r["mad"] <= 3 and r["frac32"] <= 0.02 for r in span[k:]):
                    match_t = span[k]["t"]
                    break
            first5 = [r["sharpRel"] for r in span if r["t"] < s["t0"] + 5000]
            after5 = [min(1.0, r["sharpRel"]) for r in after if r["t"] < s["t1"] + 5000]
            g["sharpRelMeanFirst5sAfterStop"] = float(np.mean(after5)) if after5 else None
            g["sharpRelAt"] = {str(k): next((round(r["sharpRel"], 3) for r in after if r["t"] >= s["t1"] + 1000 * k), None) for k in (0, 0.5, 1, 2, 3, 5, 10)}
            g.update({
                "minSharpRelMoving": min((r["sharpRel"] for r in moving), default=None),
                "sharpRelMean0to5s": float(np.mean(first5)) if first5 else None,
                "timeToSharp80FromStartMs": None if sharp_t is None else sharp_t - s["t0"],
                "timeToSharp80AfterStopMs": None if not hold or sharp_t is None else max(0.0, sharp_t - s["t1"]),
                "timeToMatchAfterStopMs": None if match_t is None else max(0.0, match_t - s["t1"]),
                "maxHolesAfterStop": max((r["holes"] for r in after), default=None),
                "curve": [[round(r["t"] - s["t1"]), round(r["sharpRel"], 4), round(r["mad"], 2)] for r in span],
            })
        out["gestures"][name] = g
    # Regression events: inside a hold the camera is fixed, so relative sharpness
    # should not fall and the difference from settled should not grow.
    for s in tr["segments"]:
        if s["kind"] != "hold":
            continue
        hr = [r for r in rows if s["t0"] <= r["t"] < s["t1"] and r.get("sharpRel") is not None]
        events, best, best_mad, in_ev = [], 0.0, 1e9, False
        for r in hr:
            drop = best > 0.2 and r["sharpRel"] < 0.85 * best
            grow = r["mad"] > best_mad + 4
            if (drop or grow) and not in_ev:
                events.append({"t": round(r["t"] - s["t0"]), "sharpRel": round(r["sharpRel"], 3), "bestBefore": round(best, 3), "mad": round(r["mad"], 2), "madBestBefore": round(best_mad, 2)})
            in_ev = drop or grow
            best = max(best, r["sharpRel"])
            best_mad = min(best_mad, r["mad"])
        # Transitions: change episodes made of consecutive frame steps.
        anchor = hold_pose_anchor(run, s, hr) if s["t0"] > 0 else s["t0"]
        # The step into the anchor still compares against the preceding camera.
        steps = [r["step"] for r in hr if r["t"] > anchor and r["step"] is not None]
        episodes, cur = [], []
        for st in steps:
            if st > 0.3:
                cur.append(st)
            elif cur:
                episodes.append(cur)
                cur = []
        if cur:
            episodes.append(cur)
        shares = [max(e) / sum(e) for e in episodes if sum(e) > 1.0]
        out["holds"][s["name"]] = {
            "regressionEvents": events,
            "finalSharpRel": hr[-1]["sharpRel"] if hr else None,
            "deficitIntegralS": float(sum(max(0.0, 1 - min(1.0, r["sharpRel"])) * dt for r, dt in zip(hr, np.diff([r["t"] for r in hr] + [s["t1"]])) ) / 1000),
            "changeStartMs": anchor - s["t0"],
            "changeEpisodes": len(shares),
            "medianLargestStepShare": float(np.median(shares)) if shares else None,
            "popEpisodes": int(sum(1 for x in shares if x > 0.6)),
            "maxHoles": max((r["holes"] for r in hr), default=None),
        }
    # Requests.
    reqs = [dict(q, t0=q["t0"] - t0, t1=q.get("t1", q["t0"]) - t0) for q in run.get("requests", [])]
    out["requests"] = {
        "count": len(reqs), "bytes": int(sum(q.get("bytes", 0) for q in reqs if not q.get("aborted"))),
        "aborted": sum(1 for q in reqs if q.get("aborted")), "peakConcurrency": concurrency(reqs),
        "misses": sum(1 for q in reqs if q.get("miss")),
    }
    depths = [(q["t0"], depth_of(q["path"])) for q in reqs if depth_of(q["path"]) is not None]
    if depths:
        by = {}
        for t, d in depths:
            by.setdefault(d, []).append(t)
        out["requests"]["byDepth"] = {str(d): {"n": len(v), "firstMs": round(min(v)), "medianMs": round(float(np.median(v)))} for d, v in sorted(by.items())}
        z = segs.get("zoom") or segs.get("zoom-in")
        if z:
            seq = [d for t, d in sorted(depths) if z["t0"] <= t < z["t0"] + 4000]
            out["requests"]["zoomDepthSequence"] = seq[:120]
            # Concurrency by depth one second after the zoom ends.
            k = z["t1"] + 1000
            live = [depth_of(q["path"]) for q in reqs if q["t0"] <= k < q["t1"] and depth_of(q["path"]) is not None]
            out["requests"]["inFlightDepths1sAfterZoom"] = sorted(live)
        plain = [q for q in reqs if depth_of(q["path"]) is not None]
        out["requests"]["peakConcurrencyTiles"] = concurrency(plain)
    tel = run.get("telemetry") or []
    if tel:
        q = [x[1] for x in tel if isinstance(x[1], (int, float))]
        out["native"] = {"minQualityFraction": min(q) if q else None,
                         "maxEffectiveSsePx": max((x[4] for x in tel if isinstance(x[4], (int, float))), default=None)}
    out["_rows"] = rows
    return out


def summarize(scored):
    keys = ["sharpRelMeanFirst5sAfterStop", "timeToSharp80FromStartMs", "timeToSharp80AfterStopMs", "timeToMatchAfterStopMs", "sharpRelMean0to5s", "minSharpRelMoving"]
    agg = {}
    for v in sorted({s["viewer"] for s in scored if "viewer" in s}):
        runs = [s for s in scored if s.get("viewer") == v and s["net"] and s["net"]["latency"] <= 20]
        a = {"runs": len(runs)}
        for g in sorted({g for r in runs for g in r["gestures"]}):
            a[g] = {k: [r["gestures"][g].get(k) for r in runs] for k in keys}
        for kind in ("gesturePaint", "holdPaint", "gestureRaf", "holdRaf"):
            a[kind] = {k: [r[kind][k] if r[kind] else None for r in runs] for k in ("p50", "p95", "p99", "over1_5")}
        a["regressionEvents"] = [sum(len(h["regressionEvents"]) for h in r["holds"].values()) for r in runs]
        a["popShare"] = [[h["medianLargestStepShare"] for h in r["holds"].values()] for r in runs]
        a["requests"] = [{k: r["requests"].get(k) for k in ("count", "bytes", "aborted", "peakConcurrency", "peakConcurrencyTiles")} for r in runs]
        agg[v] = a
    return agg


def filmstrip(scored, path, times):
    runs = [s for s in scored if s.get("repeat") == film_repeat and s.get("net") and s["net"]["latency"] <= 20 and "_rows" in s]
    if not runs:
        return
    tw, th, lw = 240, 160, 150
    canvas = Image.new("RGB", (lw + tw * len(times), 24 + th * len(runs)), "white")
    d = ImageDraw.Draw(canvas)
    for j, (t, label) in enumerate(times):
        d.text((lw + j * tw + 4, 4), label, fill="black")
    for i, s in enumerate(runs):
        d.text((4, 24 + i * th + th // 2), s["viewer"], fill="black")
        run = json.load(open(os.path.join(s["dir"], "run.json")))
        box = crop_box(run)
        frames = [(f["ts"] - run["t0"], f["file"]) for f in run["screencast"]]
        for j, (t, _) in enumerate(times):
            if not frames:
                continue
            ft, fn = min(frames, key=lambda x: abs(x[0] - t))
            img = Image.open(os.path.join(s["dir"], fn)).convert("RGB").crop(box).resize((tw - 4, th - 4))
            canvas.paste(img, (lw + j * tw + 2, 24 + i * th + 2))
    canvas.save(path)


def main():
    refs = {}
    for rp in glob.glob(os.path.join(scene_dir, "refs", "*", "run.json")):
        r = json.load(open(rp))
        refs[r["viewer"]] = {"dir": os.path.dirname(rp), "refs": r.get("refs", [])}
    scored = []
    for rp in sorted(glob.glob(os.path.join(scene_dir, "route", "*", "run.json"))):
        viewer = json.load(open(rp))["viewer"]
        s = score_run(os.path.dirname(rp), refs.get(viewer, {}))
        scored.append(s)
        print(os.path.basename(os.path.dirname(rp)), s.get("error", "")[:200] if s.get("error") else
              {g: {k: (round(v, 3) if isinstance(v, float) else v) for k, v in x.items() if k != "curve"} for g, x in s["gestures"].items()})
    clean = [{k: v for k, v in s.items() if k != "_rows"} for s in scored]
    json.dump({"runs": clean, "aggregate": summarize([s for s in scored if "viewer" in s])}, open(os.path.join(scene_dir, "summary.json"), "w"), indent=1)
    ok = [s for s in scored if s.get("_rows")]
    if ok:
        tr = json.load(open(os.path.join(ok[0]["dir"], "run.json")))["track"]
        times = []
        for seg in tr["segments"]:
            if seg["kind"] == "gesture":
                times += [(seg["t0"] + seg["dur"] * 0.5, seg["name"] + " mid"), (seg["t1"] - 30, seg["name"] + " end")]
            else:
                for offset, label in [(300, seg["name"] + " +0.3s"), (2000, "+2s"), (6000, "+6s")]:
                    if offset < seg["dur"] - 100:
                        times.append((seg["t0"] + offset, label))
                times.append((seg["t1"] - 100, "end"))
        filmstrip(ok, os.path.join(scene_dir, "filmstrip.png"), times)
        if any(g.get("curve") for s in ok for g in s["gestures"].values()):
            curves(ok, os.path.join(scene_dir, "curves.png"), tr)


def curves(scored, path, tr):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    gest = [s["name"] for s in tr["segments"] if s["kind"] == "gesture"]
    fig, axes = plt.subplots(1, len(gest), figsize=(7 * len(gest), 4.5))
    axes = np.atleast_1d(axes)
    colors = {}
    for ax, g in zip(axes, gest):
        for s in scored:
            c = s["gestures"].get(g, {}).get("curve")
            if not c:
                continue
            col = colors.setdefault(s["viewer"], plt.cm.tab10(len(colors)))
            ax.plot([x[0] / 1000 for x in c], [min(1.5, x[1]) for x in c], color=col, alpha=0.7, label=s["viewer"] if s.get("repeat") == film_repeat else None)
        ax.axvline(0, color="gray", ls=":")
        ax.axhline(0.8, color="gray", ls="--")
        ax.set_title(f"{g}: sharpness / settled (0 = gesture end)")
        ax.set_xlabel("s after gesture end")
        ax.set_ylim(0, 1.5)
        ax.legend()
    fig.tight_layout()
    fig.savefig(path, dpi=90)


if __name__ == "__main__":
    main()
