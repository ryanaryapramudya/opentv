import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { runCommand as execFileAsync } from '../child-processes.ts';
import { probeMedia, resolveMediaBinaries } from './ffmpeg.ts';
import type { EditorTimelineState } from '../../shared/types.ts';

export interface QaInterval {
  startSec: number;
  endSec: number;
  durationSec: number;
}

export interface QaVoOverlap {
  firstClipId: string;
  firstLabel: string;
  secondClipId: string;
  secondLabel: string;
  overlapStartSec: number;
  overlapEndSec: number;
  overlapSec: number;
}

export interface EditorQaResult {
  filePath: string;
  durationSec: number;
  videoDurationSec: number | null;
  audioDurationSec: number | null;
  width: number;
  height: number;
  hasAudio: boolean;
  integratedLufs: number | null;
  truePeakDbtp: number | null;
  blackFrames: QaInterval[];
  frozenFrames: QaInterval[];
  voOverlaps: QaVoOverlap[];
  contactSheetPath?: string;
  warnings: string[];
  passed: boolean;
}

function parseRangeMatches(stderr: string, startRe: RegExp, endRe: RegExp): QaInterval[] {
  const out: QaInterval[] = [];
  const starts: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = startRe.exec(stderr)) !== null) {
    starts.push(Number(m[1]));
  }
  const ends: number[] = [];
  while ((m = endRe.exec(stderr)) !== null) {
    ends.push(Number(m[1]));
  }
  for (let i = 0; i < Math.min(starts.length, ends.length); i++) {
    const startSec = Number(starts[i]!.toFixed(3));
    const endSec = Number(ends[i]!.toFixed(3));
    if (endSec > startSec) {
      out.push({ startSec, endSec, durationSec: Number((endSec - startSec).toFixed(3)) });
    }
  }
  return out;
}

export async function runEditorQaCheck(
  filePath: string,
  options: {
    timeline?: EditorTimelineState;
    contactSheetOutputPath?: string;
    blackMinSec?: number;
    freezeMinSec?: number;
    signal?: AbortSignal;
  } = {},
): Promise<EditorQaResult> {
  options.signal?.throwIfAborted();
  const absPath = path.resolve(filePath);
  const probe = await probeMedia(absPath, options.signal);
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) {
    throw new Error('ffmpeg binary not found; set FFMPEG_PATH or install ffmpeg');
  }

  const blackMinSec = Number.isFinite(options.blackMinSec) ? Math.max(0.05, options.blackMinSec!) : 0.25;
  const freezeMinSec = Number.isFinite(options.freezeMinSec) ? Math.max(0.2, options.freezeMinSec!) : 0.8;

  const args = [
    '-hide_banner',
    '-nostats',
    '-i', absPath,
    '-vf', `blackdetect=d=${blackMinSec}:pix_th=0.05,freezedetect=n=0.003:d=${freezeMinSec}`,
  ];
  if (probe.hasAudio) {
    args.push('-af', 'ebur128=peak=true');
  }
  args.push('-f', 'null', '-');

  let stderr = '';
  try {
    const res = await execFileAsync(ffmpeg, args, {
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
      signal: options.signal,
    });
    stderr = res.stderr;
  } catch (error) {
    options.signal?.throwIfAborted();
    const err = error as Error & { stderr?: string };
    stderr = err.stderr ?? '';
    if (!stderr) throw new Error(`QA scan failed: ${err.message}`);
  }

  const blackFrames: QaInterval[] = [];
  for (const m of stderr.matchAll(/black_start:([0-9.]+)\s+black_end:([0-9.]+)\s+black_duration:([0-9.]+)/g)) {
    blackFrames.push({
      startSec: Number(Number(m[1]).toFixed(3)),
      endSec: Number(Number(m[2]).toFixed(3)),
      durationSec: Number(Number(m[3]).toFixed(3)),
    });
  }
  const frozenFrames = parseRangeMatches(
    stderr,
    /freeze_start:\s*([0-9.]+)/g,
    /freeze_end:\s*([0-9.]+)/g,
  );

  // Extract final Summary block values from ebur128
  const iMatches = [...stderr.matchAll(/\bI:\s*(-?[0-9.]+)\s+LUFS/g)];
  const pMatches = [...stderr.matchAll(/\bPeak:\s*(-?[0-9.]+)\s+dBFS/g)];
  const integratedLufs = iMatches.length > 0 ? Number(iMatches[iMatches.length - 1]![1]) : null;
  const truePeakDbtp = pMatches.length > 0 ? Number(pMatches[pMatches.length - 1]![1]) : null;

  // Check VO timeline overlaps using speed-adjusted effective playback duration
  const voOverlaps: QaVoOverlap[] = [];
  if (options.timeline) {
    const clipPlayDur = (c: EditorTimelineState['clips'][number]): number => {
      const sp = c.speed !== undefined && Number.isFinite(c.speed) ? Math.max(0.5, Math.min(2, c.speed)) : 1;
      if (c.trimEndSec !== undefined && c.trimEndSec > (c.trimStartSec ?? 0)) {
        return (c.trimEndSec - (c.trimStartSec ?? 0)) / sp;
      }
      return c.durationSec;
    };
    const voClips = options.timeline.clips
      .filter((c) => c.track === 'audio-vo' && !c.muted)
      .sort((a, b) => a.startSec - b.startSec);
    for (let i = 0; i < voClips.length; i++) {
      const a = voClips[i]!;
      const aEnd = a.startSec + clipPlayDur(a);
      for (let j = i + 1; j < voClips.length; j++) {
        const b = voClips[j]!;
        if (b.startSec >= aEnd - 0.02) break;
        const ovEnd = Math.min(aEnd, b.startSec + clipPlayDur(b));
        voOverlaps.push({
          firstClipId: a.id,
          firstLabel: a.label,
          secondClipId: b.id,
          secondLabel: b.label,
          overlapStartSec: Number(b.startSec.toFixed(3)),
          overlapEndSec: Number(ovEnd.toFixed(3)),
          overlapSec: Number((ovEnd - b.startSec).toFixed(3)),
        });
      }
    }
  }

  let contactSheetPath: string | undefined;
  if (options.contactSheetOutputPath && probe.hasVideo && probe.durationSec > 0) {
    const absSheet = path.resolve(options.contactSheetOutputPath);
    await mkdir(path.dirname(absSheet), { recursive: true });
    const cols = 4;
    const rows = 3;
    const sampleCount = cols * rows;
    const fpsExpr = (sampleCount / Math.max(1, probe.durationSec)).toFixed(5);
    await execFileAsync(
      ffmpeg,
      [
        '-y',
        '-i', absPath,
        '-vf', `fps=${fpsExpr},scale=320:320:force_original_aspect_ratio=decrease,pad=320:320:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,tile=${cols}x${rows}`,
        '-frames:v', '1',
        absSheet,
      ],
      { timeout: 60_000, signal: options.signal },
    );
    contactSheetPath = absSheet;
  }

  const warnings: string[] = [];
  if (blackFrames.length > 0) {
    warnings.push(`Detected ${blackFrames.length} black-frame interval(s).`);
  }
  if (frozenFrames.length > 0) {
    warnings.push(`Detected ${frozenFrames.length} frozen-frame interval(s) >= ${freezeMinSec}s (verify intentional freezeEndSec).`);
  }
  if (!probe.hasAudio) {
    warnings.push('Output has no audio stream.');
  } else {
    if (truePeakDbtp !== null && truePeakDbtp > -1.0) {
      warnings.push(`Audio peak ${truePeakDbtp} dBFS exceeds -1.0 dBTP (clipping risk).`);
    }
    if (integratedLufs !== null && Math.abs(integratedLufs - (-14)) > 3.5) {
      warnings.push(`Loudness ${integratedLufs} LUFS is more than 3.5 LU away from -14 LUFS social target.`);
    }
  }
  const vDur = probe.videoDurationSec ?? null;
  const aDur = probe.hasAudio ? probe.durationSec : null;
  if (vDur !== null && aDur !== null && Math.abs(vDur - aDur) > 0.35) {
    warnings.push(`Video duration (${vDur.toFixed(2)}s) and container/audio duration (${aDur.toFixed(2)}s) differ by >0.35s.`);
  }
  if (voOverlaps.length > 0) {
    warnings.push(`Timeline has ${voOverlaps.length} overlapping voiceover pair(s).`);
  }

  return {
    filePath: absPath,
    durationSec: Number(probe.durationSec.toFixed(3)),
    videoDurationSec: vDur !== null ? Number(vDur.toFixed(3)) : null,
    audioDurationSec: aDur !== null ? Number(aDur.toFixed(3)) : null,
    width: probe.width,
    height: probe.height,
    hasAudio: probe.hasAudio,
    integratedLufs,
    truePeakDbtp,
    blackFrames,
    frozenFrames,
    voOverlaps,
    ...(contactSheetPath ? { contactSheetPath } : {}),
    warnings,
    passed: warnings.length === 0,
  };
}
