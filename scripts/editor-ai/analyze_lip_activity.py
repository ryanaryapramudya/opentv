#!/usr/bin/env python3
"""Multi-speaker visual lip-activity and centroid face tracking via MediaPipe FaceLandmarker."""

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
                "trackIds": [s["trackId"]],
            }
        elif s["t"] - cur["endSec"] <= merge_gap_sec + 1e-6:
            cur["endSec"] = t_end
            cur["mars"].append(s["mar"])
            cur["cxs"].append(s["cx"])
            cur["cys"].append(s["cy"])
            cur["trackIds"].append(s["trackId"])
        else:
            raw.append(cur)
            cur = {
                "startSec": s["t"],
                "endSec": t_end,
                "mars": [s["mar"]],
                "cxs": [s["cx"]],
                "cys": [s["cy"]],
                "trackIds": [s["trackId"]],
            }
    if cur is not None:
        raw.append(cur)

    out = []
    for w in raw:
        if w["endSec"] - w["startSec"] < min_speaking_sec:
            continue
        dom_track = max(set(w["trackIds"]), key=w["trackIds"].count)
        med_cx = round(statistics.median(w["cxs"]), 3)
        med_cy = round(statistics.median(w["cys"]), 3)
        out.append({
            "startSec": w["startSec"],
            "endSec": w["endSec"],
            "trackId": dom_track,
            "zone": zone_for_x(med_cx),
            "avgMar": round(statistics.fmean(w["mars"]), 4),
            "peakMar": round(max(w["mars"]), 4),
            "cropX": med_cx,
            "cropY": med_cy,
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

    # Nearest-centroid face tracker so crossing speakers keep distinct MAR histories
    active_tracks = {}  # track_id -> {cx, cy, mar, missed}
    next_track_num = 0
    max_assign_dist = 0.18
    max_missed = max(2, int(round(sample_fps * 0.75)))

    events_by_track = {}
    dominant_events = []
    face_path = []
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
                for tid in list(active_tracks.keys()):
                    active_tracks[tid]["missed"] += 1
                    if active_tracks[tid]["missed"] > max_missed:
                        del active_tracks[tid]
                continue

            face_frames += 1
            detections = []
            for lm in result.face_landmarks:
                xs = [p.x for p in lm]
                ys = [p.y for p in lm]
                min_x, max_x = max(0.0, min(xs)), min(1.0, max(xs))
                min_y, max_y = max(0.0, min(ys)), min(1.0, max(ys))
                cx = (min_x + max_x) / 2.0
                cy = (min_y + max_y) / 2.0
                area = (max_x - min_x) * (max_y - min_y)
                mouth_h = dist2d(lm[UPPER_INNER_LIP], lm[LOWER_INNER_LIP])
                mouth_w = max(1e-5, dist2d(lm[LEFT_MOUTH_CORNER], lm[RIGHT_MOUTH_CORNER]))
                mar = mouth_h / mouth_w
                detections.append({"cx": cx, "cy": cy, "area": area, "mar": mar})

            # Greedy nearest-centroid assignment
            used_tracks = set()
            pairs = []
            for di, det in enumerate(detections):
                for tid, tr in active_tracks.items():
                    d = math.hypot(det["cx"] - tr["cx"], det["cy"] - tr["cy"])
                    if d <= max_assign_dist:
                        pairs.append((d, di, tid))
            pairs.sort(key=lambda x: x[0])

            assigned_det = {}
            for _, di, tid in pairs:
                if di in assigned_det or tid in used_tracks:
                    continue
                assigned_det[di] = tid
                used_tracks.add(tid)

            candidates = []
            for di, det in enumerate(detections):
                if di in assigned_det:
                    tid = assigned_det[di]
                    prev_mar = active_tracks[tid]["mar"]
                    delta = abs(det["mar"] - prev_mar)
                    active_tracks[tid] = {
                        "cx": det["cx"],
                        "cy": det["cy"],
                        "mar": det["mar"],
                        "missed": 0,
                    }
                else:
                    tid = f"speaker-{next_track_num}"
                    next_track_num += 1
                    delta = 0.0
                    active_tracks[tid] = {
                        "cx": det["cx"],
                        "cy": det["cy"],
                        "mar": det["mar"],
                        "missed": 0,
                    }
                    used_tracks.add(tid)

                is_active = det["mar"] >= mar_threshold or delta >= delta_threshold
                score = (delta * 8.0) + (det["mar"] * 2.0 if is_active else 0.0) + (det["area"] * 0.5)
                ev = {
                    "t": round(t_sec, 3),
                    "trackId": tid,
                    "zone": zone_for_x(det["cx"]),
                    "mar": round(det["mar"], 4),
                    "delta": round(delta, 4),
                    "cx": round(det["cx"], 4),
                    "cy": round(det["cy"], 4),
                    "area": det["area"],
                    "active": is_active,
                    "score": score,
                }
                events_by_track.setdefault(tid, []).append(ev)
                candidates.append(ev)

            for tid in list(active_tracks.keys()):
                if tid not in used_tracks:
                    active_tracks[tid]["missed"] += 1
                    if active_tracks[tid]["missed"] > max_missed:
                        del active_tracks[tid]

            best = max(candidates, key=lambda c: c["score"])
            dominant_events.append(best)
            face_path.append({
                "t": best["t"],
                "trackId": best["trackId"],
                "cropX": round(best["cx"], 3),
                "cropY": round(best["cy"], 3),
            })
            face_centers_x.append(best["cx"])
            face_centers_y.append(best["cy"])

    cap.release()
    if duration_sec <= 0 and dominant_events:
        duration_sec = dominant_events[-1]["t"]

    speaking_windows = build_windows(dominant_events, step_sec, duration_sec, merge_gap_sec, min_speaking_sec)
    speaker_tracks = []
    for tid, evs in events_by_track.items():
        if len(evs) < 2 and len(events_by_track) > 1:
            continue
        wins = build_windows(evs, step_sec, duration_sec, merge_gap_sec, min_speaking_sec)
        mar_vals = [e["mar"] for e in evs]
        med_cx = round(statistics.median([e["cx"] for e in evs]), 3)
        med_cy = round(statistics.median([e["cy"] for e in evs]), 3)
        std_mar = statistics.pstdev(mar_vals) if len(mar_vals) > 1 else 0.0
        activity_score = round(std_mar * 10.0 + sum(1 for e in evs if e["active"]) / max(1, len(evs)), 4)
        speaker_tracks.append({
            "trackId": tid,
            "zone": zone_for_x(med_cx),
            "framesSeen": len(evs),
            "activityScore": activity_score,
            "cropX": med_cx,
            "cropY": med_cy,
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
                "facePath": face_path,
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
