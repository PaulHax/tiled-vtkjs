"""Score matched terrain replays. Run with one or more route directories."""

import argparse
import json
import math
from pathlib import Path
from statistics import median

import numpy as np
from PIL import Image

REGIONS = {"center": (300, 240, 600, 480), "foreground": (224, 540, 676, 688)}
LIMITS = {"p95_ms": 1, "slow_pct": 1, "shortfall": 0.1, "blur_pct": 2}


def target(segment, t, y):
    """Horizontal texel density on the tangent plane through the camera target."""
    f = min(1, (t - segment["t0"]) / segment["dur"])
    u = f * f * (3 - 2 * f)
    a, b = segment["from"], segment["to"]
    distance = a["range"] ** (1 - u) * b["range"] ** u
    pitch = math.radians(a["tilt"] * (1 - u) + b["tilt"] * u)
    lat = math.radians(a["lat"] * (1 - u) + b["lat"] * u)
    scale = 2 * math.pi * 6378137 * math.cos(lat) / 256
    return np.minimum(
        16, np.log2(scale * (1080 + (y - 360) * math.tan(pitch)) / distance)
    )


def detail(folder, run, segment):
    frames = sorted(run["screencast"], key=lambda s: s["ts"])
    stamps = np.array([s["ts"] - run["t0"] for s in frames])
    values = {k: [] for k in REGIONS}
    for t in np.arange(segment["t0"], segment["t1"] + 1000, 50):
        # Hold the last presented frame through stalls. Never borrow future detail.
        index = stamps.searchsorted(t, side="right") - 1
        if index < 0:
            raise ValueError("No frame before gesture")
        with Image.open(folder / frames[index]["file"]) as image:
            image.draft("L", (320, 180))
            pixels = np.asarray(image)
        if pixels.shape != (180, 320):
            raise ValueError("Expected 1280 by 720 JPEG at quarter size")
        for name, (left, top, right, bottom) in REGIONS.items():
            gray = pixels[top // 4 : bottom // 4, left // 4 : right // 4].astype(float)
            levels = np.clip(np.rint((gray - 32) / 13), 0, 16)
            levels[gray < 20] = -1
            goal = target(segment, t, np.arange(top + 2, bottom, 4)[:, None])
            delta = np.maximum(0, goal - levels)
            values[name].append(
                [delta.mean(), 100 * (delta > 1).mean(), 100 * (levels < 0).mean()]
            )
    return {
        name: dict(
            shortfall=np.mean(v, axis=0)[0],
            blur_pct=np.mean(v, axis=0)[1],
            max_blank_pct=np.max(v, axis=0)[2],
        )
        for name, v in values.items()
    }


def pace(run, segment):
    t = np.array(run["raf"]) - run["t0"]
    gaps = np.diff(t)[(t[1:] > segment["t0"]) & (t[:-1] < segment["t1"])]
    return dict(
        p95_ms=np.percentile(gaps, 95),
        slow_pct=100 * (gaps > 25).mean(),
        worst_ms=gaps.max(),
    )


def measure(file, pilot):
    r = json.loads(file.read_text())
    if r.get("error") or r["errors"] or r["sceneError"] or r["initialSettleMs"] is None:
        raise ValueError(f"Invalid replay {file}")
    if not pilot:
        if not (
            r["terrainParity"]
            and r["offline"]
            and r["levelTiles"] == r["capture"]
            and r["adapter"]["webglRenderer"]
            and r["rect"] == dict(x=0, y=0, width=900, height=720)
            and r["network"]["link"] == "shared"
            and r["net"] == dict(latency=100, mbps=40)
        ):
            raise ValueError(f"Unmatched controls {file}")
        requests = r["setupRequests"] + r["requests"]
        if not all(q.get("hit") and not q.get("error") for q in requests):
            raise ValueError(f"Uncached response {file}")
        if r["levelTiles"] and not any(q.get("imageryLevel") == 16 for q in requests):
            raise ValueError(f"No calibrated level 16 imagery {file}")
        paths = [q["path"] for q in requests]
        if not all(
            "USGSImageryOnly" in p or "/terrarium/" in p for p in paths
        ) or not all(
            any(s in p for p in paths) for s in ("USGSImageryOnly", "/terrarium/")
        ):
            raise ValueError(f"Wrong tile sources {file}")
    scores = {}
    for s in r["track"]["segments"]:
        if s["kind"] != "gesture":
            continue
        if r.get("levelTiles"):
            for area, metrics in detail(file.parent, r, s).items():
                scores[s["name"] + "/" + area] = metrics
        else:
            scores[s["name"]] = pace(r, s)
    return r, scores


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directories", type=Path, nargs="+")
    parser.add_argument("--pilot", action="store_true")
    args = parser.parse_args()
    results = {}
    controls = {}
    for path in args.directories:
        for file in sorted(path.glob("*/run.json")):
            r, scores = measure(file, args.pilot)
            for name, values in scores.items():
                key = (r["track"]["segments"], r["adapter"]["renderer"], r["userAgent"])
                if controls.setdefault(name, key) != key:
                    raise ValueError(f"Different machine or route {name}")
                group = results.setdefault(name, {}).setdefault(r["viewer"], {})
                if r["repeat"] in group:
                    raise ValueError(f"Duplicate {file}")
                group[r["repeat"]] = values
    if not args.pilot:
        gestures = {
            "zoom-in",
            "pan",
            "orbit",
            "zoom-out",
            "overhead-out",
            "dive",
            "tilt",
            "pull-back",
            "approach",
        }
        expected = gestures | {f"{g}/{area}" for g in gestures for area in REGIONS}
        if set(results) != expected:
            raise ValueError(
                f"Missing or unexpected comparisons {set(results) ^ expected}"
            )
    if not results:
        raise ValueError("No replays")
    failed = False
    for name, group in results.items():
        if not args.pilot and (
            set(group) != {"native", "maplibre", "cesium"}
            or any(set(x) != {1, 2, 3} for x in group.values())
        ):
            raise ValueError(f"Incomplete comparison {name}")
        for metric in next(iter(next(iter(group.values())).values())):
            med = {
                viewer: median(x[metric] for x in runs.values())
                for viewer, runs in group.items()
            }
            bad = False
            if not args.pilot:
                if metric in LIMITS:
                    bad = (
                        med["native"]
                        > min(med["cesium"], med["maplibre"]) + LIMITS[metric]
                    )
                if metric == "max_blank_pct":
                    bad = any(x[metric] > 0 for x in group["native"].values())
            print(
                name,
                metric,
                *(f"{v}={n:.3f}" for v, n in med.items()),
                "FAIL" if bad else "",
            )
            failed |= bad
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())
