import { mkdir, mkdtemp, rm, writeFile } from '../projects/project-files.ts';
import { publishStitch, sidecarMetadata, SubtitleRestoreError } from './stitch-output.ts';
import { renderCaptions } from './appkit-captions.ts';
import { incomingTransition, transitionDurationSec } from '../../shared/editor-transition.ts';
import type {
  EditorDuckOptions,
  EditorOverlaySlideFrom,
  EditorSpeedSegment,
  EditorTimeRange,
  EditorVolumeKeyframe,
  EditorZoomEasing,
  EditorZoomKeyframe,
} from '../../shared/types.ts';
import type { ShotCaption, SubtitleStyleKind, SubtitleWordTiming } from '../../shared/editor-subtitle.ts';
import { editorAss } from './editor-captions.ts';
import { intermediateVideoEncoderArgs, probeEncoder, videoEncoderArgs } from './h264-encoder.ts';
import { hasCompleteStillImage, writePortrait, type StillImageDemuxer } from './image-integrity.ts';
import { runCommand as execFileAsync } from '../child-processes.ts';
import { existsSync } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findExecutable, pathCandidates, toolPath } from '../executables.ts';
import { REPO_ROOT } from '../paths.ts';

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.gif',
  '.avif',
]);

export interface MediaToolStatus {
  ffmpegAvailable: boolean;
  ffprobeAvailable: boolean;
  ffmpegPath?: string;
  ffprobePath?: string;
}

export interface MediaProbeResult {
  durationSec: number;
  /** The container can outlast the picture (for example, a longer audio track). */
  videoDurationSec?: number;
  videoStartSec?: number; // relative to the start of the file
  rotation?: number;
  width: number;
  height: number;
  hasAudio: boolean;
  hasVideo: boolean;
  videoCodec?: string;
  audioCodec?: string;
  fps?: number;
  sizeBytes?: number;
}

export interface StitchClipInput {
  path: string;
  durationSec?: number;
  trimStartSec?: number;
  trimEndSec?: number;
  volume?: number;
  speed?: number;
  speedSegments?: EditorSpeedSegment[];
  preservePitch?: boolean;
  zoom?: number;
  zoomEnd?: number;
  zoomEasing?: EditorZoomEasing;
  zoomKeyframes?: EditorZoomKeyframe[];
  cropX?: number;
  cropY?: number;
  freezeEndSec?: number;
  highpassHz?: number;
  denoise?: boolean;
  vocalEq?: boolean;
  muteRanges?: EditorTimeRange[];
  muted?: boolean;
  brightness?: number;
  contrast?: number;
  saturation?: number;
  filterPreset?: string;
  sceneGroup?: string;
  transitionIn?: string;
  transitionDurationSec?: number;
}

export interface StitchAudioInput {
  path: string;
  role?: 'voiceover' | 'bgm' | 'sfx';
  startSec?: number;
  clipIndex?: number;
  volume?: number;
  volumeKeyframes?: EditorVolumeKeyframe[];
  loop?: boolean;
  trimStartSec?: number;
  trimEndSec?: number;
  durationSec?: number;
  speed?: number;
  preservePitch?: boolean;
  fadeInSec?: number;
  fadeOutSec?: number;
  highpassHz?: number;
  denoise?: boolean;
  vocalEq?: boolean;
  muteRanges?: EditorTimeRange[];
  autoTrimSilence?: boolean;
  muted?: boolean;
}

export interface StitchOverlayInput {
  path: string;
  startSec?: number;
  durationSec?: number;
  /** Horizontal position ratio: 0 = left, 0.5 = center, 1 = right. */
  x?: number;
  /** Vertical position ratio: 0 = top, 0.5 = center, 1 = bottom. */
  y?: number;
  /** Overlay width relative to output canvas width (0.05..1.0). */
  scale?: number;
  /** Opacity (0..1). */
  opacity?: number;
  fadeInSec?: number;
  fadeOutSec?: number;
  slideFrom?: EditorOverlaySlideFrom;
}

export interface SubtitleCue {
  style?: SubtitleStyleKind;
  startSec: number;
  endSec: number;
  text: string;
  words?: SubtitleWordTiming[];
}

export interface StitchOptions {
  signal?: AbortSignal;
  onProgress?: (percent: number) => void;
  clips: StitchClipInput[];
  /** Input probes collected for automatic captions during this stitch only. */
  sourceProbes?: ReadonlyMap<string, MediaProbeResult>;
  audioTracks?: StitchAudioInput[];
  /** Image/video graphic overlays (logo, watermark, CTA card, PiP B-roll). */
  overlays?: StitchOverlayInput[];
  outputPath: string;
  width?: number;
  height?: number;
  fps?: number;
  subtitlesSrt?: string;
  subtitles?: SubtitleCue[];
  /** Render into the video pixels instead of attaching a selectable mov_text track. */
  burnSubtitles?: boolean;
  keepClipAudio?: boolean;
  /** Duck BGM tracks under active voiceover using FFmpeg sidechaincompress. */
  duckBgm?: boolean;
  duckOptions?: EditorDuckOptions;
  /** Apply EBU R128 loudness normalization (-14 LUFS) to the final audio mix. */
  loudnorm?: boolean;
  /** Automatically match clip brightness/saturation to the first clip using FFmpeg signalstats. */
  autoColorMatch?: boolean;
  /** Subtle uniform temporal film grain strength (0-15) applied to unify multi-generation clips. */
  grainStrength?: number;
  /** Smooth sync-safe fade-in/out duration (seconds) across clip audio cuts. */
  audioCrossfadeSec?: number;
  /** Optional absolute path to a .cube or .3dl 3D LUT file for color grading. */
  lutPath?: string;
  /** ISO-639 language code for muxed mov_text subtitles (e.g. 'id', 'ind', 'en', 'zh'). */
  subtitleLanguage?: string;
  /** Keep burned subtitles clear of TikTok/Reels bottom and right UI controls. */
  subtitleSafeZone?: 'default' | 'reels';
  /** Optional partial range preview render (in seconds). */
  rangeStartSec?: number;
  rangeEndSec?: number;
  /** De-click original sound at hard cuts, without overlapping or moving clips. */
  smoothClipAudio?: boolean;
}

export interface StitchResult {
  outputPath: string;
  srtPath?: string;
  durationSec: number;
  width: number;
  height: number;
  sizeBytes: number;
  hasAudio: boolean;
}

function formatSrtTimestamp(seconds: number): string {
  const safe = Math.max(0, seconds);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function buildSrtFromCues(cues: SubtitleCue[]): string {
  return cues
    .filter((c) => c.text && c.text.trim().length > 0)
    .map((cue, idx) => {
      const start = formatSrtTimestamp(cue.startSec);
      const end = formatSrtTimestamp(Math.max(cue.startSec + 0.5, cue.endSec));
      return `${idx + 1}\n${start} --> ${end}\n${cue.text.trim()}\n`;
    })
    .join('\n');
}

export function buildSrtFromShots(
  shots: Array<ShotCaption & { scene?: string; durationSec?: number; lines?: SubtitleCue[] }>,
  clipDurations: number[] = [],
): string {
  const cues: SubtitleCue[] = [];
  let cursor = 0;
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    const dur = Math.max(
      0.5,
      clipDurations[i] ?? shot.durationSec ?? 5,
    );
    if (shot.lines) {
      for (const line of shot.lines) {
        const start = Math.max(0, line.startSec);
        const end = Math.min(dur, line.endSec);
        if (end > start && line.text.trim()) cues.push({ startSec: cursor + start, endSec: cursor + end, text: line.text.trim() });
      }
      cursor += dur;
      continue;
    }
    const fallback = shot.subtitleSource === 'dialogue' ? '' : shot.scene;
    const text = (shot.dialogue || fallback || '').trim();
    if (text) {
      cues.push({
        startSec: cursor,
        endSec: cursor + Math.max(0.8, dur - 0.15),
        text,
      });
    }
    cursor += dur;
  }
  return buildSrtFromCues(cues);
}

export async function buildEditorSrt(
  shots: Parameters<typeof buildSrtFromShots>[0],
  clips: StitchClipInput[],
  signal?: AbortSignal,
  sourceProbes = new Map<string, MediaProbeResult>(),
): Promise<string> {
  const durations: number[] = [];
  for (const [index, clip] of clips.entries()) {
    signal?.throwIfAborted();
    if (clip.durationSec && clip.durationSec > 0) {
      durations.push(clip.durationSec);
    } else if (IMAGE_EXTENSIONS.has(path.extname(clip.path).toLowerCase())) {
      durations.push(3);
    } else {
      const file = path.resolve(clip.path);
      let probe = sourceProbes.get(file);
      if (!probe) {
  try {
          probe = await ffmpegMedia.probeMedia(file, signal);
        } catch {
          // A transient failure here must not mask cancellation or skip the renderer's own checks.
          signal?.throwIfAborted();
        }
      }
      const measured = probe?.videoDurationSec ?? probe?.durationSec;
      if (probe && measured && measured > 0) {
        sourceProbes.set(file, probe);
        durations.push(measured);
      } else {
        const fallback = shots[index]?.durationSec;
        if (!fallback || fallback <= 0) throw new Error(`Cannot determine duration for subtitle clip ${index + 1}`);
        durations.push(fallback);
      }
    }
  }
  return buildSrtFromShots(shots, durations);
}

type MediaBinaries = { ffmpeg?: string; ffprobe?: string };
let cachedBinaryPaths: { key: string; paths: MediaBinaries } | undefined;

export async function resolveMediaBinaries(): Promise<MediaBinaries> {
  const env = process.env;
  const search = toolPath(env);
  const key = JSON.stringify([search, env.FFMPEG_PATH, env.FFPROBE_PATH]);
  if (cachedBinaryPaths?.key === key) return cachedBinaryPaths.paths;
  const windows = process.platform === 'win32';
  const ext = windows ? '.exe' : '';
  const standardDirs = windows ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
  const candidates = (name: string, sibling?: string) => [
    ...(import.meta.url.endsWith('.mjs') ? [path.join(REPO_ROOT, 'media', name + ext)] : []),
    sibling,
    ...standardDirs.map(dir => path.join(dir, name)),
    ...pathCandidates([name + ext], search),
  ];
  const ffmpeg = await findExecutable([env.FFMPEG_PATH, ...candidates('ffmpeg')]);
  const sibling = ffmpeg && path.join(path.dirname(ffmpeg), 'ffprobe' + ext);
  const ffprobe = await findExecutable([env.FFPROBE_PATH, ...candidates('ffprobe', sibling)]);
  cachedBinaryPaths = { key, paths: { ffmpeg, ffprobe } };
  return cachedBinaryPaths.paths;
}

export async function getMediaToolStatus(): Promise<MediaToolStatus> {
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  return {
    ffmpegAvailable: Boolean(ffmpeg),
    ffprobeAvailable: Boolean(ffprobe),
    ffmpegPath: ffmpeg,
    ffprobePath: ffprobe,
  };
}

function parseFrameRate(raw?: string): number | undefined {
  if (!raw) return undefined;
  const parts = raw.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Number((num / den).toFixed(2));
    }
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export async function probeMedia(filePath: string, signal?: AbortSignal, allowedFormats?: string, ignoreCoverArt = false): Promise<MediaProbeResult> {
  const { ffprobe } = await resolveMediaBinaries();
  if (!ffprobe) {
    throw new Error('ffprobe binary not found; set FFPROBE_PATH or install ffmpeg');
  }
  const fileStat = await stat(filePath);
  const ext = path.extname(filePath).toLowerCase();
  // Scope the -f override to remakeFormats.image so animated WebP/GIF probing stays intact.
  const demuxer = allowedFormats === remakeFormats.image ? await stillImageDemuxer(filePath) : undefined;
  if (demuxer && !await hasCompleteStillImage(filePath, demuxer, fileStat.size, signal)) {
    throw new Error('Incomplete or truncated image container');
  }

  const { stdout } = await execFileAsync(
    ffprobe,
    [
      '-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams',
      ...(allowedFormats ? ['-protocol_whitelist', 'file', '-format_whitelist', allowedFormats] : []),
      ...(demuxer ? ['-f', demuxer] : []),
      filePath,
    ],
    { signal, timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
  );

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string; start_time?: string };
    streams?: Array<{
      codec_type?: string; codec_name?: string; start_time?: string;
      side_data_list?: { rotation?: number }[];
      width?: number; height?: number;
      avg_frame_rate?: string;
      disposition?: { attached_pic?: number };
      r_frame_rate?: string;
      duration?: string;
    }>;
  };

  const streams = parsed.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === 'video' && (!ignoreCoverArt || s.disposition?.attached_pic !== 1));
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  const rawDuration =
    Number(parsed.format?.duration) ||
    Number(videoStream?.duration) ||
    Number(audioStream?.duration) ||
    0;

  const durationSec = !IMAGE_EXTENSIONS.has(ext) && !demuxer && Number.isFinite(rawDuration)
    ? Number(rawDuration.toFixed(3))
    : 0;

  const videoDurationSec = Number(videoStream?.duration);
  const rotation = videoStream?.side_data_list?.find(item => Number.isFinite(item.rotation))?.rotation;
  return {
    durationSec,
    ...(Number.isFinite(videoDurationSec) && videoDurationSec > 0 ? { videoDurationSec,
      videoStartSec: Number(videoStream?.start_time) - Number(parsed.format?.start_time) || 0 } : {}),
    ...(rotation && { rotation }),
    width: videoStream?.width ?? 0, height: videoStream?.height ?? 0,
    hasAudio: Boolean(audioStream), hasVideo: Boolean(videoStream),
    videoCodec: videoStream?.codec_name,
    audioCodec: audioStream?.codec_name,
    fps: parseFrameRate(videoStream?.avg_frame_rate ?? videoStream?.r_frame_rate),
    sizeBytes: fileStat.size,
  };
}

async function runFfmpeg(ffmpegBin: string, args: string[], timeout = 300_000, signal?: AbortSignal, cwd?: string): Promise<string> {
  signal?.throwIfAborted();
  try {
    const { stdout } = await execFileAsync(ffmpegBin, args, { cwd, timeout, signal, maxBuffer: 16 * 1024 * 1024 });
    signal?.throwIfAborted();
    return stdout;
  } catch (error) {
    signal?.throwIfAborted();
    const err = error as Error & { stderr?: string };
    const stderrTail = err.stderr ? err.stderr.slice(-1200) : err.message;
    throw new Error(`FFmpeg failed: ${stderrTail}`);
  }
}

export { probeEncoder, videoEncoderArgs };

// Older libass builds cannot wrap CJK text without spaces. Balance the
// lines and prefer a natural pause, without modifying the sidecar SRT.
function wrapCaption(line: string, maxUnits: number) {
  const chars = Array.from(line);
  const units = chars.map(c => /[\x00-\x7f]/.test(c) ? 0.6 : 1);
  let remaining = units.reduce((sum, n) => sum + n, 0);
  const lines: string[] = [];
  let start = 0;
  while (remaining > maxUnits) {
    const target = remaining / Math.ceil(remaining / maxUnits);
    let end = start + 1;
    let best = Infinity;
    let used = 0;
    for (let i = start; i < chars.length; i++) {
      used += units[i];
      if (used > maxUnits) break;
      const next = chars[i + 1] ?? '';
      const splitsWord = /[a-zA-Z0-9]/.test(chars[i]) && /[a-zA-Z0-9]/.test(next);
      const badBreak = splitsWord || /^[，。！？、：；”’）,.!?]/.test(next) || /[“‘（]/.test(chars[i]);
      const pause = /[，。！？、：；,.!?\s]/.test(chars[i]);
      const score = Math.abs(used - target) + (badBreak ? maxUnits : pause ? -2 : 0);
      if (score < best) { best = score; end = i + 1; }
    }
    lines.push(chars.slice(start, end).join('').trim());
    while (start < end) remaining -= units[start++];
  }
  lines.push(chars.slice(start).join('').trim());
  return lines.join('\n');
}

const SRT_TIMING = /^(\d+:\d\d:\d\d[,.]\d+)\s*-->\s*(\d+:\d\d:\d\d[,.]\d+)/;

function millis(stamp: string) {
  const [h, m, s] = stamp.replace(',', '.').split(':').map(Number);
  return Math.round((h * 3600 + m * 60 + s) * 1000);
}

function srtBlocks(srt: string) {
  return srt.trim().replace(/\r\n?/g, '\n').split(/\n(?:[ \t]*\n)+/).map(block => {
    const lines = block.trim().split('\n');
    const index = /^\d+$/.test(lines[0].trim()) ? 1 : 0;
    const timing = lines[index]?.trim().match(SRT_TIMING);
    return { lines, index, timing };
  });
}

// Clamp after cue minimums and transitions, before writing either the sidecar or the movie.
// Keep supplied SRT styling instead of re-wrapping it for display.
function limitSrtToVideo(srt: string, durationSec: number): string {
  const limit = Math.floor(durationSec * 1000);
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Cannot determine video duration for subtitles');
  return srtBlocks(srt).flatMap(({ lines, index, timing }) => {
    if (timing) {
      if (millis(timing[1]) >= limit) return [];
      if (millis(timing[2]) > limit) {
        lines[index] = lines[index].replace(timing[2], formatSrtTimestamp(limit / 1000));
      }
    }
    return [lines.join('\n')];
  }).join('\n\n');
}

function captionCues(srt: string, maxUnits: number, source?: SubtitleCue[]) {
  return srtBlocks(srt).map(({ lines, index, timing }) => {
    const text = lines.slice(index + 1)
      .map(line => wrapCaption(line.replace(/<\/?(?:i|b|u|font)\b[^>]*>/gi, '').trim(), maxUnits)).join('\n').trim();
    if (!timing || !text) throw new Error('Invalid SRT subtitle cue');
    const start = millis(timing[1]);
    const end = millis(timing[2]);
    if (!Number.isSafeInteger(end) || end <= start) throw new Error('Invalid SRT subtitle time');
    // SRT sequence numbers survive duration clipping, even for out-of-order cues.
    const meta = source?.[Number(lines[0]) - 1];
    return { start, end, text, style: meta?.style, words: meta?.words };
  });
}

type KaraokeSegment = {
  start: number;
  end: number;
  text: string;
  style?: SubtitleStyleKind;
  highlightStart?: number;
  highlightLen?: number;
};

function expandKaraokeCue(cue: ReturnType<typeof captionCues>[number]): KaraokeSegment[] {
  if (cue.style !== 'karaoke') {
    return [{ start: cue.start, end: cue.end, text: cue.text, style: cue.style }];
  }
  const matches = [...cue.text.matchAll(/\S+/g)];
  if (matches.length === 0) {
    return [{ start: cue.start, end: cue.end, text: cue.text, style: cue.style }];
  }
  const totalMs = Math.max(1, cue.end - cue.start);
  if (cue.words && cue.words.length > 0) {
    let cursor = 0;
    const segments: KaraokeSegment[] = [];
    for (const w of cue.words) {
      const idx = cue.text.indexOf(w.text, cursor);
      const start = Math.max(cue.start, Math.min(cue.end - 1, Math.round(w.startSec * 1000)));
      const end = Math.max(start + 1, Math.min(cue.end, Math.round(w.endSec * 1000)));
      if (idx >= 0) {
        cursor = idx + w.text.length;
        segments.push({ start, end, text: cue.text, style: cue.style, highlightStart: idx, highlightLen: w.text.length });
      } else {
        segments.push({ start, end, text: cue.text, style: cue.style });
      }
    }
    if (segments.length > 0) return segments;
  }
  const totalWeight = matches.reduce((sum, m) => sum + Math.max(1, m[0].length), 0);
  let t = cue.start;
  return matches.map((m, i) => {
    const isLast = i === matches.length - 1;
    const dur = isLast
      ? Math.max(1, cue.end - t)
      : Math.max(1, Math.round((totalMs * Math.max(1, m[0].length)) / totalWeight));
    const end = isLast ? cue.end : Math.min(cue.end, t + dur);
    const seg: KaraokeSegment = {
      start: t,
      end: Math.max(t + 1, end),
      text: cue.text,
      style: cue.style,
      highlightStart: m.index ?? 0,
      highlightLen: m[0].length,
    };
    t = seg.end;
    return seg;
  });
}

function subtitleTimeline(cues: ReturnType<typeof captionCues>) {
  // One sparse image stream, including clear frames in gaps and after the
  // last cue. Overlapping cues share a strip rather than covering each other.
  const expanded = cues.flatMap(expandKaraokeCue);
  const times = [...new Set([0, ...expanded.flatMap(c => [c.start, c.end])])].sort((a, b) => a - b);
  const ids = new Map<string, number>();
  const files = times.map((time, i) => {
    const text = JSON.stringify(
      expanded
        .filter(c => c.start <= time && time < c.end)
        .map(({ text: cueText, style, highlightStart, highlightLen }) => ({
          text: cueText,
          style,
          ...(highlightStart !== undefined ? { highlightStart, highlightLen } : {}),
        })),
    );
    if (!ids.has(text)) ids.set(text, ids.size);
    const duration = i + 1 < times.length ? 'duration ' + (times[i + 1] - time) / 1000 + '\n' : '';
    return `file caption-${ids.get(text)}.png\noption framerate 1000\n${duration}`;
  });
  return { frames: [...ids.keys()].map(key => JSON.parse(key)), concat: files.join('') };
}

async function burnSubtitleVideo(
  ffmpeg: string, dir: string, input: string, output: string, srt: string,
  width: number, height: number, videoArgs: string[], signal?: AbortSignal, source?: SubtitleCue[],
  safeZone?: 'default' | 'reels',
) {
  const isReels = safeZone === 'reels';
  const filters = await runFfmpeg(ffmpeg, ['-hide_banner', '-filters'], 15_000, signal);
  const size = Math.max(14, Math.round(Math.min(width, height) * 0.055));
  const cues = captionCues(srt, Math.max(1, Math.floor(width * (isReels ? 0.78 : 0.85) / size)), source?.filter(cue => cue.text?.trim()));
  const args = ['-y', '-i', input];
  const font = process.platform === 'darwin' ? 'PingFang SC' : process.platform === 'win32' ? 'Microsoft YaHei' : 'Noto Sans CJK SC';
  const libass = /\bsubtitles\s+V->V/.test(filters);
  if (libass && cues.some(cue => cue.style)) {
    await writeFile(path.join(dir, 'editor.ass'), editorAss(cues, width, height, size, font, safeZone));
    args.push('-vf', 'subtitles=filename=editor.ass', '-map', '0:v:0');
  } else if (libass) {
    // SRT uses a 288-unit ASS canvas. Keep the path relative to the private
    // working directory so filenames never enter the filter expression.
    const wrapped = cues.map(({ start, end, text }, index) =>
      `${index + 1}\n${formatSrtTimestamp(start / 1000)} --> ${formatSrtTimestamp(end / 1000)}\n${text}\n`).join('\n');
    await writeFile(path.join(dir, 'burn.srt'), wrapped);
    const fontSize = (size * 1.3 * 288 / height).toFixed(2);
    const outline = (size * 0.055 * 288 / height).toFixed(2);
    const marginV = isReels ? 52 : 20;
    const style = `FontName=${font},FontSize=${fontSize},Bold=1,Alignment=2,MarginV=${marginV},PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=${outline},Shadow=0`;
    args.push('-vf', `subtitles=filename=burn.srt:force_style='${style}'`, '-map', '0:v:0');
  } else if (process.platform === 'darwin') {
    const { frames, concat } = subtitleTimeline(cues);
    await Promise.all([
      writeFile(path.join(dir, 'captions.json'), JSON.stringify({ width, height, size, frames, arm64: process.arch === 'arm64' })),
      writeFile(path.join(dir, 'captions.txt'), concat),
    ]);
    await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', renderCaptions], { cwd: dir, timeout: 60_000, signal });
    const yExpr = isReels ? 'H*0.82-h' : 'H*0.92-h';
    args.push('-f', 'concat', '-safe', '0', '-i', 'captions.txt',
      '-filter_complex', `[0:v][1:v]overlay=x=0:y=${yExpr}:eof_action=pass[v]`, '-map', '[v]');
  } else {
    throw new Error('Burning subtitles requires FFmpeg with the libass subtitles filter.');
  }
  await runFfmpeg(ffmpeg, [...args, '-map', '0:a?', '-c:a', 'copy', ...videoArgs, '-pix_fmt', 'yuv420p', output], 300_000, signal, dir);
}

function resolveSubtitleLanguageTag(lang?: string): string {
  const raw = lang?.trim().toLowerCase() ?? '';
  if (!raw) return 'und';
  const base = raw.split(/[-_]/)[0];
  switch (base) {
    case 'id':
    case 'ind':
      return 'ind';
    case 'en':
    case 'eng':
      return 'eng';
    case 'zh':
    case 'zho':
    case 'chi':
      return 'zho';
    case 'ja':
    case 'jpn':
      return 'jpn';
    case 'ko':
    case 'kor':
      return 'kor';
    default:
      return /^[a-z]{3}$/.test(base) ? base : 'und';
  }
}

export interface AudioActiveRange {
  startSec: number;
  endSec: number;
  sourceDurationSec: number;
  trimmed: boolean;
}

export async function detectAudioActiveRange(
  filePath: string,
  options: {
    noiseDb?: number;
    minSilenceSec?: number;
    paddingSec?: number;
    signal?: AbortSignal;
  } = {},
): Promise<AudioActiveRange> {
  options.signal?.throwIfAborted();
  const absPath = path.resolve(filePath);
  const probe = await probeMedia(absPath, options.signal);
  const total = Math.max(0, probe.durationSec);
  if (total < 0.25 || !probe.hasAudio) {
    return { startSec: 0, endSec: total, sourceDurationSec: total, trimmed: false };
  }
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) {
    throw new Error('ffmpeg binary not found; set FFMPEG_PATH or install ffmpeg');
  }
  const noiseDb = Number.isFinite(options.noiseDb) ? Math.max(-70, Math.min(-10, options.noiseDb!)) : -35;
  const minSilenceSec = Number.isFinite(options.minSilenceSec)
    ? Math.max(0.05, Math.min(5, options.minSilenceSec!))
    : 0.15;
  const paddingSec = Number.isFinite(options.paddingSec)
    ? Math.max(0, Math.min(0.5, options.paddingSec!))
    : 0.06;

  const args = [
    '-hide_banner',
    '-nostats',
    '-i', absPath,
    '-af', `silencedetect=noise=${noiseDb}dB:d=${minSilenceSec}`,
    '-f', 'null',
    '-',
  ];
  let stderr = '';
  try {
    const res = await execFileAsync(ffmpeg, args, {
      timeout: 60_000,
      signal: options.signal,
      maxBuffer: 8 * 1024 * 1024,
    });
    stderr = res.stderr;
  } catch (error) {
    options.signal?.throwIfAborted();
    const err = error as Error & { stderr?: string };
    stderr = err.stderr ?? '';
    if (!stderr.includes('silence_')) {
      throw new Error(`FFmpeg silencedetect failed: ${stderr.slice(-800) || err.message}`);
    }
  }

  let leadingEnd = 0;
  let trailingStart = total;
  let openStart: number | null = null;
  const re = /silence_(start|end):\s*([0-9.+-]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stderr)) !== null) {
    const val = Number(match[2]);
    if (!Number.isFinite(val)) continue;
    if (match[1] === 'start') {
      openStart = val;
    } else if (match[1] === 'end') {
      if (openStart !== null && openStart <= 0.05) {
        leadingEnd = Math.max(leadingEnd, val);
      } else if (openStart !== null && val >= total - 0.05) {
        trailingStart = Math.min(trailingStart, openStart);
      }
      openStart = null;
    }
  }
  if (openStart !== null && openStart > leadingEnd) {
    trailingStart = Math.min(trailingStart, openStart);
  }

  const startSec = leadingEnd > 0.05 ? Math.max(0, leadingEnd - paddingSec) : 0;
  const endSec = trailingStart < total - 0.05 ? Math.min(total, trailingStart + paddingSec) : total;
  if (endSec - startSec < 0.2) {
    return { startSec: 0, endSec: total, sourceDurationSec: total, trimmed: false };
  }
  const roundedStart = Number(startSec.toFixed(3));
  const roundedEnd = Number(endSec.toFixed(3));
  const trimmed = roundedStart > 0.01 || roundedEnd < total - 0.01;
  return {
    startSec: roundedStart,
    endSec: roundedEnd,
    sourceDurationSec: total,
    trimmed,
  };
}

export interface AudioSpeechWindow {
  startSec: number;
  endSec: number;
  peakDb: number;
}

export interface AudioActivityAnalysis {
  sourceDurationSec: number;
  thresholdDb: number;
  windowMs: number;
  firstOnsetSec: number | null;
  lastSpeechEndSec: number | null;
  speechWindows: AudioSpeechWindow[];
}

export async function analyzeAudioActivity(
  filePath: string,
  options: {
    thresholdDb?: number;
    windowMs?: number;
    mergeGapSec?: number;
    minSpeechSec?: number;
    signal?: AbortSignal;
  } = {},
): Promise<AudioActivityAnalysis> {
  options.signal?.throwIfAborted();
  const absPath = path.resolve(filePath);
  const probe = await probeMedia(absPath, options.signal);
  const thresholdDb = Number.isFinite(options.thresholdDb)
    ? Math.max(-70, Math.min(-5, options.thresholdDb!))
    : -35;
  const windowMs = Number.isFinite(options.windowMs)
    ? Math.max(20, Math.min(250, Math.round(options.windowMs!)))
    : 50;
  const mergeGapSec = Number.isFinite(options.mergeGapSec)
    ? Math.max(0, Math.min(2, options.mergeGapSec!))
    : 0.18;
  const minSpeechSec = Number.isFinite(options.minSpeechSec)
    ? Math.max(0.02, Math.min(2, options.minSpeechSec!))
    : 0.08;

  if (!probe.hasAudio || probe.durationSec <= 0) {
    return {
      sourceDurationSec: Math.max(0, probe.durationSec),
      thresholdDb,
      windowMs,
      firstOnsetSec: null,
      lastSpeechEndSec: null,
      speechWindows: [],
    };
  }

  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) {
    throw new Error('ffmpeg binary not found; set FFMPEG_PATH or install ffmpeg');
  }

  const sampleRate = 16_000;
  const { stdout } = await execFileAsync(
    ffmpeg,
    [
      '-hide_banner',
      '-nostats',
      '-i', absPath,
      '-ac', '1',
      '-ar', String(sampleRate),
      '-f', 's16le',
      '-',
    ],
    {
      encoding: 'buffer',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 60_000,
      signal: options.signal,
    },
  );
  const buf = stdout as unknown as Buffer;
  const totalSamples = Math.floor(buf.length / 2);
  const samplesPerWindow = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  const rawWindows: AudioSpeechWindow[] = [];

  for (let start = 0; start < totalSamples; start += samplesPerWindow) {
    const end = Math.min(totalSamples, start + samplesPerWindow);
    let sumSq = 0;
    let peak = 0;
    for (let i = start; i < end; i++) {
      const sample = buf.readInt16LE(i * 2) / 32768;
      sumSq += sample * sample;
      const abs = Math.abs(sample);
      if (abs > peak) peak = abs;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    const rmsDb = rms > 1e-6 ? 20 * Math.log10(rms) : -120;
    const peakDb = peak > 1e-6 ? 20 * Math.log10(peak) : -120;
    if (rmsDb >= thresholdDb) {
      const winStart = Number((start / sampleRate).toFixed(3));
      const winEnd = Number((end / sampleRate).toFixed(3));
      const prev = rawWindows[rawWindows.length - 1];
      if (prev && winStart - prev.endSec <= mergeGapSec + 1e-6) {
        prev.endSec = winEnd;
        prev.peakDb = Math.max(prev.peakDb, Number(peakDb.toFixed(1)));
      } else {
        rawWindows.push({ startSec: winStart, endSec: winEnd, peakDb: Number(peakDb.toFixed(1)) });
      }
    }
  }

  const speechWindows = rawWindows.filter((w) => w.endSec - w.startSec >= minSpeechSec);
  return {
    sourceDurationSec: Number(probe.durationSec.toFixed(3)),
    thresholdDb,
    windowMs,
    firstOnsetSec: speechWindows.length > 0 ? speechWindows[0]!.startSec : null,
    lastSpeechEndSec: speechWindows.length > 0 ? speechWindows[speechWindows.length - 1]!.endSec : null,
    speechWindows,
  };
}

export async function detectFrozenVideoEnds(
  filePath: string,
  options: { noise?: number; minFreezeSec?: number; maxTrimSec?: number; signal?: AbortSignal } = {},
): Promise<{
  sourceDurationSec: number;
  headTrimSec: number;
  tailTrimSec: number;
  trimmed: boolean;
}> {
  options.signal?.throwIfAborted();
  const absPath = path.resolve(filePath);
  const probe = await probeMedia(absPath, options.signal);
  if (!probe.hasVideo || probe.durationSec < 1.0) {
    return { sourceDurationSec: Math.max(0, probe.durationSec), headTrimSec: 0, tailTrimSec: 0, trimmed: false };
  }
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) {
    return { sourceDurationSec: probe.durationSec, headTrimSec: 0, tailTrimSec: 0, trimmed: false };
  }
  const noise = Number.isFinite(options.noise) ? Math.max(0.0005, Math.min(0.05, options.noise!)) : 0.004;
  const minFreeze = Number.isFinite(options.minFreezeSec) ? Math.max(0.12, Math.min(1.0, options.minFreezeSec!)) : 0.2;
  const maxTrim = Number.isFinite(options.maxTrimSec) ? Math.max(0.1, Math.min(1.5, options.maxTrimSec!)) : 0.8;

  let stderr = '';
  try {
    const res = await execFileAsync(
      ffmpeg,
      [
        '-hide_banner',
        '-nostats',
        '-i', absPath,
        '-an',
        '-vf', `scale=160:-2,freezedetect=n=${noise}:d=${minFreeze}`,
        '-f', 'null',
        '-',
      ],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, signal: options.signal },
    );
    stderr = res.stderr ?? '';
  } catch {
    // fail-open: return no trim if freezedetect fails
    return { sourceDurationSec: probe.durationSec, headTrimSec: 0, tailTrimSec: 0, trimmed: false };
  }

  const starts = [...stderr.matchAll(/freeze_start:\s*([0-9.]+)/g)].map((m) => Number(m[1]));
  const ends = [...stderr.matchAll(/freeze_end:\s*([0-9.]+)/g)].map((m) => Number(m[1]));
  let headTrimSec = 0;
  let tailTrimSec = 0;
  if (starts.length > 0 && starts[0]! <= 0.12) {
    const headEnd = ends[0] ?? 0;
    if (headEnd > 0.12) {
      headTrimSec = Number(Math.min(maxTrim, Math.max(0, headEnd - 0.04)).toFixed(3));
    }
  }
  const lastStart = starts.length > 0 ? starts[starts.length - 1]! : undefined;
  const lastEnd = ends.length >= starts.length ? ends[starts.length - 1] : undefined;
  if (lastStart !== undefined && lastStart > headTrimSec + 0.5 && (lastEnd === undefined || lastEnd >= probe.durationSec - 0.12)) {
    const tailLen = probe.durationSec - lastStart;
    if (tailLen > 0.12) {
      tailTrimSec = Number(Math.min(maxTrim, Math.max(0, tailLen - 0.04)).toFixed(3));
    }
  }
  // Never trim more than 35% of a short clip
  if (headTrimSec + tailTrimSec > probe.durationSec * 0.35) {
    return { sourceDurationSec: Number(probe.durationSec.toFixed(3)), headTrimSec: 0, tailTrimSec: 0, trimmed: false };
  }
  return {
    sourceDurationSec: Number(probe.durationSec.toFixed(3)),
    headTrimSec,
    tailTrimSec,
    trimmed: headTrimSec > 0 || tailTrimSec > 0,
  };
}

export interface BeatGridResult {
  sourceDurationSec: number;
  bpm: number | null;
  confidence: number;
  beatTimes: number[];
}

export async function analyzeBeatGrid(
  filePath: string,
  options: { minBpm?: number; maxBpm?: number; signal?: AbortSignal } = {},
): Promise<BeatGridResult> {
  options.signal?.throwIfAborted();
  const absPath = path.resolve(filePath);
  const probe = await probeMedia(absPath, options.signal);
  if (!probe.hasAudio || probe.durationSec < 1) {
    return { sourceDurationSec: Math.max(0, probe.durationSec), bpm: null, confidence: 0, beatTimes: [] };
  }
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('ffmpeg binary not found; set FFMPEG_PATH or install ffmpeg');

  const sampleRate = 16_000;
  const { stdout } = await execFileAsync(
    ffmpeg,
    ['-hide_banner', '-nostats', '-i', absPath, '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', '-'],
    { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 60_000, signal: options.signal },
  );
  const buf = stdout as unknown as Buffer;
  const hopSec = 0.02; // 50 Hz onset envelope
  const hopSamples = Math.round(sampleRate * hopSec);
  const totalSamples = Math.floor(buf.length / 2);
  const energies: number[] = [];
  for (let s = 0; s < totalSamples; s += hopSamples) {
    const end = Math.min(totalSamples, s + hopSamples);
    let sumSq = 0;
    for (let i = s; i < end; i++) {
      const v = buf.readInt16LE(i * 2) / 32768;
      sumSq += v * v;
    }
    energies.push(Math.sqrt(sumSq / Math.max(1, end - s)));
  }
  // Half-wave rectified onset flux
  const flux = energies.map((e, i) => (i === 0 ? 0 : Math.max(0, e - energies[i - 1]!)));
  const maxFlux = Math.max(1e-6, ...flux);
  const norm = flux.map((v) => v / maxFlux);

  // Autocorrelation BPM estimator (60..180 BPM)
  const minBpm = Math.max(40, Math.min(120, options.minBpm ?? 65));
  const maxBpm = Math.max(minBpm + 10, Math.min(220, options.maxBpm ?? 180));
  const minLag = Math.max(2, Math.floor(60 / (maxBpm * hopSec)));
  const maxLag = Math.min(Math.floor(norm.length / 2), Math.ceil(60 / (minBpm * hopSec)));
  if (maxLag <= minLag) {
    return { sourceDurationSec: Number(probe.durationSec.toFixed(3)), bpm: null, confidence: 0, beatTimes: [] };
  }

  let bestLag = minLag;
  let bestCorr = 0;
  let avgCorr = 0;
  let lagCount = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let acc = 0;
    const len = norm.length - lag;
    for (let i = 0; i < len; i++) acc += norm[i]! * norm[i + lag]!;
    const score = acc / Math.max(1, len);
    avgCorr += score;
    lagCount += 1;
    if (score > bestCorr) {
      bestCorr = score;
      bestLag = lag;
    }
  }
  avgCorr /= Math.max(1, lagCount);
  const bpm = Number((60 / (bestLag * hopSec)).toFixed(1));
  const confidence = Number(Math.max(0, Math.min(1, avgCorr > 1e-6 ? (bestCorr / avgCorr - 1) / 3 : 0)).toFixed(3));

  // Pick onset peaks spaced near beat period
  const minPeakGap = Math.max(1, Math.round(bestLag * 0.65));
  const meanFlux = norm.reduce((a, b) => a + b, 0) / Math.max(1, norm.length);
  const peakThresh = Math.max(0.18, meanFlux * 2.2);
  const beatTimes: number[] = [];
  let lastIdx = -minPeakGap;
  for (let i = 1; i < norm.length - 1; i++) {
    if (i - lastIdx < minPeakGap) continue;
    if (norm[i]! >= peakThresh && norm[i]! >= norm[i - 1]! && norm[i]! >= norm[i + 1]!) {
      beatTimes.push(Number((i * hopSec).toFixed(3)));
      lastIdx = i;
    }
  }
  return {
    sourceDurationSec: Number(probe.durationSec.toFixed(3)),
    bpm,
    confidence,
    beatTimes,
  };
}

function buildEasedExpr(uExpr: string, easing?: EditorZoomEasing): string {
  switch (easing) {
    case 'easeOut':
      return `1-pow(1-(${uExpr}),2)`;
    case 'easeInOut':
      return `if(lt(${uExpr},0.5),2*(${uExpr})*(${uExpr}),1-pow(-2*(${uExpr})+2,2)/2)`;
    default:
      return uExpr;
  }
}

function buildPiecewiseKeyframeExpr(
  points: ReadonlyArray<{ x: number; y: number; easing?: EditorZoomEasing }>,
): string {
  if (points.length === 0) return '1';
  if (points.length === 1) return points[0]!.y.toFixed(4);
  let expr = points[points.length - 1]!.y.toFixed(4);
  for (let i = points.length - 2; i >= 0; i--) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const span = Math.max(1e-4, b.x - a.x);
    const u = `min(1,max(0,(on-${a.x.toFixed(4)})/${span.toFixed(4)}))`;
    const eased = buildEasedExpr(u, b.easing ?? a.easing);
    const seg = `${a.y.toFixed(4)}+(${(b.y - a.y).toFixed(4)})*(${eased})`;
    expr = `if(lte(on,${b.x.toFixed(4)}),${seg},${expr})`;
  }
  return expr;
}

function buildVolumeKeyframeExpr(
  keyframes: ReadonlyArray<EditorVolumeKeyframe>,
): string {
  const sorted = [...keyframes]
    .filter((k) => Number.isFinite(k.atSec) && Number.isFinite(k.volume))
    .map((k) => ({ t: Math.max(0, k.atSec), v: Math.max(0, Math.min(4, k.volume)) }))
    .sort((a, b) => a.t - b.t);
  if (sorted.length === 0) return '1';
  if (sorted.length === 1) return sorted[0]!.v.toFixed(4);
  let expr = sorted[sorted.length - 1]!.v.toFixed(4);
  for (let i = sorted.length - 2; i >= 0; i--) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    const span = Math.max(1e-4, b.t - a.t);
    const u = `min(1,max(0,(t-${a.t.toFixed(4)})/${span.toFixed(4)}))`;
    const seg = `${a.v.toFixed(4)}+(${(b.v - a.v).toFixed(4)})*(${u})`;
    expr = `if(lte(t,${b.t.toFixed(4)}),${seg},${expr})`;
  }
  return expr;
}

function appendAudioPolishFilters(
  parts: string[],
  opts: {
    highpassHz?: number;
    denoise?: boolean;
    vocalEq?: boolean;
    muteRanges?: EditorTimeRange[];
  },
) {
  if (opts.highpassHz !== undefined && Number.isFinite(opts.highpassHz) && opts.highpassHz > 0) {
    parts.push(`highpass=f=${Math.max(20, Math.min(500, Math.round(opts.highpassHz)))}`);
  }
  if (opts.denoise) {
    parts.push('afftdn=nf=-25');
  }
  if (opts.vocalEq) {
    parts.push('equalizer=f=3000:t=q:w=1.2:g=3,equalizer=f=250:t=q:w=1.0:g=-2');
  }
  for (const r of opts.muteRanges ?? []) {
    if (Number.isFinite(r.startSec) && Number.isFinite(r.endSec) && r.endSec > r.startSec) {
      parts.push(`volume=0:enable='between(t,${Math.max(0, r.startSec).toFixed(4)},${r.endSec.toFixed(4)})'`);
    }
  }
}

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

async function measureClipColorStats(
  ffmpegBin: string,
  absPath: string,
  trimStartSec?: number,
  trimEndSec?: number,
  signal?: AbortSignal,
): Promise<{ yavg: number; satavg: number; uavg: number; vavg: number } | null> {
  try {
    const ext = path.extname(absPath).toLowerCase();
    const isImg = IMAGE_EXTENSIONS.has(ext);
    const sampleTimes: number[] = [];
    if (isImg) {
      sampleTimes.push(0);
    } else {
      const probe = await probeMedia(absPath, signal);
      const tStart = Math.max(0, trimStartSec ?? 0);
      const tEnd = trimEndSec !== undefined && trimEndSec > tStart
        ? Math.min(probe.durationSec || trimEndSec, trimEndSec)
        : Math.max(tStart + 0.1, probe.durationSec || 1);
      const span = Math.max(0.1, tEnd - tStart);
      for (const frac of [0.2, 0.5, 0.8]) {
        sampleTimes.push(Number((tStart + span * frac).toFixed(3)));
      }
    }
    const ys: number[] = [];
    const sats: number[] = [];
    const us: number[] = [];
    const vs: number[] = [];
    for (const ts of sampleTimes) {
      const args = [
        '-hide_banner',
        '-nostats',
        ...(ts > 0 ? ['-ss', String(ts)] : []),
        '-i', absPath,
        '-frames:v', '4',
        '-vf', 'signalstats,metadata=print:file=-',
        '-f', 'null', '-',
      ];
      const { stderr, stdout } = await execFileAsync(ffmpegBin, args, {
        timeout: 15_000,
        signal,
        maxBuffer: 4 * 1024 * 1024,
      });
      const text = stdout + '\n' + stderr;
      for (const m of text.matchAll(/lavfi\.signalstats\.YAVG=([0-9.]+)/g)) ys.push(Number(m[1]));
      for (const m of text.matchAll(/lavfi\.signalstats\.SATAVG=([0-9.]+)/g)) sats.push(Number(m[1]));
      for (const m of text.matchAll(/lavfi\.signalstats\.UAVG=([0-9.]+)/g)) us.push(Number(m[1]));
      for (const m of text.matchAll(/lavfi\.signalstats\.VAVG=([0-9.]+)/g)) vs.push(Number(m[1]));
    }
    if (ys.length === 0) return null;
    return {
      yavg: medianOf(ys),
      satavg: sats.length > 0 ? medianOf(sats) : 0,
      uavg: us.length > 0 ? medianOf(us) : 128,
      vavg: vs.length > 0 ? medianOf(vs) : 128,
    };
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

function normalizeSpeedSegments(
  sourceDur: number,
  segments: ReadonlyArray<EditorSpeedSegment>,
  fallbackSpeed: number,
): Array<{ start: number; end: number; speed: number }> {
  const safeTotal = Math.max(0.2, sourceDur);
  const clamped = segments
    .filter((s) => Number.isFinite(s.startSec) && Number.isFinite(s.endSec) && Number.isFinite(s.speed))
    .map((s) => ({
      start: Math.max(0, Math.min(safeTotal, s.startSec)),
      end: Math.max(0, Math.min(safeTotal, s.endSec)),
      speed: Math.max(0.5, Math.min(2.0, s.speed)),
    }))
    .filter((s) => s.end - s.start >= 0.05)
    .sort((a, b) => a.start - b.start);
  const out: Array<{ start: number; end: number; speed: number }> = [];
  let cursor = 0;
  for (const s of clamped) {
    if (s.end <= cursor + 0.02) continue;
    const start = Math.max(cursor, s.start);
    if (start - cursor >= 0.05) {
      out.push({ start: cursor, end: start, speed: fallbackSpeed });
    }
    out.push({ start, end: s.end, speed: s.speed });
    cursor = s.end;
  }
  if (safeTotal - cursor >= 0.05) {
    out.push({ start: cursor, end: safeTotal, speed: fallbackSpeed });
  }
  return out.length > 0 ? out : [{ start: 0, end: safeTotal, speed: fallbackSpeed }];
}

function resolveFilterPreset(preset?: string): string | null {
  switch (preset) {
    case 'noir':
      return "hue=s=0,lutyuv=y='clip((val-128)*1.15+128,0,255)'";
    case 'cinema':
      return "hue=s=0.92,lutyuv=y='clip((val-128)*1.08+128,0,255)'";
    case 'warm':
      return 'colorbalance=rs=.08:gs=.02:bs=-.08';
    case 'cool':
      return 'colorbalance=rs=-.08:gs=.02:bs=.10';
    case 'vivid':
      return "hue=s=1.28,lutyuv=y='clip((val-128)*1.08+128,0,255)'";
    default:
      return null;
  }
}

export type AmbiencePreset = 'outdoor-breeze' | 'city-distant' | 'room-tone';

export async function generateAmbienceAudio(
  outputPath: string,
  options: {
    preset?: AmbiencePreset;
    durationSec?: number;
    amplitude?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{ outputPath: string; preset: AmbiencePreset; durationSec: number; sizeBytes: number }> {
  options.signal?.throwIfAborted();
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) {
    throw new Error('ffmpeg binary not found; set FFMPEG_PATH or install ffmpeg');
  }
  const preset: AmbiencePreset =
    options.preset === 'city-distant' || options.preset === 'room-tone'
      ? options.preset
      : 'outdoor-breeze';
  const durationSec = Number.isFinite(options.durationSec)
    ? Math.max(1, Math.min(300, options.durationSec!))
    : 15;
  const ampScale = Number.isFinite(options.amplitude)
    ? Math.max(0.01, Math.min(1, options.amplitude!))
    : preset === 'room-tone'
      ? 0.14
      : preset === 'city-distant'
        ? 0.42
        : 0.45;
  const gainBoost = Number.isFinite(options.amplitude)
    ? 1.0
    : preset === 'room-tone'
      ? 1.2
      : preset === 'city-distant'
        ? 0.9
        : 1.05;

  let sourceExpr = `anoisesrc=color=pink:amplitude=${ampScale.toFixed(3)}:r=44100:d=${durationSec.toFixed(3)}`;
  let afChain = `highpass=f=120,lowpass=f=900,tremolo=f=0.22:d=0.45`;
  if (preset === 'city-distant') {
    sourceExpr = `anoisesrc=color=brown:amplitude=${ampScale.toFixed(3)}:r=44100:d=${durationSec.toFixed(3)}`;
    afChain = `highpass=f=60,lowpass=f=450,tremolo=f=0.10:d=0.25`;
  } else if (preset === 'room-tone') {
    sourceExpr = `anoisesrc=color=pink:amplitude=${ampScale.toFixed(3)}:r=44100:d=${durationSec.toFixed(3)}`;
    afChain = `highpass=f=80,lowpass=f=1800`;
  }
  const fade = Math.min(0.5, durationSec / 6);
  const fullAf = `${afChain},volume=${gainBoost.toFixed(2)},alimiter=limit=0.5,afade=t=in:st=0:d=${fade.toFixed(3)},afade=t=out:st=${Math.max(0, durationSec - fade).toFixed(3)}:d=${fade.toFixed(3)}`;

  const absOut = path.resolve(outputPath);
  await mkdir(path.dirname(absOut), { recursive: true });
  await runFfmpeg(
    ffmpeg,
    ['-y', '-f', 'lavfi', '-i', sourceExpr, '-af', fullAf, '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', absOut],
    60_000,
    options.signal,
  );
  const probe = await probeMedia(absOut, options.signal);
  return {
    outputPath: absOut,
    preset,
    durationSec: Number((probe.durationSec || durationSec).toFixed(3)),
    sizeBytes: probe.sizeBytes ?? 0,
  };
}

function escapeFfmpegFilterPath(filePath: string): string {
  return filePath.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function buildClipVideoFilter(
  clip: StitchClipInput,
  width: number,
  height: number,
  fps: number,
  speed: number,
  frames?: number,
  clipDurationSec?: number,
  lutPath?: string,
  grainStrength?: number,
): string {
  const parts: string[] = [
    // FFmpeg 7.1 can drop the last frame when scale precedes fps.
    ...(speed !== 1 ? [`setpts=PTS/${speed.toFixed(4)}`] : []),
    `fps=${fps}${frames ? ':start_time=0' : ''}`,
    ...(frames ? ['tpad=stop_mode=clone:stop=-1', `trim=end_frame=${frames}`] : []),
    `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`,
  ];
  const zoom =
    clip.zoom !== undefined && Number.isFinite(clip.zoom)
      ? Math.max(1, Math.min(3, clip.zoom))
      : 1;
  const zoomEnd =
    clip.zoomEnd !== undefined && Number.isFinite(clip.zoomEnd)
      ? Math.max(1, Math.min(3, clip.zoomEnd))
      : zoom;
  const cropX =
    clip.cropX !== undefined && Number.isFinite(clip.cropX)
      ? Math.max(0, Math.min(1, clip.cropX))
      : 0.5;
  const cropY =
    clip.cropY !== undefined && Number.isFinite(clip.cropY)
      ? Math.max(0, Math.min(1, clip.cropY))
      : 0.5;
  const validKeyframes = (clip.zoomKeyframes ?? [])
    .filter((k) => Number.isFinite(k.atSec) && Number.isFinite(k.zoom))
    .sort((a, b) => a.atSec - b.atSec);
  if (validKeyframes.length >= 2) {
    const ssW = ensureEvenDimension(width * 2);
    const ssH = ensureEvenDimension(height * 2);
    const zPts = validKeyframes.map((k) => ({
      x: Math.max(1, k.atSec * fps + 1),
      y: Math.max(1, Math.min(3, k.zoom)),
      easing: k.easing ?? clip.zoomEasing,
    }));
    const xPts = validKeyframes.map((k) => ({
      x: Math.max(1, k.atSec * fps + 1),
      y: Math.max(0, Math.min(1, k.cropX ?? cropX)),
      easing: k.easing ?? clip.zoomEasing,
    }));
    const yPts = validKeyframes.map((k) => ({
      x: Math.max(1, k.atSec * fps + 1),
      y: Math.max(0, Math.min(1, k.cropY ?? cropY)),
      easing: k.easing ?? clip.zoomEasing,
    }));
    // 2x supersample prevents integer pixel micro-jitter on slow zooms.
    parts.push(
      `scale=${ssW}:${ssH},zoompan=z='${buildPiecewiseKeyframeExpr(zPts)}':x='(iw-iw/zoom)*(${buildPiecewiseKeyframeExpr(xPts)})':y='(ih-ih/zoom)*(${buildPiecewiseKeyframeExpr(yPts)})':d=1:s=${ssW}x${ssH}:fps=${fps},scale=${width}:${height}`,
    );
  } else if (Math.abs(zoomEnd - zoom) > 0.001) {
    const ssW = ensureEvenDimension(width * 2);
    const ssH = ensureEvenDimension(height * 2);
    const totalFrames = Math.max(2, frames ?? Math.round((clipDurationSec ?? 3) * fps));
    const delta = zoomEnd - zoom;
    const u = `min(1,max(0,on-1)/${totalFrames - 1})`;
    const eased = buildEasedExpr(u, clip.zoomEasing);
    parts.push(
      `scale=${ssW}:${ssH},zoompan=z='${zoom.toFixed(4)}+(${delta.toFixed(4)})*(${eased})':x='(iw-iw/zoom)*${cropX.toFixed(4)}':y='(ih-ih/zoom)*${cropY.toFixed(4)}':d=1:s=${ssW}x${ssH}:fps=${fps},scale=${width}:${height}`,
    );
  } else if (zoom > 1.001) {
    const zw = Math.max(width, Math.round((width * zoom) / 2) * 2);
    const zh = Math.max(height, Math.round((height * zoom) / 2) * 2);
    const ox = Math.round((zw - width) * cropX);
    const oy = Math.round((zh - height) * cropY);
    parts.push(`scale=${zw}:${zh},crop=${width}:${height}:${ox}:${oy}`);
  }
  const freezeEndSec =
    clip.freezeEndSec !== undefined && Number.isFinite(clip.freezeEndSec)
      ? Math.max(0, Math.min(10, clip.freezeEndSec))
      : 0;
  if (freezeEndSec > 0.01) {
    parts.push(`tpad=stop_mode=clone:stop_duration=${freezeEndSec.toFixed(4)}`);
  }
  const presetFilter = resolveFilterPreset(clip.filterPreset);
  if (presetFilter) {
    parts.push(presetFilter);
  }
  const bVal =
    clip.brightness !== undefined && Number.isFinite(clip.brightness) && clip.brightness !== 0
      ? Math.max(-1, Math.min(1, clip.brightness))
      : 0;
  const cVal =
    clip.contrast !== undefined && Number.isFinite(clip.contrast) && clip.contrast !== 1
      ? Math.max(0, Math.min(3, clip.contrast))
      : 1;
  const sVal =
    clip.saturation !== undefined && Number.isFinite(clip.saturation) && clip.saturation !== 1
      ? Math.max(0, Math.min(3, clip.saturation))
      : 1;
  if (bVal !== 0 || cVal !== 1) {
    parts.push(`lutyuv=y='clip((val-128)*${cVal.toFixed(3)}+128+${Math.round(bVal * 255)},0,255)'`);
  }
  if (sVal !== 1) {
    parts.push(`hue=s=${sVal.toFixed(3)}`);
  }
  if (lutPath) {
    parts.push(`lut3d=file='${escapeFfmpegFilterPath(lutPath)}'`);
  }
  if (grainStrength !== undefined && Number.isFinite(grainStrength) && grainStrength > 0) {
    const g = Math.max(1, Math.min(15, Math.round(grainStrength)));
    parts.push(`noise=alls=${g}:allf=t+u`);
  }
  return [...parts, 'format=yuv420p'].join(',');
}

export async function stitchClips(options: StitchOptions): Promise<StitchResult> {
  options.signal?.throwIfAborted();
  if (!options.clips || options.clips.length === 0) {
    throw new Error('stitchClips requires at least one input clip');
  }

  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg) {
    throw new Error('ffmpeg binary not found; set FFMPEG_PATH or install ffmpeg');
  }

  const encode = (args: string[]) => runFfmpeg(ffmpeg, args, undefined, options.signal);
  const width = options.width ?? 1080;
  const height = options.height ?? 1920;
  const fps = options.fps ?? 24;
  const keepClipAudio = options.keepClipAudio ?? true;
  const transitions = options.clips.map((clip, i) =>
    i > 0 ? incomingTransition(clip.transitionIn) : undefined);
  const hasTransitions = transitions.some(Boolean);
  const fadeOutFilter = (i: number, seconds: number) => {
    if (i + 1 >= options.clips.length || !(options.smoothClipAudio || transitions[i + 1])) return '';
    const fade = Math.min(0.008, seconds / 4);
    return fade > 0 ? `afade=t=out:st=${(seconds - fade).toFixed(6)}:d=${fade.toFixed(6)}` : '';
  };
  const videoArgs = await videoEncoderArgs(ffmpeg, width, height, fps);
  const intermediateArgs = await intermediateVideoEncoderArgs(ffmpeg, width, height, fps);

  await mkdir(path.dirname(options.outputPath), { recursive: true });
  // Stage on the destination filesystem so publishing never copies a partial movie.
  const tempDir = await mkdtemp(path.join(path.dirname(options.outputPath), '.opentv-stitch-'));
  const stagedMovie = path.join(tempDir, 'final.mp4');
  const srtPath = path.join(tempDir, 'subtitles.srt');
  let keepBackup = false;

  try {
    const lutPath = options.lutPath && existsSync(options.lutPath) ? path.resolve(options.lutPath) : undefined;
    const normalizedPaths: string[] = [];
    let trimSeconds = 0;
    const hasSceneGroups = options.clips.some((c) => Boolean(c.sceneGroup?.trim()));
    const sceneRefByGroup = new Map<string, Awaited<ReturnType<typeof measureClipColorStats>>>();
    const colorMatchGlobalRef =
      options.autoColorMatch && !hasSceneGroups && options.clips.length > 1
        ? await measureClipColorStats(
            ffmpeg,
            path.resolve(options.clips[0]!.path),
            options.clips[0]!.trimStartSec,
            options.clips[0]!.trimEndSec,
            options.signal,
          )
        : null;
    const colorBalanceByIndex = new Map<number, string>();

    for (let i = 0; i < options.clips.length; i++) {
      options.signal?.throwIfAborted();
      options.onProgress?.(30 + Math.floor(45 * i / options.clips.length));
      let clip = options.clips[i];
      const absClipPath = path.resolve(clip.path);
      let activeColorRef: Awaited<ReturnType<typeof measureClipColorStats>> = null;
      let shouldMatchThisClip = false;
      if (options.autoColorMatch && options.clips.length > 1) {
        if (hasSceneGroups) {
          const groupKey = clip.sceneGroup?.trim() || '__default__';
          if (!sceneRefByGroup.has(groupKey)) {
            sceneRefByGroup.set(
              groupKey,
              await measureClipColorStats(ffmpeg, absClipPath, clip.trimStartSec, clip.trimEndSec, options.signal),
            );
          } else {
            activeColorRef = sceneRefByGroup.get(groupKey) ?? null;
            shouldMatchThisClip = true;
          }
        } else if (i > 0) {
          activeColorRef = colorMatchGlobalRef;
          shouldMatchThisClip = true;
        }
      }
      if (shouldMatchThisClip && activeColorRef && clip.brightness === undefined && clip.saturation === undefined) {
        const stats = await measureClipColorStats(
          ffmpeg,
          absClipPath,
          clip.trimStartSec,
          clip.trimEndSec,
          options.signal,
        );
        if (stats) {
          const bDelta = Math.max(-0.18, Math.min(0.18, (activeColorRef.yavg - stats.yavg) / 255));
          const sRatio =
            stats.satavg > 2 && activeColorRef.satavg > 2
              ? Math.max(0.75, Math.min(1.35, activeColorRef.satavg / stats.satavg))
              : 1;
          const rs = Math.max(-0.08, Math.min(0.08, ((activeColorRef.vavg - stats.vavg) / 128) * 0.5));
          const bs = Math.max(-0.08, Math.min(0.08, ((activeColorRef.uavg - stats.uavg) / 128) * 0.5));
          if (Math.abs(rs) > 0.008 || Math.abs(bs) > 0.008) {
            colorBalanceByIndex.set(i, `colorbalance=rm=${rs.toFixed(3)}:bm=${bs.toFixed(3)}`);
          }
          clip = {
            ...clip,
            brightness: Number(bDelta.toFixed(3)),
            saturation: Number(sRatio.toFixed(3)),
          };
        }
      }
      const ext = path.extname(absClipPath).toLowerCase();
      const isImage = IMAGE_EXTENSIONS.has(ext);
      const segPath = path.join(tempDir, `seg-${String(i).padStart(3, '0')}.mp4`);

      if (isImage) {
        const segDur = Math.max(0.5, clip.durationSec ?? 3);
        const imageVf = buildClipVideoFilter(clip, width, height, fps, 1, undefined, segDur, lutPath, options.grainStrength);
        await encode([
          '-y',
          '-loop',
          '1',
          '-t',
          String(segDur),
          '-i',
          absClipPath,
          '-f', 'lavfi', '-t', String(segDur),
          '-i',
          'anullsrc=channel_layout=stereo:sample_rate=44100',
          '-vf',
          imageVf,
          ...videoArgs,
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-ar',
          '44100',
          '-ac',
          '2',
          '-shortest',
          segPath,
        ]);
        normalizedPaths.push(segPath);
        continue;
      }

      const probe = options.sourceProbes?.get(absClipPath) ?? await probeMedia(absClipPath, options.signal);
      if (!probe.hasVideo) {
        throw new Error(`Input clip has no video stream: ${absClipPath}`);
      }

      const speed =
        clip.speed !== undefined && Number.isFinite(clip.speed)
          ? Math.max(0.5, Math.min(2.0, clip.speed))
          : 1;

      const hasTrimRange = clip.trimEndSec !== undefined && clip.trimEndSec > 0;
      const trimSourceDur = hasTrimRange
        ? Math.max(0.2, clip.trimEndSec! - (clip.trimStartSec ?? 0))
        : undefined;

      let effectiveSourcePath = absClipPath;
      let effectiveClipSpeed = speed;
      let effectiveTrimStart = clip.trimStartSec;
      let effectiveTrimSourceDur = trimSourceDur;
      let effectiveSourceProbe = probe;

      if (clip.speedSegments && clip.speedSegments.length > 0) {
        const segBaseDur =
          trimSourceDur ?? Math.max(0.2, (probe.videoDurationSec ?? probe.durationSec) - Math.max(0, clip.trimStartSec ?? 0));
        const speedSegs = normalizeSpeedSegments(segBaseDur, clip.speedSegments, speed);
        if (speedSegs.length > 1 || Math.abs(speedSegs[0]!.speed - speed) > 0.001) {
          const rampedPath = path.join(tempDir, `ramped-${String(i).padStart(3, '0')}.mp4`);
          const rArgs: string[] = ['-y'];
          if (clip.trimStartSec !== undefined && clip.trimStartSec > 0) {
            rArgs.push('-ss', String(clip.trimStartSec));
          }
          if (trimSourceDur !== undefined) {
            rArgs.push('-t', String(trimSourceDur));
          }
          rArgs.push('-i', absClipPath);
          const keepSegAudio = keepClipAudio && probe.hasAudio && clip.muted !== true;
          const rFilters: string[] = [];
          const vLabels: string[] = [];
          const aLabels: string[] = [];
          for (let s = 0; s < speedSegs.length; s++) {
            const sg = speedSegs[s]!;
            rFilters.push(
              `[0:v]trim=start=${sg.start.toFixed(4)}:end=${sg.end.toFixed(4)},setpts=(PTS-STARTPTS)/${sg.speed.toFixed(4)}[rv${s}]`,
            );
            vLabels.push(`[rv${s}]`);
            if (keepSegAudio) {
              const aSpeed =
                clip.preservePitch === false
                  ? `aresample=44100,asetrate=${Math.round(44100 * sg.speed)},aresample=44100`
                  : `atempo=${sg.speed.toFixed(4)}`;
              rFilters.push(
                `[0:a]atrim=start=${sg.start.toFixed(4)}:end=${sg.end.toFixed(4)},asetpts=PTS-STARTPTS,${aSpeed}[ra${s}]`,
              );
              aLabels.push(`[ra${s}]`);
            }
          }
          if (keepSegAudio) {
            const concatIn = speedSegs.map((_, s) => `${vLabels[s]}${aLabels[s]}`).join('');
            rFilters.push(`${concatIn}concat=n=${speedSegs.length}:v=1:a=1[rvout][raout]`);
            rArgs.push('-filter_complex', rFilters.join(';'), '-map', '[rvout]', '-map', '[raout]');
          } else {
            rFilters.push(`${vLabels.join('')}concat=n=${speedSegs.length}:v=1:a=0[rvout]`);
            rArgs.push('-filter_complex', rFilters.join(';'), '-map', '[rvout]');
          }
          rArgs.push(...intermediateArgs, '-pix_fmt', 'yuv420p');
          if (keepSegAudio) {
            rArgs.push('-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2');
          } else {
            rArgs.push('-an');
          }
          rArgs.push(rampedPath);
          await encode(rArgs);
          effectiveSourcePath = rampedPath;
          effectiveClipSpeed = 1;
          effectiveTrimStart = undefined;
          effectiveSourceProbe = await probeMedia(rampedPath, options.signal);
          effectiveTrimSourceDur = Math.max(0.2, effectiveSourceProbe.videoDurationSec ?? effectiveSourceProbe.durationSec);
        }
      }

      const args: string[] = ['-y'];
      if (effectiveTrimStart !== undefined && effectiveTrimStart > 0) {
        args.push('-ss', String(effectiveTrimStart));
      }
      if (effectiveTrimSourceDur !== undefined) {
        args.push('-t', String(effectiveTrimSourceDur));
      }
      args.push('-i', effectiveSourcePath);

      const requested = effectiveTrimSourceDur !== undefined ? effectiveTrimSourceDur / effectiveClipSpeed
        : clip.durationSec && clip.durationSec > 0 ? clip.durationSec : undefined;
      const useOriginalAudio = keepClipAudio && effectiveSourceProbe.hasAudio && clip.muted !== true;
      // A trim can keep sound past the last frame, which then stays on screen. Transitions cut at the picture.
      const end = effectiveTrimSourceDur !== undefined && useOriginalAudio && !hasTransitions ? effectiveSourceProbe.durationSec
        : (effectiveSourceProbe.videoDurationSec ?? effectiveSourceProbe.durationSec) + (effectiveSourceProbe.videoStartSec ?? 0);
      const available = end - Math.max(0, effectiveTrimStart ?? 0);
      let seconds = Math.min(Math.max(0, available) / effectiveClipSpeed, requested ?? Infinity);
      let frames: number | undefined;
      if (effectiveTrimSourceDur !== undefined && seconds > 0) {
        // Round cumulative cuts so fractional frames carry over to later trims.
        const startFrame = Math.round(trimSeconds * fps);
        trimSeconds += seconds;
        frames = Math.max(1, Math.round(trimSeconds * fps) - startFrame);
        seconds = frames / fps;
      }
      const freezeEndSec =
        clip.freezeEndSec !== undefined && Number.isFinite(clip.freezeEndSec)
          ? Math.max(0, Math.min(10, clip.freezeEndSec))
          : 0;
      const effectiveTotalSec = seconds + freezeEndSec;
      const effectiveClipDur = Number.isFinite(seconds) && seconds > 0
        ? seconds
        : Math.max(0.2, (effectiveSourceProbe.durationSec || 5) / effectiveClipSpeed);
      const wbFilter = colorBalanceByIndex.get(i);
      const vfRaw = buildClipVideoFilter(clip, width, height, fps, effectiveClipSpeed, frames, effectiveClipDur, lutPath, options.grainStrength);
      const vf = wbFilter ? vfRaw.replace(',format=yuv420p', `,${wbFilter},format=yuv420p`) : vfRaw;
      if (!useOriginalAudio) {
        const silentDur = frames ? effectiveTotalSec : Math.max(0.5, (requested ?? (effectiveSourceProbe.durationSec || 5) / effectiveClipSpeed) + freezeEndSec);
        args.push('-f', 'lavfi', '-t', String(silentDur), '-i', 'anullsrc=channel_layout=stereo:sample_rate=44100');
      }

      if (effectiveTrimSourceDur === undefined && requested !== undefined) args.push('-t', String(requested));

      args.push('-vf', vf);

      if (useOriginalAudio) {
        // Fill a late start with silence, or the padding below would run past the cut.
        const afParts = ['aresample=async=1:first_pts=0'];
        appendAudioPolishFilters(afParts, {
          highpassHz: clip.highpassHz,
          denoise: clip.denoise,
          vocalEq: clip.vocalEq,
          muteRanges: clip.muteRanges,
        });
        if (effectiveClipSpeed !== 1) {
          if (clip.preservePitch === false) {
            afParts.push(`aresample=44100,asetrate=${Math.round(44100 * effectiveClipSpeed)},aresample=44100`);
          } else {
            afParts.push(`atempo=${effectiveClipSpeed.toFixed(4)}`);
          }
        }
        const clipVol = clip.volume ?? 1;
        if (clipVol !== 1) {
          afParts.push(`volume=${Math.max(0, clipVol)}`);
        }
        const crossfadeSec =
          !hasTransitions && options.audioCrossfadeSec !== undefined && Number.isFinite(options.audioCrossfadeSec)
            ? Math.max(0, Math.min(1.5, options.audioCrossfadeSec))
            : 0;
        if (i > 0 && (crossfadeSec > 0.01 || options.smoothClipAudio || transitions[i])) {
          const fade = crossfadeSec > 0.01
            ? Math.min(crossfadeSec, seconds / 3)
            : Math.min(0.008, seconds / 4);
          if (fade > 0) afParts.push(`afade=t=in:d=${fade.toFixed(6)}`);
        }
        // Transition exports measure the actual cut after frame-rate conversion.
        const fadeOut = hasTransitions
          ? ''
          : crossfadeSec > 0.01 && i + 1 < options.clips.length
            ? `afade=t=out:st=${Math.max(0, effectiveTotalSec - Math.min(crossfadeSec, effectiveTotalSec / 3)).toFixed(6)}:d=${Math.min(crossfadeSec, effectiveTotalSec / 3).toFixed(6)}`
            : fadeOutFilter(i, effectiveTotalSec);
        if (fadeOut) afParts.push(fadeOut);
        // Sound that ends before its picture would pull later clips' sound forward across transitions.
        afParts.push(`apad=whole_dur=${effectiveTotalSec.toFixed(6)}`);
        if (frames) afParts.push(`atrim=duration=${effectiveTotalSec.toFixed(6)}`);
        args.push('-af', afParts.join(','));
        args.push('-map', '0:v:0', '-map', '0:a:0');
      } else {
        args.push('-map', '0:v:0', '-map', '1:a:0');
        // -shortest can drop the last frame even when silence matches the frame count.
        if (!frames && freezeEndSec <= 0.01) args.push('-shortest');
      }

      args.push(...intermediateArgs, '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2', segPath);

      await encode(args);
      normalizedPaths.push(segPath);
    }

    options.onProgress?.(75);

    const stitchedVideoPath = path.join(tempDir, 'stitched-video.mp4');
    let xfadeSucceeded = false;

    if (hasTransitions) {
  try {
        const xfadeArgs = ['-y'];
        const filterSteps: string[] = [];
        const videos: string[] = [];
        const audios: string[] = [];
        const durations: number[] = [];
        for (const file of normalizedPaths) {
          xfadeArgs.push('-i', file);
          const probe = await probeMedia(file, options.signal);
          durations.push(probe.videoDurationSec ?? probe.durationSec);
        }
        const cuts = transitions.map((type, i) =>
          type ? transitionDurationSec(durations[i - 1], durations[i], options.clips[i].transitionDurationSec) : 0);
        for (const [i, seconds] of durations.entries()) {
          let video = `[${i}:v]`;
          // Only the outgoing frame overlaps the next clip, just as in the preview.
          if (cuts[i + 1]) {
            const lastFrame = Math.max(0, Math.round(seconds * fps) - 1);
            filterSteps.push(`${video}split[base${i}][tail${i}]`);
            filterSteps.push(`[tail${i}]trim=start_frame=${lastFrame},setpts=PTS-STARTPTS[still${i}]`);
            video = `[base${i}]`;
          }
          const type = transitions[i];
          const duration = cuts[i];
          if (duration) {
            const effect = type === 'fade' ? 'fadeblack' : type === 'dissolve' ? 'fade' : type;
            // Restore the rate lost by setpts before tpad and match both xfade time bases.
            filterSteps.push(`[still${i - 1}]fps=${fps},tpad=stop_mode=clone:stop=${Math.ceil(duration * fps)}[hold${i}]`);
            filterSteps.push(`${video}fps=${fps}[incoming${i}]`);
            filterSteps.push(`[hold${i}][incoming${i}]xfade=transition=${effect}:duration=${duration.toFixed(6)}:offset=0[v${i}]`);
            video = `[v${i}]`;
          }
          videos.push(video);
          // AAC padding must not accumulate across cuts or move a later clip's sound.
          const fadeOut = fadeOutFilter(i, seconds);
          filterSteps.push(`[${i}:a]apad,atrim=duration=${seconds.toFixed(6)},asetpts=PTS-STARTPTS${fadeOut ? ',' + fadeOut : ''}[a${i}]`);
          audios.push(`[a${i}]`);
        }
        filterSteps.push(`${videos.join('')}concat=n=${videos.length}:v=1:a=0[vout]`);
        filterSteps.push(`${audios.join('')}concat=n=${audios.length}:v=0:a=1[aout]`);

        xfadeArgs.push(
          '-filter_complex',
          filterSteps.join(';'),
          '-map',
          '[vout]',
          '-map',
          '[aout]',
          ...videoArgs,
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-ar',
          '44100',
          '-ac',
          '2',
          '-movflags',
          '+faststart',
          stitchedVideoPath,
        );
        await encode(xfadeArgs);
        xfadeSucceeded = true;
      } catch {
        options.signal?.throwIfAborted();
        xfadeSucceeded = false;
      }
    }

    if (!xfadeSucceeded) {
      const concatListPath = path.join(tempDir, 'concat.txt');
      const concatContent = normalizedPaths
        .map((p) => `file '${p.replace(/'/g, "'\\''")}'`)
        .join('\n');
      await writeFile(concatListPath, concatContent, 'utf8');

      await encode([
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatListPath,
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        stitchedVideoPath,
      ]);
    }

    const audioTracks = (options.audioTracks ?? []).filter(
      (a) => a.muted !== true && existsSync(a.path),
    );
    const hasExtraAudio = audioTracks.length > 0;
    const requestedSrt =
      options.subtitlesSrt?.trim() ||
      (options.subtitles?.length ? buildSrtFromCues(options.subtitles) : '');
    const stitchedProbe = requestedSrt || hasExtraAudio
      ? await probeMedia(stitchedVideoPath, options.signal)
      : undefined;
    const resolvedSrt = requestedSrt && stitchedProbe
      ? limitSrtToVideo(requestedSrt, stitchedProbe.videoDurationSec ?? stitchedProbe.durationSec)
      : '';

    let currentVideoPath = stitchedVideoPath;
    let savedSrtPath: string | undefined;

    if (hasExtraAudio) {
      const mixedPath = path.join(tempDir, 'mixed.mp4');
      const endTrimSec = stitchedProbe?.videoDurationSec ?? stitchedProbe?.durationSec ?? 5;
      const totalVideoDur = Math.max(1, endTrimSec);

      const mixArgs: string[] = ['-y', '-i', stitchedVideoPath];
      const filterParts: string[] = [];
      const voLabels: string[] = [];
      const bgmLabels: string[] = [];
      const sfxLabels: string[] = [];

      for (let idx = 0; idx < audioTracks.length; idx++) {
        const track = audioTracks[idx];
        const absTrackPath = path.resolve(track.path);
        const inputIndex = idx + 1;
        if (track.loop) {
          mixArgs.push('-stream_loop', '-1');
        }
        mixArgs.push('-i', absTrackPath);

        const defaultVol = track.role === 'bgm' ? 0.25 : 1.0;
        const vol = track.volume ?? defaultVol;
        const delayMs = Math.max(0, Math.round((track.startSec ?? 0) * 1000));
        const label = `[a${inputIndex}]`;

        const trackSpeed =
          track.speed !== undefined && Number.isFinite(track.speed)
            ? Math.max(0.5, Math.min(2.0, track.speed))
            : 1;
        let effectiveTrimStart =
          track.trimStartSec !== undefined && track.trimStartSec > 0 ? track.trimStartSec : undefined;
        // atrim executes BEFORE atempo, so source trim duration must be in raw source seconds:
        // prefer trimEndSec - trimStartSec; otherwise treat durationSec as timeline duration and scale by speed.
        let effectiveTrimDur =
          track.trimEndSec !== undefined && track.trimEndSec > (effectiveTrimStart ?? 0)
            ? Math.max(0.1, track.trimEndSec - (effectiveTrimStart ?? 0))
            : track.durationSec !== undefined && track.durationSec > 0
              ? track.durationSec * trackSpeed
              : undefined;
        if (track.autoTrimSilence && effectiveTrimStart === undefined && effectiveTrimDur === undefined) {
          const active = await detectAudioActiveRange(absTrackPath, { signal: options.signal });
          if (active.trimmed) {
            effectiveTrimStart = active.startSec > 0 ? active.startSec : undefined;
            effectiveTrimDur = Math.max(0.2, active.endSec - active.startSec);
          }
        }

        const chain: string[] = [
          'aformat=sample_rates=44100:channel_layouts=stereo',
        ];
        if (effectiveTrimStart !== undefined || effectiveTrimDur !== undefined) {
          const trimArgs: string[] = [];
          if (effectiveTrimStart !== undefined) trimArgs.push(`start=${effectiveTrimStart}`);
          if (effectiveTrimDur !== undefined) trimArgs.push(`duration=${effectiveTrimDur}`);
          chain.push(`atrim=${trimArgs.join(':')},asetpts=PTS-STARTPTS`);
        }
        appendAudioPolishFilters(chain, {
          highpassHz: track.highpassHz,
          denoise: track.denoise,
          vocalEq: track.vocalEq,
          muteRanges: track.muteRanges,
        });
        if (trackSpeed !== 1) {
          if (track.preservePitch === false) {
            chain.push(`asetrate=${Math.round(44100 * trackSpeed)},aresample=44100`);
          } else {
            chain.push(`atempo=${trackSpeed.toFixed(4)}`);
          }
        }
        const fadeInSec =
          track.fadeInSec !== undefined && Number.isFinite(track.fadeInSec)
            ? Math.max(0, Math.min(10, track.fadeInSec))
            : 0;
        const fadeOutSec =
          track.fadeOutSec !== undefined && Number.isFinite(track.fadeOutSec)
            ? Math.max(0, Math.min(10, track.fadeOutSec))
            : 0;
        let trackOutDur: number | undefined;
        if (track.loop) {
          chain.push(`atrim=0:${totalVideoDur.toFixed(4)},asetpts=PTS-STARTPTS`);
          trackOutDur = totalVideoDur;
        } else if (effectiveTrimDur !== undefined) {
          trackOutDur = effectiveTrimDur / trackSpeed;
        } else if (fadeOutSec > 0) {
          const tp = await probeMedia(absTrackPath, options.signal);
          if (tp.durationSec > 0) {
            trackOutDur = Math.max(0, tp.durationSec - (effectiveTrimStart ?? 0)) / trackSpeed;
          }
        }
        if (fadeInSec > 0) {
          const safeIn = trackOutDur !== undefined ? Math.min(fadeInSec, trackOutDur / 2) : fadeInSec;
          if (safeIn > 0.005) {
            chain.push(`afade=t=in:st=0:d=${safeIn.toFixed(4)}`);
          }
        }
        if (fadeOutSec > 0 && trackOutDur !== undefined && trackOutDur > 0.05) {
          const safeOut = Math.min(fadeOutSec, trackOutDur / 2);
          if (safeOut > 0.005) {
            chain.push(`afade=t=out:st=${Math.max(0, trackOutDur - safeOut).toFixed(4)}:d=${safeOut.toFixed(4)}`);
          }
        }
        if (track.volumeKeyframes && track.volumeKeyframes.length > 0) {
          chain.push(`volume='${buildVolumeKeyframeExpr(track.volumeKeyframes)}':eval=frame`);
        } else {
          chain.push(`volume=${vol}`);
        }
        if (delayMs > 0) {
          chain.push(`adelay=${delayMs}|${delayMs}`);
        }
        filterParts.push(`[${inputIndex}:a]${chain.join(',')}${label}`);
        if (track.role === 'bgm') {
          bgmLabels.push(label);
        } else if (track.role === 'sfx') {
          sfxLabels.push(label);
        } else {
          voLabels.push(label);
        }
      }

      const audioInputsForMix: string[] = ['[0:a]'];
      if (options.duckBgm && bgmLabels.length > 0 && voLabels.length > 0) {
        if (voLabels.length === 1) {
          filterParts.push(`${voLabels[0]}asplit=2[vo_mix][vo_sc]`);
        } else {
          filterParts.push(
            `${voLabels.join('')}amix=inputs=${voLabels.length}:duration=longest:dropout_transition=0:normalize=0,asplit=2[vo_mix][vo_sc]`,
          );
        }
        // Pad the sidechain trigger to video length so BGM continues after the final VO ends.
        filterParts.push(`[vo_sc]apad=whole_dur=${totalVideoDur.toFixed(4)},atrim=end=${totalVideoDur.toFixed(4)}[vo_sc_pad]`);
        if (bgmLabels.length === 1) {
          filterParts.push(`${bgmLabels[0]}anull[bgm_bus]`);
        } else {
          filterParts.push(
            `${bgmLabels.join('')}amix=inputs=${bgmLabels.length}:duration=longest:dropout_transition=0:normalize=0[bgm_bus]`,
          );
        }
        const dOpt = options.duckOptions;
        const dThreshold = dOpt?.threshold !== undefined && Number.isFinite(dOpt.threshold)
          ? Math.max(0.001, Math.min(0.5, dOpt.threshold))
          : 0.03;
        const dRatio = dOpt?.ratio !== undefined && Number.isFinite(dOpt.ratio)
          ? Math.max(1, Math.min(20, dOpt.ratio))
          : 6;
        const dAttack = dOpt?.attackMs !== undefined && Number.isFinite(dOpt.attackMs)
          ? Math.max(1, Math.min(2000, dOpt.attackMs))
          : 40;
        const dRelease = dOpt?.releaseMs !== undefined && Number.isFinite(dOpt.releaseMs)
          ? Math.max(1, Math.min(5000, dOpt.releaseMs))
          : 350;
        const dMakeup = dOpt?.makeup !== undefined && Number.isFinite(dOpt.makeup)
          ? Math.max(1, Math.min(10, dOpt.makeup))
          : 1;
        filterParts.push(
          `[bgm_bus][vo_sc_pad]sidechaincompress=threshold=${dThreshold}:ratio=${dRatio}:attack=${dAttack}:release=${dRelease}:makeup=${dMakeup}[bgm_ducked]`,
        );
        audioInputsForMix.push('[vo_mix]', '[bgm_ducked]', ...sfxLabels);
      } else {
        audioInputsForMix.push(...voLabels, ...bgmLabels, ...sfxLabels);
      }

      // End the sound with the picture here. An output limit such as -shortest also drops copied video frames.
      const postMix = options.loudnorm
        ? `,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=44100,atrim=end=${endTrimSec}`
        : `,atrim=end=${endTrimSec}`;
      filterParts.push(
        `${audioInputsForMix.join('')}amix=inputs=${audioInputsForMix.length}:duration=first:dropout_transition=2:normalize=0${postMix}[aout]`,
      );

      mixArgs.push(
        '-filter_complex',
        filterParts.join(';'),
        '-map',
        '0:v:0',
        '-map',
        '[aout]',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        '44100',
        '-ac',
        '2',
        '-movflags',
        '+faststart',
        mixedPath,
      );

      await encode(mixArgs);
      currentVideoPath = mixedPath;
    } else if (options.loudnorm) {
      const normProbe = await probeMedia(currentVideoPath, options.signal);
      if (normProbe.hasAudio) {
        const endTrimSec = normProbe.videoDurationSec ?? normProbe.durationSec;
        const normPath = path.join(tempDir, 'loudnorm.mp4');
        await encode([
          '-y',
          '-i', currentVideoPath,
          '-af', `loudnorm=I=-14:TP=-1.5:LRA=11,aresample=44100,atrim=end=${endTrimSec}`,
          '-map', '0:v:0',
          '-map', '0:a:0',
          '-c:v', 'copy',
          '-c:a', 'aac',
          '-b:a', '192k',
          '-ar', '44100',
          '-ac', '2',
          '-movflags', '+faststart',
          normPath,
        ]);
        currentVideoPath = normPath;
      }
    }

    const activeOverlays = (options.overlays ?? []).filter(
      (o) => existsSync(o.path) && (o.durationSec === undefined || o.durationSec > 0),
    );
    if (activeOverlays.length > 0) {
      const ovProbe = await probeMedia(currentVideoPath, options.signal);
      const totalDur = Math.max(0.5, ovProbe.videoDurationSec ?? ovProbe.durationSec ?? 5);
      const ovArgs: string[] = ['-y', '-i', currentVideoPath];
      const ovFilters: string[] = [];
      let prevVideo = '0:v';

      for (let i = 0; i < activeOverlays.length; i++) {
        const ov = activeOverlays[i];
        const absOv = path.resolve(ov.path);
        const ext = path.extname(absOv).toLowerCase();
        const isImg = IMAGE_EXTENSIONS.has(ext);
        const startSec = Math.max(0, Math.min(totalDur, ov.startSec ?? 0));
        const durSec = Math.max(0.1, Math.min(totalDur - startSec, ov.durationSec ?? totalDur - startSec));
        const endSec = startSec + durSec;
        const scaleFrac =
          ov.scale !== undefined && Number.isFinite(ov.scale)
            ? Math.max(0.05, Math.min(1, ov.scale))
            : 0.25;
        const targetW = ensureEvenDimension(Math.max(16, Math.round(width * scaleFrac)));
        const opacity =
          ov.opacity !== undefined && Number.isFinite(ov.opacity)
            ? Math.max(0, Math.min(1, ov.opacity))
            : 1;
        const ox =
          ov.x !== undefined && Number.isFinite(ov.x)
            ? Math.max(0, Math.min(1, ov.x))
            : 0.5;
        const oy =
          ov.y !== undefined && Number.isFinite(ov.y)
            ? Math.max(0, Math.min(1, ov.y))
            : 0.5;
        const inputIdx = i + 1;
        if (isImg) {
          ovArgs.push('-loop', '1', '-t', durSec.toFixed(4), '-i', absOv);
        } else {
          ovArgs.push('-i', absOv);
        }
        const ovLabel = `ov${i}`;
        const outLabel = `vov${i}`;
        const ovFadeIn =
          ov.fadeInSec !== undefined && Number.isFinite(ov.fadeInSec)
            ? Math.max(0, Math.min(durSec / 2, ov.fadeInSec))
            : 0;
        const ovFadeOut =
          ov.fadeOutSec !== undefined && Number.isFinite(ov.fadeOutSec)
            ? Math.max(0, Math.min(durSec / 2, ov.fadeOutSec))
            : 0;
        const ovChain = [
          `scale=${targetW}:-2`,
          'format=rgba',
          `colorchannelmixer=aa=${opacity.toFixed(3)}`,
          `setpts=PTS-STARTPTS+${startSec.toFixed(4)}/TB`,
        ];
        if (ovFadeIn > 0.01) {
          ovChain.push(`fade=t=in:st=${startSec.toFixed(4)}:d=${ovFadeIn.toFixed(4)}:alpha=1`);
        }
        if (ovFadeOut > 0.01) {
          ovChain.push(`fade=t=out:st=${Math.max(startSec, endSec - ovFadeOut).toFixed(4)}:d=${ovFadeOut.toFixed(4)}:alpha=1`);
        }
        ovFilters.push(`[${inputIdx}:v]${ovChain.join(',')}[${ovLabel}]`);
        const baseX = `(W-w)*${ox.toFixed(4)}`;
        const baseY = `(H-h)*${oy.toFixed(4)}`;
        const slideDur = Math.min(durSec, ovFadeIn > 0.05 ? ovFadeIn : 0.35);
        const slideEase = `(1-pow(1-min(1,max(0,(t-${startSec.toFixed(4)})/${Math.max(0.05, slideDur).toFixed(4)})),2))`;
        let xExpr = baseX;
        let yExpr = baseY;
        if (ov.slideFrom === 'left') xExpr = `-w+(${baseX}+w)*${slideEase}`;
        else if (ov.slideFrom === 'right') xExpr = `W+(${baseX}-W)*${slideEase}`;
        else if (ov.slideFrom === 'top') yExpr = `-h+(${baseY}+h)*${slideEase}`;
        else if (ov.slideFrom === 'bottom') yExpr = `H+(${baseY}-H)*${slideEase}`;
        ovFilters.push(
          `[${prevVideo}][${ovLabel}]overlay=x='${xExpr}':y='${yExpr}':enable='between(t,${startSec.toFixed(4)},${endSec.toFixed(4)})':eof_action=pass[${outLabel}]`,
        );
        prevVideo = outLabel;
      }

      const hasBurnAfter = Boolean(resolvedSrt && options.burnSubtitles);
      const hasRangeAfter = options.rangeStartSec !== undefined || options.rangeEndSec !== undefined;
      const ovPath = path.join(tempDir, 'overlaid.mp4');
      ovArgs.push(
        '-filter_complex', ovFilters.join(';'),
        '-map', `[${prevVideo}]`,
        '-map', '0:a?',
        ...(hasBurnAfter || hasRangeAfter ? intermediateArgs : videoArgs),
        '-pix_fmt', 'yuv420p',
        '-c:a', 'copy',
        '-movflags', '+faststart',
        ovPath,
      );
      await encode(ovArgs);
      currentVideoPath = ovPath;
    }

    options.signal?.throwIfAborted();
    options.onProgress?.(85);
    if (resolvedSrt) {
      await writeFile(srtPath, resolvedSrt, 'utf8');
      const sidecarSrtPath = options.outputPath.replace(/\.mp4$/i, '.srt');
      if (sidecarSrtPath !== options.outputPath) {
        savedSrtPath = sidecarSrtPath;
      }
      const subPath = path.join(tempDir, 'subtitled.mp4');
      if (options.burnSubtitles) {
        const hasRangeAfter = options.rangeStartSec !== undefined || options.rangeEndSec !== undefined;
        await burnSubtitleVideo(
          ffmpeg,
          tempDir,
          currentVideoPath,
          subPath,
          resolvedSrt,
          width,
          height,
          hasRangeAfter ? intermediateArgs : videoArgs,
          options.signal,
          options.subtitlesSrt?.trim() ? undefined : options.subtitles,
          options.subtitleSafeZone,
        );
        currentVideoPath = subPath;
      } else {
  try {
          await encode([
            '-y',
            '-i',
            currentVideoPath,
            '-i',
            srtPath,
            '-map',
            '0:v:0',
            '-map',
            '0:a:0',
            '-map',
            '1:0',
            '-c:v',
            'copy',
            '-c:a',
            'copy',
            '-c:s',
            'mov_text',
            '-metadata:s:s:0',
            `language=${resolveSubtitleLanguageTag(options.subtitleLanguage)}`,
            '-movflags',
            '+faststart',
            subPath,
          ]);
          currentVideoPath = subPath;
        } catch {
          options.signal?.throwIfAborted();
          // Fallback silently to non-subtitled MP4 if mov_text muxing fails
        }
      }
    }

    if (options.rangeStartSec !== undefined || options.rangeEndSec !== undefined) {
      const fullProbe = await probeMedia(currentVideoPath, options.signal);
      const maxDur = Math.max(0.1, fullProbe.videoDurationSec ?? fullProbe.durationSec ?? 0.1);
      const rStart = Math.max(0, Math.min(maxDur - 0.1, options.rangeStartSec ?? 0));
      const rEnd = Math.max(rStart + 0.1, Math.min(maxDur, options.rangeEndSec ?? maxDur));
      const rDur = rEnd - rStart;
      const rangePath = path.join(tempDir, 'range.mp4');
      await encode([
        '-y',
        '-ss', rStart.toFixed(4),
        '-i', currentVideoPath,
        '-t', rDur.toFixed(4),
        ...videoArgs,
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-b:a', '192k',
        '-ar', '44100',
        '-ac', '2',
        '-movflags', '+faststart',
        rangePath,
      ]);
      currentVideoPath = rangePath;
    }

    // Commit the final output without interrupting the destination write.
    options.signal?.throwIfAborted();
    options.onProgress?.(95);
    await encode([
      '-y',
      '-i',
      currentVideoPath,
      '-map',
      '0',
      '-c',
      'copy',
      ...await sidecarMetadata(savedSrtPath ? srtPath : undefined),
      stagedMovie,
    ]);

    const finalProbe = await probeMedia(stagedMovie, options.signal);
    const publication = await publishStitch(stagedMovie, options.outputPath, savedSrtPath ? srtPath : undefined, ffprobe, options.signal, ffmpeg, size => { finalProbe.sizeBytes = size; });
    keepBackup = publication === 'keep-staging';
    return {
      outputPath: options.outputPath,
      ...(savedSrtPath ? { srtPath: savedSrtPath } : {}),
      durationSec: finalProbe.durationSec,
      width: finalProbe.width || width,
      height: finalProbe.height || height,
      sizeBytes: finalProbe.sizeBytes ?? 0,
      hasAudio: finalProbe.hasAudio,
    };
  } catch (error) {
    keepBackup = error instanceof SubtitleRestoreError;
    throw error;
  } finally {
    if (!keepBackup) await rm(tempDir, { recursive: true, force: true });
  }
}

export async function computeEffectiveClipDuration(
  clip: StitchClipInput,
  signal?: AbortSignal,
): Promise<number> {
  const clipSpeed =
    clip.speed !== undefined && Number.isFinite(clip.speed)
      ? Math.max(0.5, Math.min(2.0, clip.speed))
      : 1;
  const freezeEndSec =
    clip.freezeEndSec !== undefined && Number.isFinite(clip.freezeEndSec)
      ? Math.max(0, Math.min(10, clip.freezeEndSec))
      : 0;
  let sourceSpan: number | undefined;
  if (clip.trimStartSec !== undefined && clip.trimEndSec !== undefined) {
    sourceSpan = Math.max(0.2, clip.trimEndSec - clip.trimStartSec);
  } else if (clip.speedSegments && clip.speedSegments.length > 0) {
    try {
      const probe = await probeMedia(clip.path, signal);
      sourceSpan = Math.max(0.2, (probe.videoDurationSec ?? probe.durationSec ?? 5) - Math.max(0, clip.trimStartSec ?? 0));
    } catch {
      sourceSpan = clip.durationSec && clip.durationSec > 0 ? clip.durationSec * clipSpeed : 5;
    }
  }
  if (clip.speedSegments && clip.speedSegments.length > 0 && sourceSpan !== undefined) {
    const segs = normalizeSpeedSegments(sourceSpan, clip.speedSegments, clipSpeed);
    const rampedDur = segs.reduce((sum, s) => sum + (s.end - s.start) / s.speed, 0);
    return Math.max(0.2, rampedDur) + freezeEndSec;
  }
  if (sourceSpan !== undefined) {
    return sourceSpan / clipSpeed + freezeEndSec;
  }
  if (clip.durationSec && clip.durationSec > 0) {
    return clip.durationSec + freezeEndSec;
  }
  const ext = path.extname(clip.path).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) {
    return 3 + freezeEndSec;
  }
  try {
    const probe = await probeMedia(clip.path, signal);
    const rawDur = probe.durationSec > 0 ? probe.durationSec : 5;
    return Math.max(0.2, rawDur - Math.max(0, clip.trimStartSec ?? 0)) / clipSpeed + freezeEndSec;
  } catch {
    return 5 / clipSpeed + freezeEndSec;
  }
}

export async function alignSequentialAudioTracks(
  clips: StitchClipInput[],
  tracks: StitchAudioInput[],
  signal?: AbortSignal,
): Promise<StitchAudioInput[]> {
  if (tracks.length === 0) return [];

  const clipStartTimes: number[] = [];
  let cursor = 0;
  for (const clip of clips) {
    signal?.throwIfAborted();
    clipStartTimes.push(Number(cursor.toFixed(3)));
    cursor += await computeEffectiveClipDuration(clip, signal);
  }

  let voiceoverIdx = 0;
  let nextVoiceoverSec = 0;
  let sfxIdx = 0;
  const aligned: StitchAudioInput[] = [];

  for (const track of tracks) {
    signal?.throwIfAborted();
    if (track.startSec !== undefined) {
      aligned.push(track);
      continue;
    }

    if (track.role === 'bgm') {
      aligned.push({
        ...track,
        startSec: 0,
        volume: track.volume ?? 0.25,
        loop: track.loop ?? true,
      });
      continue;
    }

    if (track.role === 'sfx') {
      const mappedStart =
        track.clipIndex !== undefined ? clipStartTimes[track.clipIndex] : undefined;
      const startSec = mappedStart ?? clipStartTimes[sfxIdx] ?? nextVoiceoverSec;
      sfxIdx = track.clipIndex !== undefined ? Math.max(sfxIdx, track.clipIndex + 1) : sfxIdx + 1;
      aligned.push({
        ...track,
        startSec: Number(startSec.toFixed(3)),
        volume: track.volume ?? 0.8,
      });
      continue;
    }

    const mappedStart =
      track.clipIndex !== undefined ? clipStartTimes[track.clipIndex] : undefined;
    const slotStart = mappedStart ?? clipStartTimes[voiceoverIdx] ?? nextVoiceoverSec;
    const startSec = Math.max(nextVoiceoverSec, slotStart);
    const trackSpeed =
      track.speed !== undefined && Number.isFinite(track.speed)
        ? Math.max(0.5, Math.min(2.0, track.speed))
        : 1;
    let rawAudioDur = 3;
    if (track.trimEndSec !== undefined && track.trimEndSec > (track.trimStartSec ?? 0)) {
      rawAudioDur = track.trimEndSec - (track.trimStartSec ?? 0);
    } else if (track.durationSec !== undefined && track.durationSec > 0) {
      rawAudioDur = track.durationSec;
    } else {
  try {
        const probe = await probeMedia(track.path, signal);
        if (probe.durationSec > 0) {
          rawAudioDur = Math.max(0.2, probe.durationSec - Math.max(0, track.trimStartSec ?? 0));
        }
      } catch {
        // Keep default duration fallback
      }
    }
    const audioDur = rawAudioDur / trackSpeed;
    nextVoiceoverSec = startSec + Math.max(0.5, audioDur);
    voiceoverIdx =
      track.clipIndex !== undefined ? Math.max(voiceoverIdx, track.clipIndex + 1) : voiceoverIdx + 1;

    aligned.push({
      ...track,
      startSec: Number(startSec.toFixed(3)),
      volume: track.volume ?? 1.0,
    });
  }

  return aligned;
}

function ensureEvenDimension(n: number): number {
  const rounded = Math.max(2, Math.round(n));
  return rounded % 2 === 0 ? rounded : rounded + 1;
}

function padShotIndex(idx: number): string {
  return String(idx + 1).padStart(2, '0');
}

export interface DetectedRemakeShot {
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface DetectRemakeShotsResult {
  aspectRatio: '9:16' | '16:9' | '1:1';
  width: number;
  height: number;
  durationSec: number;
  hasAudio: boolean;
  shots: DetectedRemakeShot[];
  /** Scene-change estimates, before synthetic splits and the shot cap. */
  sceneCutsSec: number[];
}

// Reject playlists, concat scripts and network protocols before any untrusted
// file is passed to a decoder. FFprobe sniffs contents independently of the suffix.
export const remakeFormats = {
  image: 'png_pipe,jpeg_pipe,webp_pipe',
  video: 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
  audio: 'mp3,wav,ogg,aac,flac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
};

export async function probeRemakeInput(file: string, kind: keyof typeof remakeFormats) {
  const probe = await probeMedia(file, undefined, remakeFormats[kind]);
  if (kind === 'audio' ? !probe.hasAudio : !probe.hasVideo || !probe.width || !probe.height ||
      probe.width * probe.height > 50_000_000) throw new Error('Invalid media stream');
  if (kind !== 'image' && probe.durationSec <= 0) throw new Error('Invalid media duration');
  return probe;
}

export async function convertRemakePortrait(input: string, output: string) {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('FFmpeg unavailable');
  await probeRemakeInput(input, 'image');
  const demuxer = await stillImageDemuxer(input);
  await writePortrait(input, output, demuxer, (file, staged) => execFileAsync(ffmpeg, [
    '-v', 'level+error', '-xerror', '-abort_on', 'empty_output_stream', '-err_detect', 'explode',
    '-protocol_whitelist', 'file', '-format_whitelist', remakeFormats.image,
    ...(demuxer ? ['-f', demuxer] : []),
    '-i', file, '-frames:v', '1', staged,
  ], { timeout: 300_000, maxBuffer: 16 * 1024 * 1024 }));
}

export async function trimRemakeSource(input: string, output: string, start: number, duration: number) {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('FFmpeg unavailable');
  const probe = await probeRemakeInput(input, 'video');
  await runFfmpeg(ffmpeg, [
    '-y', '-ss', String(start), '-i', input, '-t', String(duration), '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    ...await videoEncoderArgs(ffmpeg, probe.width, probe.height, 24),
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', output,
  ]);
}

export async function detectRemakeShots(
  videoPath: string,
  opts?: { maxDurationSec?: number; maxShots?: number },
): Promise<DetectRemakeShotsResult> {
  const absVideo = path.resolve(videoPath);
  const probe = await probeMedia(absVideo);
  if (!probe.hasVideo) {
    throw new Error(`Input file has no video stream: ${absVideo}`);
  }

  const maxDurationSec = Math.max(0.5, Math.min(300, opts?.maxDurationSec ?? 180));
  const maxShots = Math.max(1, Math.min(60, Math.floor(opts?.maxShots ?? 30)));
  const effectiveDur = Number(Math.min(probe.durationSec, maxDurationSec).toFixed(3));
  if (effectiveDur < 0.5) throw new Error('Reference video too short');

  const width = probe.width || 720;
  const height = probe.height || 1280;
  const aspectRatio: '9:16' | '16:9' | '1:1' =
    height > width * 1.15 ? '9:16' : width > height * 1.15 ? '16:9' : '1:1';

  const { ffmpeg } = await resolveMediaBinaries();
  const cutPoints: number[] = [];

  if (ffmpeg) {
  try {
      const { stderr } = await execFileAsync(
        ffmpeg,
        [
          '-hide_banner',
          '-t',
          String(effectiveDur),
          '-i',
          absVideo,
          '-vf',
          "scale=320:-2,select='gt(scene,0.32)',showinfo",
          '-f',
          'null',
          '-',
        ],
        { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
      );
      const regex = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(stderr)) !== null) {
        const ts = Number.parseFloat(match[1]);
        if (Number.isFinite(ts) && ts >= 1.2 && ts <= effectiveDur - 1.2) {
          cutPoints.push(Number(ts.toFixed(3)));
        }
      }
    } catch {
      // Fall through cleanly to even-interval split if scene detection errors.
    }
  }

  cutPoints.sort((a, b) => a - b);
  const dedupedCuts: number[] = [];
  for (const ts of cutPoints) {
    const prev = dedupedCuts.length > 0 ? dedupedCuts[dedupedCuts.length - 1] : 0;
    if (ts - prev >= 1.2) {
      dedupedCuts.push(ts);
    }
  }

  // Keep cuts when possible. At the shot cap, even spacing minimizes the
  // longest required loop (e.g. 180s cannot fit in 30 shots of 5.5s).
  const boundaries = [0, ...dedupedCuts, effectiveDur];
  const ends: number[] = [];
  const split = (start: number, end: number, count: number) => {
    for (let i = 1; i <= count; i++) {
      ends.push(Number((start + (end - start) * i / count).toFixed(3)));
    }
  };
  for (let i = 1; i < boundaries.length; i++) {
    const start = boundaries[i - 1];
    const end = boundaries[i];
    const lengthMs = Math.round((end - start) * 1000);
    split(start, end, Math.ceil(lengthMs / 5500));
  }
  if (ends.length > maxShots) {
    ends.length = 0;
    split(0, effectiveDur, maxShots);
  }
  const shots: DetectedRemakeShot[] = ends.map((endSec, index) => {
    const startSec = ends[index - 1] ?? 0;
    return { index, startSec, endSec, durationSec: Number((endSec - startSec).toFixed(3)) };
  });

  return {
    aspectRatio,
    width,
    height,
    durationSec: effectiveDur,
    hasAudio: probe.hasAudio,
    sceneCutsSec: dedupedCuts,
    shots,
  };
}

export interface ExtractedRemakeShotAsset {
  index: number;
  framePath: string;
  clipPath: string;
  audioPath: string | null;
}

export async function extractShotAssets(
  videoPath: string,
  shots: Array<{ index: number; startSec: number; endSec: number }>,
  outDir: string,
  hasAudio: boolean,
): Promise<{
  fullAudioPath: string | null;
  shots: ExtractedRemakeShotAsset[];
}> {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) {
    throw new Error('ffmpeg binary not found; set FFMPEG_PATH or install ffmpeg');
  }

  const absVideo = path.resolve(videoPath);
  const absOutDir = path.resolve(outDir);
  await mkdir(absOutDir, { recursive: true });

  const totalEndSec =
    shots.length > 0 ? Math.max(...shots.map((s) => s.endSec)) : 10;

  let fullAudioPath: string | null = null;
  if (hasAudio) {
    const candidateMp3 = path.join(absOutDir, 'full-audio.mp3');
  try {
      await runFfmpeg(ffmpeg, [
        '-y',
        '-i',
        absVideo,
        '-t',
        String(Number(totalEndSec.toFixed(3))),
        '-vn',
        '-c:a',
        'libmp3lame',
        '-q:a',
        '4',
        candidateMp3,
      ]);
      if (existsSync(candidateMp3)) {
        fullAudioPath = candidateMp3;
      }
    } catch {
      const candidateM4a = path.join(absOutDir, 'full-audio.m4a');
  try {
        await runFfmpeg(ffmpeg, [
          '-y',
          '-i',
          absVideo,
          '-t',
          String(Number(totalEndSec.toFixed(3))),
          '-vn',
          '-c:a',
          'aac',
          '-b:a',
          '160k',
          candidateM4a,
        ]);
        if (existsSync(candidateM4a)) {
          fullAudioPath = candidateM4a;
        }
      } catch {
        fullAudioPath = null;
      }
    }
  }

  const dimensions = await probeMedia(absVideo);
  const encoder = await videoEncoderArgs(ffmpeg, dimensions.width, dimensions.height, dimensions.fps ?? 24);
  const extractedShots: ExtractedRemakeShotAsset[] = [];
  for (const shot of shots) {
    const tag = padShotIndex(shot.index);
    const shotDur = Math.max(0.4, Number((shot.endSec - shot.startSec).toFixed(3)));
    const midSec = Number((shot.startSec + shotDur * 0.5).toFixed(3));
    const framePath = path.join(absOutDir, `orig-shot-${tag}.jpg`);
    const clipPath = path.join(absOutDir, `orig-clip-${tag}.mp4`);

    // 1. Mid-frame JPEG extraction with start-frame fallback near EOF.
  try {
      await runFfmpeg(ffmpeg, [
        '-y',
        '-ss',
        String(midSec),
        '-i',
        absVideo,
        '-frames:v',
        '1',
        '-q:v',
        '3',
        '-vf',
        "scale='min(1080,iw)':-2",
        framePath,
      ]);
    } catch {
      // Retry at shot start below if midSec missed a frame.
    }
    if (!existsSync(framePath)) {
      await runFfmpeg(ffmpeg, [
        '-y',
        '-ss',
        String(Math.max(0, shot.startSec)),
        '-i',
        absVideo,
        '-frames:v',
        '1',
        '-q:v',
        '3',
        '-vf',
        "scale='min(1080,iw)':-2",
        framePath,
      ]);
    }

    // 2. Per-shot trimmed MP4 clip for synchronized side-by-side audition.
    const clipArgs = [
      '-y',
      '-ss',
      String(Math.max(0, shot.startSec)),
      '-i',
      absVideo,
      '-t',
      String(shotDur),
      '-vf',
      'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      ...encoder,
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
    ];
    if (hasAudio) {
      clipArgs.push('-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2');
    } else {
      clipArgs.push('-an');
    }
    clipArgs.push(clipPath);
    await runFfmpeg(ffmpeg, clipArgs);

    // 3. Per-shot audio slice MP3 for hover preview.
    let audioPath: string | null = null;
    if (hasAudio) {
      const candidateShotMp3 = path.join(absOutDir, `orig-audio-${tag}.mp3`);
  try {
        await runFfmpeg(ffmpeg, [
          '-y',
          '-ss',
          String(Math.max(0, shot.startSec)),
          '-i',
          absVideo,
          '-t',
          String(shotDur),
          '-vn',
          '-c:a',
          'libmp3lame',
          '-q:a',
          '4',
          candidateShotMp3,
        ]);
        if (existsSync(candidateShotMp3)) {
          audioPath = candidateShotMp3;
        }
      } catch {
        audioPath = null;
      }
    }

    extractedShots.push({
      index: shot.index,
      framePath,
      clipPath,
      audioPath,
    });
  }

  return { fullAudioPath, shots: extractedShots };
}

export async function renderStillKenBurnsClip(
  imagePath: string,
  durationSec: number,
  outPath: string,
  opts?: { width?: number; height?: number; fps?: number },
): Promise<string> {
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) {
    throw new Error('ffmpeg binary not found; set FFMPEG_PATH or install ffmpeg');
  }

  const absImg = path.resolve(imagePath);
  const absOut = path.resolve(outPath);
  await mkdir(path.dirname(absOut), { recursive: true });

  const width = ensureEvenDimension(opts?.width ?? 720);
  const height = ensureEvenDimension(opts?.height ?? 1280);
  const fps = Math.max(12, Math.min(60, Math.round(opts?.fps ?? 24)));
  const dur = Math.max(1, Number(durationSec.toFixed(3)));
  const totalFrames = Math.max(fps, Math.round(dur * fps));

  const zoomFilter = [
    `scale=${width * 2}:${height * 2}:force_original_aspect_ratio=increase`,
    `crop=${width * 2}:${height * 2}`,
    `zoompan=z='min(1.08,1+0.08*on/${totalFrames})':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${width}x${height}:fps=${fps}`,
    'setsar=1',
    'format=yuv420p',
  ].join(',');

  const encoderArgs = await videoEncoderArgs(ffmpeg, width, height, fps);

  try {
    await runFfmpeg(ffmpeg, [
      '-y',
      '-loop',
      '1',
      '-t',
      String(dur),
      '-i',
      absImg,
      '-f',
      'lavfi',
      '-t',
      String(dur),
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=44100',
      '-vf',
      zoomFilter,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      ...encoderArgs,
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-shortest',
      '-movflags',
      '+faststart',
      absOut,
    ]);
    return absOut;
  } catch {
    // Fallback to clean static loop if zoompan fails on unusual input dimensions.
    const staticFilter = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=${fps},format=yuv420p`;
    await runFfmpeg(ffmpeg, [
      '-y',
      '-loop',
      '1',
      '-t',
      String(dur),
      '-i',
      absImg,
      '-f',
      'lavfi',
      '-t',
      String(dur),
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=44100',
      '-vf',
      staticFilter,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      ...encoderArgs,
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-shortest',
      '-movflags',
      '+faststart',
      absOut,
    ]);
    return absOut;
  }
}

// Pin known stills to single-file demuxers. Auto-probing can choose image2
// (and interpret literal %d filenames as sequences), even for ordinary JPEGs.
export async function stillImageDemuxer(file: string): Promise<StillImageDemuxer | undefined> {
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead >= 3 && header.readUIntBE(0, 3) === 0xffd8ff) return 'jpeg_pipe';
    if (bytesRead >= 4 && header.readUInt32BE() === 0x89504e47) return 'png_pipe';
    if (bytesRead >= 2 && header.toString('latin1', 0, 2) === 'BM') return 'bmp_pipe';
    if (bytesRead >= 6 && /^GIF8[79]a$/.test(header.toString('latin1', 0, 6))) return 'gif';
    if (bytesRead >= 12 && header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8) === 'WEBP') return 'webp_pipe';
  } finally {
    await handle.close();
  }
}

/** Read one local visual stream only. Never follow a playlist disguised as media. */
export async function extractVideoPosterFrame(
  videoPath: string,
  outputPath: string,
  signal?: AbortSignal,
  size = 640,
): Promise<boolean> {
  try {
    const { ffmpeg } = await resolveMediaBinaries();
    if (!ffmpeg || !existsSync(videoPath)) return false;
    const demuxer = await stillImageDemuxer(videoPath);
    await mkdir(path.dirname(outputPath), { recursive: true });
    await execFileAsync(ffmpeg, [
      '-v', 'error', '-nostdin', '-y', '-threads', '1', '-filter_threads', '1',
      '-protocol_whitelist', 'file',
      '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,png_pipe,jpeg_pipe,bmp_pipe,gif,webp_pipe',
      ...(demuxer ? ['-f', demuxer] : []),
      '-i', videoPath, '-map', '0:v:0', '-frames:v', '1',
      '-vf', `scale='min(${size},iw)':'min(${size},ih)':force_original_aspect_ratio=decrease`,
      '-threads', '1', '-q:v', '3', '-update', '1', outputPath,
    ], { signal, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 });
    const info = await stat(outputPath);
    return info.isFile() && info.size > 0;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

export { validateMp4Buffer, validateMp4File } from './validate-mp4.ts';

export async function transcodeVideoBufferToMp4(
  inputBuffer: Buffer,
  inputExt = '.webm',
  signal?: AbortSignal,
): Promise<Buffer | null> {
  let tmpDir: string | undefined;
  try {
    const { ffmpeg } = await resolveMediaBinaries();
    if (!ffmpeg) throw new Error('FFmpeg unavailable');
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'opentv-transcode-'));
    const safeExt = inputExt.startsWith('.') ? inputExt : `.${inputExt}`;
    const inPath = path.join(tmpDir, `input${safeExt}`);
    const outPath = path.join(tmpDir, 'output.mp4');
    await writeFile(inPath, inputBuffer);
    // Keep FFmpeg-only installs working. Dimensions are a bitrate hint for
    // OpenH264; the filter uses the actual frame after automatic rotation.
    const source = await probeMedia(inPath, signal).catch(() => null);
    signal?.throwIfAborted();
    const width = Math.max(1280, source?.width || 0);
    const height = source?.width && source.height ? Math.ceil(width * source.height / source.width) : 720;
    const encoder = await videoEncoderArgs(ffmpeg, width, height, 24);
    await execFileAsync(
      ffmpeg,
      [
        '-y', '-abort_on', 'empty_output', '-i', inPath,
        '-vf',
        "scale='if(lt(iw,1280),1280,trunc(iw/2)*2)':'if(lt(iw,1280),trunc(ih*1280/iw/2)*2,trunc(ih/2)*2)':flags=lanczos,setsar=1,fps=24,format=yuv420p",
        ...encoder,
        '-movflags', '+faststart', '-an', outPath,
      ],
      { signal, timeout: 45_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const output = await readFile(outPath);
    if (!output.length) throw new Error('Empty MP4');
    return output;
  } catch (error) {
    signal?.throwIfAborted();
    // Avoid logging FFmpeg stderr, which can include paths and media metadata.
    const code = (error as NodeJS.ErrnoException)?.code ?? 'unknown';
    console.warn(`MP4 conversion failed (code ${code}). Keeping the original upload.`);
    return null;
  } finally {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export const ffmpegMedia = {
  resolveMediaBinaries,
  getMediaToolStatus,
  probeMedia,
  extractVideoPosterFrame,
  transcodeVideoBufferToMp4,
  stitchClips,
  alignSequentialAudioTracks,
  computeEffectiveClipDuration,
  detectAudioActiveRange,
  detectFrozenVideoEnds,
  analyzeAudioActivity,
  analyzeBeatGrid,
  generateAmbienceAudio,
  buildSrtFromCues,
  buildSrtFromShots,
  detectRemakeShots,
  extractShotAssets,
  renderStillKenBurnsClip,
};
