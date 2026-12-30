#!/usr/bin/env python3
"""Transcribe speech with word-level timestamps via faster-whisper (CPU int8)."""

import argparse
import json
import subprocess
import sys
from pathlib import Path


def decode_audio_ffmpeg(media_path: Path, ffmpeg_bin: str):
    import numpy as np  # type: ignore

    proc = subprocess.run(
        [
            ffmpeg_bin,
            "-hide_banner",
            "-nostats",
            "-i",
            str(media_path),
            "-ac",
            "1",
            "-ar",
            "16000",
            "-f",
            "f32le",
            "-",
        ],
        capture_output=True,
        check=False,
    )
    if proc.returncode != 0 or not proc.stdout:
        tail = proc.stderr.decode("utf-8", errors="ignore")[-600:]
        raise RuntimeError(f"FFmpeg decode failed: {tail}")
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("media_path")
    parser.add_argument("--language", default="")
    parser.add_argument("--model-size", default="base", choices=["tiny", "base", "small"])
    parser.add_argument("--no-vad", action="store_true")
    parser.add_argument("--ffmpeg-bin", default="ffmpeg")
    args = parser.parse_args()

    media_path = Path(args.media_path)
    if not media_path.exists():
        print(json.dumps({"error": f"File not found: {media_path}"}))
        return 1

    from faster_whisper import WhisperModel  # type: ignore

    audio = decode_audio_ffmpeg(media_path, args.ffmpeg_bin)
    model = WhisperModel(args.model_size, device="cpu", compute_type="int8")
    language = args.language.strip() or None
    segments_iter, info = model.transcribe(
        audio,
        language=language,
        word_timestamps=True,
        vad_filter=not args.no_vad,
        beam_size=5,
    )

    segments = []
    full_text_parts = []
    for seg in segments_iter:
        text = (seg.text or "").strip()
        if not text:
            continue
        full_text_parts.append(text)
        words = []
        for w in getattr(seg, "words", None) or []:
            wt = (w.word or "").strip()
            if not wt:
                continue
            words.append({
                "text": wt,
                "startSec": round(float(w.start), 3),
                "endSec": round(max(float(w.start) + 0.02, float(w.end)), 3),
            })
        segments.append({
            "startSec": round(float(seg.start), 3),
            "endSec": round(max(float(seg.start) + 0.05, float(seg.end)), 3),
            "text": text,
            "words": words,
        })

    print(
        json.dumps(
            {
                "language": getattr(info, "language", language or "und"),
                "languageProbability": round(float(getattr(info, "language_probability", 0.0)), 4),
                "durationSec": round(float(getattr(info, "duration", 0.0)), 3),
                "modelSize": args.model_size,
                "text": " ".join(full_text_parts),
                "segments": segments,
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
