"""Score native Chrome presentation events separately from page submissions."""

import argparse
import collections
import gzip
import json
import math
from pathlib import Path


def stats(values):
    if not values:
        return {"count": 0}
    values = sorted(values)
    def percentile(fraction):
        return values[math.ceil(len(values) * fraction) - 1]
    return {
        "count": len(values),
        "p50": percentile(0.50),
        "p95": percentile(0.95),
        "p99": percentile(0.99),
        "over25ms": sum(value > 25 for value in values) / len(values),
    }


def read_trace(trace):
    compositor = collections.defaultdict(list)
    markers = {}
    by_thread = {}
    with gzip.open(trace, "rt") as stream:
        for line in stream:
            if not any(name in line for name in (
                '"Display::FrameDisplayed"', '"route:', '"VizCompositorThread"',
            )):
                continue
            event = json.loads(line.rstrip().rstrip(","))
            name = event["name"]
            thread = (event["pid"], event["tid"])
            if event["ph"] == "M":
                by_thread[thread] = event["args"]["name"]
            elif name.startswith("route:"):
                markers[name[6:]] = event["ts"]
            elif name == "Display::FrameDisplayed":
                compositor[thread].append(event["ts"])
    display_times = sorted({
        time for thread, times in compositor.items()
        if by_thread.get(thread) == "VizCompositorThread"
        for time in times
    })
    return display_times, markers


def score(prefix):
    route = json.loads(prefix.read_text())
    trace = prefix.with_suffix(".trace.json.gz")
    displays, marks = read_trace(trace)
    phase = {}
    for label, start in marks.items():
        if not label.endswith("-start"):
            continue
        name = label[:-6]
        end = marks.get(name + "-end")
        if end is None:
            continue
        elapsed = [time for time in displays if start <= time <= end]
        events = {e["label"]: e["t"] for e in route["pageEvents"]}
        page_start, page_end = events[label], events[name + "-end"]
        def within(item):
            return page_start <= item["t"] <= page_end
        frames = [item for item in route["frames"] if within(item)]
        delta = [b["raf"] - a["raf"] for a, b in zip(frames, frames[1:])]
        phase[name] = {
            "displayIntervalMs": stats([(b - a) / 1000 for a, b in zip(elapsed, elapsed[1:])]),
            "submissionIntervalMs": stats(delta),
            "surfacePublishAndCommitMs": stats([item["surfaceLayerMs"] for item in frames]),
            "sharedUploadMs": stats([item["uploadMs"] for item in frames if "uploadMs" in item]),
            "mainThreadFrameMs": stats([item["cpu"] for item in frames]),
            "vtkGpuMs": stats([item["totalMs"] for item in route["gpuTimes"] if within(item)]),
            "pipelineCreations": [item for item in route["pipelineTimes"] if within(item)],
        }
    return {
        "trace": route.get("trace"),
        "adapter": route.get("adapter"),
        "largestSurfaceCut": max(
            (item.get("surface", {}).get("drawnPatches", 0) for item in route["samples"]),
            default=0,
        ),
        "loadToFirstFitLongTaskMs": [
            ms for time, ms in route["longtasks"]
            if time < next((event["t"] for event in route["pageEvents"] if event["label"] == "fitted"), 0)
        ],
        "byPhase": phase,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("runs", nargs="+", type=Path, help="pacing run JSON files with sibling gzip traces")
    args = parser.parse_args()
    print(json.dumps({path.name: score(path) for path in args.runs}, indent=2))


if __name__ == "__main__":
    main()
