#!/usr/bin/env python3
"""Detect visual lip movement and face crop center using MediaPipe FaceLandmarker."""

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

# MediaPipe 478-point FaceLandmarker indices for inner lip height & mouth width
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
        num_faces=2,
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

    samples = []
    face_centers_x = []
    face_centers_y = []
    prev_mar = None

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

            rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            mp_image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
            result = landmarker.detect(mp_image)

            if not result.face_landmarks:
                samples.append({"t": round(t_sec, 3), "hasFace": False, "mar": 0.0, "active": False})
                prev_mar = None
                continue

            # Pick the largest detected face (dominant speaker in frame)
            best_face = None
            best_area = -1.0
            best_cx = 0.5
            best_cy = 0.5
            for lm in result.face_landmarks:
                xs = [p.x for p in lm]
                ys = [p.y for p in lm]
                min_x, max_x = max(0.0, min(xs)), min(1.0, max(xs))
                min_y, max_y = max(0.0, min(ys)), min(1.0, max(ys))
                area = (max_x - min_x) * (max_y - min_y)
                if area > best_area:
                    best_area = area
                    best_face = lm
                    best_cx = (min_x + max_x) / 2.0
                    best_cy = (min_y + max_y) / 2.0

            if best_face is None:
                continue

            mouth_h = dist2d(best_face[UPPER_INNER_LIP], best_face[LOWER_INNER_LIP])
            mouth_w = max(1e-5, dist2d(best_face[LEFT_MOUTH_CORNER], best_face[RIGHT_MOUTH_CORNER]))
            mar = mouth_h / mouth_w
            delta = abs(mar - prev_mar) if prev_mar is not None else 0.0
            prev_mar = mar

            is_active = mar >= mar_threshold or delta >= delta_threshold
            face_centers_x.append(best_cx)
            face_centers_y.append(best_cy)
            samples.append({
                "t": round(t_sec, 3),
                "hasFace": True,
                "mar": round(mar, 4),
                "delta": round(delta, 4),
                "cx": round(best_cx, 4),
                "cy": round(best_cy, 4),
                "active": is_active,
            })

    cap.release()
    if duration_sec <= 0 and samples:
        duration_sec = samples[-1]["t"]

    # Build contiguous speaking windows
    windows = []
    cur = None
    for s in samples:
        if s["active"]:
            if cur is None:
                cur = {
                    "startSec": s["t"],
                    "endSec": round(min(duration_sec or (s["t"] + step_sec), s["t"] + step_sec), 3),
                    "mars": [s["mar"]],
                    "cxs": [s["cx"]],
                    "cys": [s["cy"]],
                }
            elif s["t"] - cur["endSec"] <= merge_gap_sec + 1e-6:
                cur["endSec"] = round(min(duration_sec or (s["t"] + step_sec), s["t"] + step_sec), 3)
                cur["mars"].append(s["mar"])
                cur["cxs"].append(s["cx"])
                cur["cys"].append(s["cy"])
            else:
                windows.append(cur)
                cur = {
                    "startSec": s["t"],
                    "endSec": round(min(duration_sec or (s["t"] + step_sec), s["t"] + step_sec), 3),
                    "mars": [s["mar"]],
                    "cxs": [s["cx"]],
                    "cys": [s["cy"]],
                }
    if cur is not None:
        windows.append(cur)

    speaking_windows = []
    for w in windows:
        if w["endSec"] - w["startSec"] < min_speaking_sec:
            continue
        speaking_windows.append({
            "startSec": w["startSec"],
            "endSec": w["endSec"],
            "avgMar": round(statistics.fmean(w["mars"]), 4),
            "peakMar": round(max(w["mars"]), 4),
            "cropX": round(statistics.median(w["cxs"]), 3),
            "cropY": round(statistics.median(w["cys"]), 3),
        })

    face_ratio = (len(face_centers_x) / len(samples)) if samples else 0.0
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
                "samplesCount": len(samples),
                "faceDetectedRatio": round(face_ratio, 3),
                "suggestedCrop": suggested_crop,
                "speakingWindows": speaking_windows,
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
