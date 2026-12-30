#!/usr/bin/env python3
"""Detect multi-speaker visual lip movement and face crop centers via MediaPipe FaceLandmarker."""

import argparse
import json
import math
import os
import statistics
import sys
import urllib.request
from pathlib import Path

MODEL_URL = (
    "https://storage.googleapis.com/mediapipe-models/"
    "face_landmarker/face_landmarker/float16/latest/face_landmarker.task"
)

UPPER_INNER_LIP = 13
LOWER_INNER_LIP = 14
LEFT_MOUTH_CORNER = 78
RIGHT_MOUTH_CORNER = 308


def ensure_model(models_dir: Path) -> Path:
    models_dir.mkdir(parents=True, exist_ok=True)
    model_path = models_dir / "face_landmarker.task"
    if model_path.exists() and model_path.stat().st_size > 1_000_000:
        return model_path
    tmp_path = model_path.with_suffix(".task.tmp")
    sys.stderr.write(f"Downloading MediaPipe face_landmarker.task to {model_path}...\n")
    urllib.request.urlretrieve(MODEL_URL, tmp_path)
    tmp_path.replace(model_path)
    return model_path


def dist2d(a, b) -> float:
    return math.hypot(a.x - b.x, a.y - b.y)


def zone_for_x(cx: float) -> str:
    if cx < 0.36:
        return "left"
    if cx > 0.64:
        return "right"
    return "center"


def build_windows(events, step_sec: float, duration_sec: float, merge_gap_sec: float, min_speaking_sec: float):
    raw = []
    cur = None
    for s in events:
        if not s["active"]:
            continue
        t_end = round(min(duration_sec or (s["t"] + step_sec), s["t"] + step_sec), 3)
        if cur is None:
            cur = {
                "startSec": s["t"],
                "endSec": t_end,
                "mars": [s["mar"]],
                "cxs": [s["cx"]],
                "cys": [s["cy"]],
                "zones": [s["zone"]],
            }
        elif s["t"] - cur["endSec"] <= merge_gap_sec + 1e-6:
            cur["endSec"] = t_end
            cur["mars"].append(s["mar"])
            cur["cxs"].append(s["cx"])
            cur["cys"].append(s["cy"])
            cur["zones"].append(s["zone"])
        else:
            raw.append(cur)
            cur = {
                "startSec": s["t"],
                "endSec": t_end,
                "mars": [s["mar"]],
                "cxs": [s["cx"]],
                "cys": [s["cy"]],
                "zones": [s["zone"]],
            }
    if cur is not None:
        raw.append(cur)

    out = []
    for w in raw:
        if w["endSec"] - w["startSec"] < min_speaking_sec:
            continue
        dominant_zone = max(set(w["zones"]), key=w["zones"].count)
        out.append({
            "startSec": w["startSec"],
            "endSec": w["endSec"],
            "zone": dominant_zone,
            "avgMar": round(statistics.fmean(w["mars"]), 4),
            "peakMar": round(max(w["mars"]), 4),
            "cropX": round(statistics.median(w["cxs"]), 3),
            "cropY": round(statistics.median(w["cys"]), 3),
        })
    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("video_path")
    parser.add_argument("--sample-fps", type=float, default=5.0)
    parser.add_argument("--mar-threshold", type=float, default=0.10)
    parser.add_argument("--delta-threshold", type=float, default=0.035)
    parser.add_argument("--min-speaking-sec", type=float, default=0.20)
    parser.add_argument("--merge-gap-sec", type=float, default=0.35)
    parser.add_argument("--models-dir", default=str(Path.home() / ".cache" / "opentv-editor-ai"))
    args = parser.parse_args()

    video_path = Path(args.video_path)
    if not video_path.exists():
        print(json.dumps({"error": f"File not found: {video_path}"}))
        return 1

    sample_fps = max(1.0, min(15.0, args.sample_fps))
    mar_threshold = max(0.02, min(0.8, args.mar_threshold))
    delta_threshold = max(0.005, min(0.5, args.delta_threshold))
    min_speaking_sec = max(0.05, min(5.0, args.min_speaking_sec))
    merge_gap_sec = max(0.0, min(3.0, args.merge_gap_sec))

    import cv2  # type: ignore
    import mediapipe as mp  # type: ignore
    from mediapipe.tasks import python as mp_python  # type: ignore
    from mediapipe.tasks.python import vision  # type: ignore

    model_path = ensure_model(Path(os.path.expanduser(args.models_dir)))

    base_options = mp_python.BaseOptions(model_asset_path=str(model_path))
    options = vision.FaceLandmarkerOptions(
        base_options=base_options,
        output_face_blendshapes=False,
        output_facial_transformation_matrixes=False,
        num_faces=3,
        running_mode=vision.RunningMode.IMAGE,
    )

    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        print(json.dumps({"error": f"Cannot open video: {video_path}"}))
        return 1

    native_fps = cap.get(cv2.CAP_PROP_FPS) or 24.0
    total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    duration_sec = total_frames / native_fps if native_fps > 0 and total_frames > 0 else 0.0
    step_sec = 1.0 / sample_fps

    # Track per-zone previous MAR so multi-speaker scenes score actual lip movement per person
    prev_mar_by_zone = {}
    zone_events = {"left": [], "center": [], "right": []}
    dominant_events = []
    face_centers_x = []
    face_centers_y = []
    samples_count = 0
    face_frames = 0

    with vision.FaceLandmarker.create_from_options(options) as landmarker:
        next_t = 0.0
        frame_idx = 0
        while True:
            ret, frame = cap.read()
            if not ret:
                break
            t_sec = frame_idx / native_fps if native_fps > 0 else 0.0
            frame_idx += 1
            if t_sec + 1e-6 < next_t:
                continue
            next_t = t_sec + step_sec
            samples_count += 1

            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            mp_image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
            result = landmarker.detect(mp_image)

            if not result.face_landmarks:
                prev_mar_by_zone.clear()
                continue

            face_frames += 1
            candidates = []
            for lm in result.face_landmarks:
                xs = [p.x for p in lm]
                ys = [p.y for p in lm]
                min_x, max_x = max(0.0, min(xs)), min(1.0, max(xs))
                min_y, max_y = max(0.0, min(ys)), min(1.0, max(ys))
                cx = (min_x + max_x) / 2.0
                cy = (min_y + max_y) / 2.0
                area = (max_x - min_x) * (max_y - min_y)
                zone = zone_for_x(cx)
                mouth_h = dist2d(lm[UPPER_INNER_LIP], lm[LOWER_INNER_LIP])
                mouth_w = max(1e-5, dist2d(lm[LEFT_MOUTH_CORNER], lm[RIGHT_MOUTH_CORNER]))
                mar = mouth_h / mouth_w
                prev_z = prev_mar_by_zone.get(zone)
                delta = abs(mar - prev_z) if prev_z is not None else 0.0
                prev_mar_by_zone[zone] = mar
                is_active = mar >= mar_threshold or delta >= delta_threshold
                # Favor actively speaking mouth movement over purely larger idle faces
                score = (delta * 8.0) + (mar * 2.0 if is_active else 0.0) + (area * 0.5)
                ev = {
                    "t": round(t_sec, 3),
                    "zone": zone,
                    "mar": round(mar, 4),
                    "delta": round(delta, 4),
                    "cx": round(cx, 4),
                    "cy": round(cy, 4),
                    "area": area,
                    "active": is_active,
                    "score": score,
                }
                zone_events[zone].append(ev)
                candidates.append(ev)

            best = max(candidates, key=lambda c: c["score"])
            dominant_events.append(best)
            face_centers_x.append(best["cx"])
            face_centers_y.append(best["cy"])

    cap.release()
    if duration_sec <= 0 and dominant_events:
        duration_sec = dominant_events[-1]["t"]

    speaking_windows = build_windows(dominant_events, step_sec, duration_sec, merge_gap_sec, min_speaking_sec)
    speaker_tracks = []
    for zone_name in ("left", "center", "right"):
        evs = zone_events[zone_name]
        if not evs:
            continue
        wins = build_windows(evs, step_sec, duration_sec, merge_gap_sec, min_speaking_sec)
        mar_vals = [e["mar"] for e in evs]
        activity_score = round(statistics.pstdev(mar_vals) * 10.0 + sum(1 for e in evs if e["active"]) / max(1, len(evs)), 4)
        speaker_tracks.append({
            "zone": zone_name,
            "framesSeen": len(evs),
            "activityScore": activity_score,
            "cropX": round(statistics.median([e["cx"] for e in evs]), 3),
            "cropY": round(statistics.median([e["cy"] for e in evs]), 3),
            "speakingWindows": wins,
        })
    speaker_tracks.sort(key=lambda t: t["activityScore"], reverse=True)

    face_ratio = (face_frames / samples_count) if samples_count else 0.0
    suggested_crop = (
        {
            "cropX": round(statistics.median(face_centers_x), 3),
            "cropY": round(statistics.median(face_centers_y), 3),
        }
        if face_centers_x
        else None
    )

    print(
        json.dumps(
            {
                "sourceDurationSec": round(duration_sec, 3),
                "sampleFps": sample_fps,
                "samplesCount": samples_count,
                "faceDetectedRatio": round(face_ratio, 3),
                "suggestedCrop": suggested_crop,
                "speakingWindows": speaking_windows,
                "speakerTracks": speaker_tracks,
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
