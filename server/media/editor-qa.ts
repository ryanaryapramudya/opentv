import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { runCommand as execFileAsync } from '../child-processes.ts';
import { transcribeWords } from './editor-ai.ts';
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

export interface QaVoLevelItem {
  clipId: string;
  label: string;
  startSec: number;
  endSec: number;
  meanDb: number;
  deviationFromMedianDb: number;
  currentVolume: number;
  recommendedVolume?: number;
}

export interface QaTempoFlag {
  clipId: string;
  label: string;
  startSec: number;
  endSec: number;
  speed: number;
  wordsPerSec?: number;
  reason: string;
}

export interface QaTranscriptCheck {
  language: string;
  durationSec: number;
  text: string;
  segmentCount: number;
  wordCount: number;
}

export interface QaSeamIssue {
  fromClipId: string;
  fromLabel: string;
  toClipId: string;
  toLabel: string;
  cutSec: number;
  deltaY: number;
  chromaDelta: number;
  sceneGroupChanged: boolean;
  severity: 'warn' | 'info';
  message: string;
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
  gapNoiseFloorDb: number | null;
  voMedianDb: number | null;
  voLevelFlags: QaVoLevelItem[];
  tempoFlags: QaTempoFlag[];
  seamIssues: QaSeamIssue[];
  blackFrames: QaInterval[];
  frozenFrames: QaInterval[];
  voOverlaps: QaVoOverlap[];
  audioPreviewPath?: string;
  audioPreviewBytes?: number;
  transcriptCheck?: QaTranscriptCheck;
  contactSheetPath?: string;
  warnings: string[];
  passed: boolean;
}

async function measureSegmentMeanDb(
  ffmpeg: string,
  absPath: string,
  startSec: number,
  durationSec: number,
  signal?: AbortSignal,
): Promise<number | null> {
  if (durationSec < 0.12) return null;
  try {
    const res = await execFileAsync(
      ffmpeg,
      [
        '-hide_banner',
        '-nostats',
        '-ss', Math.max(0, startSec).toFixed(3),
        '-t', durationSec.toFixed(3),
        '-i', absPath,
        '-vn',
        '-af', 'volumedetect',
        '-f', 'null',
        '-',
      ],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024, signal },
    );
    const m = (res.stderr ?? '').match(/mean_volume:\s*(-?[0-9.]+)\s*dB/);
    return m ? Number(m[1]) : null;
  } catch {
    // fail-open: unreadable segment probe skipped in QA summary
    return null;
  }
}

function medianNumber(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

async function probeFrameColorAt(
  ffmpeg: string,
  absPath: string,
  atSec: number,
  signal?: AbortSignal,
): Promise<{ y: number; u: number; v: number } | null> {
  try {
    const res = await execFileAsync(
      ffmpeg,
      [
        '-hide_banner',
        '-v', 'error',
        '-ss', Math.max(0, atSec).toFixed(3),
        '-i', absPath,
        '-frames:v', '1',
        '-an',
        '-vf', 'scale=160:-2,signalstats,metadata=print:file=-',
        '-f', 'null',
        '-',
      ],
      { timeout: 15_000, maxBuffer: 2 * 1024 * 1024, signal },
    );
    const out = res.stdout ?? '';
    const y = out.match(/lavfi\.signalstats\.YAVG=([0-9.]+)/)?.[1];
    const u = out.match(/lavfi\.signalstats\.UAVG=([0-9.]+)/)?.[1];
    const v = out.match(/lavfi\.signalstats\.VAVG=([0-9.]+)/)?.[1];
    if (y === undefined || u === undefined || v === undefined) return null;
    return { y: Number(y), u: Number(u), v: Number(v) };
  } catch {
    // fail-open: seam frame probe skipped when timestamp is unavailable
    return null;
  }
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

export interface ImageConsistencyItem {
  candidatePath: string;
  status: 'ok' | 'warn' | 'mismatch';
  deltaY: number;
  chromaDelta: number;
  satRatio: number;
  hints: string[];
}

export interface ImageConsistencyResult {
  referencePath: string;
  referenceStats: { y: number; u: number; v: number; sat: number };
  items: ImageConsistencyItem[];
  passed: boolean;
}

async function probeImageColorStats(
  ffmpeg: string,
  absPath: string,
  signal?: AbortSignal,
): Promise<{ y: number; u: number; v: number; sat: number } | null> {
  try {
    const res = await execFileAsync(
      ffmpeg,
      [
        '-hide_banner',
        '-v', 'error',
        '-i', absPath,
        '-frames:v', '1',
        '-vf', 'scale=160:-2,signalstats,metadata=print:file=-',
        '-f', 'null',
        '-',
      ],
      { timeout: 15_000, maxBuffer: 2 * 1024 * 1024, signal },
    );
    const out = res.stdout ?? '';
    const y = out.match(/lavfi\.signalstats\.YAVG=([0-9.]+)/)?.[1];
    const u = out.match(/lavfi\.signalstats\.UAVG=([0-9.]+)/)?.[1];
    const v = out.match(/lavfi\.signalstats\.VAVG=([0-9.]+)/)?.[1];
    const sat = out.match(/lavfi\.signalstats\.SATAVG=([0-9.]+)/)?.[1];
    if (y === undefined || u === undefined || v === undefined || sat === undefined) return null;
    return { y: Number(y), u: Number(u), v: Number(v), sat: Number(sat) };
  } catch {
    // fail-open: unreadable image returns null
    return null;
  }
}

export async function checkImageConsistency(
  referencePath: string,
  candidatePaths: ReadonlyArray<string>,
  options: { signal?: AbortSignal } = {},
): Promise<ImageConsistencyResult> {
  options.signal?.throwIfAborted();
  const { ffmpeg } = await resolveMediaBinaries();
  if (!ffmpeg) throw new Error('ffmpeg binary not found; set FFMPEG_PATH or install ffmpeg');
  const absRef = path.resolve(referencePath);
  const refStats = await probeImageColorStats(ffmpeg, absRef, options.signal);
  if (!refStats) throw new Error(`Failed to measure reference image color stats: ${absRef}`);

  const items: ImageConsistencyItem[] = [];
  for (const cand of candidatePaths) {
    const absCand = path.resolve(cand);
    const st = await probeImageColorStats(ffmpeg, absCand, options.signal);
    if (!st) {
      items.push({
        candidatePath: absCand,
        status: 'mismatch',
        deltaY: 0,
        chromaDelta: 0,
        satRatio: 0,
        hints: ['Could not read candidate image metrics.'],
      });
      continue;
    }
    const deltaY = Number((st.y - refStats.y).toFixed(1));
    const chromaDelta = Number(Math.hypot(st.u - refStats.u, st.v - refStats.v).toFixed(1));
    const satRatio = refStats.sat > 1 ? Number((st.sat / refStats.sat).toFixed(2)) : 1;
    const hints: string[] = [];
    if (Math.abs(deltaY) >= 18) hints.push(deltaY > 0 ? `Brighter than master (+${deltaY} Y)` : `Darker than master (${deltaY} Y)`);
    if (chromaDelta >= 10) hints.push(`Color cast drift (dChroma=${chromaDelta})`);
    if (satRatio < 0.75 || satRatio > 1.35) hints.push(`Saturation ratio ${satRatio}x vs master`);

    const status: ImageConsistencyItem['status'] =
      Math.abs(deltaY) >= 32 || chromaDelta >= 18 || satRatio < 0.55 || satRatio > 1.8
        ? 'mismatch'
        : hints.length > 0
          ? 'warn'
          : 'ok';
    items.push({ candidatePath: absCand, status, deltaY, chromaDelta, satRatio, hints });
  }

  return {
    referencePath: absRef,
    referenceStats: refStats,
    items,
    passed: items.every((it) => it.status !== 'mismatch'),
  };
}

export async function runEditorQaCheck(
  filePath: string,
  options: {
    timeline?: EditorTimelineState;
    contactSheetOutputPath?: string;
    audioPreviewOutputPath?: string;
    verifyTranscript?: boolean;
    language?: string;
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

  // Check VO timeline overlaps, gap noise floor, per-VO balance, and tempo flags
  const voOverlaps: QaVoOverlap[] = [];
  let gapNoiseFloorDb: number | null = null;
  let voMedianDb: number | null = null;
  const voLevelFlags: QaVoLevelItem[] = [];
  const tempoFlags: QaTempoFlag[] = [];
  const seamIssues: QaSeamIssue[] = [];
  let hasAmbienceBed = false;

  const clipPlayDur = (c: EditorTimelineState['clips'][number]): number => {
    const sp = c.speed !== undefined && Number.isFinite(c.speed) ? Math.max(0.5, Math.min(2, c.speed)) : 1;
    if (c.trimEndSec !== undefined && c.trimEndSec > (c.trimStartSec ?? 0)) {
      return (c.trimEndSec - (c.trimStartSec ?? 0)) / sp;
    }
    return c.durationSec;
  };

  let voClipsSorted: EditorTimelineState['clips'] = [];
  if (options.timeline) {
    hasAmbienceBed = options.timeline.clips.some(
      (c) => (c.track === 'audio-bgm' || c.track === 'audio-sfx') && !c.muted,
    );
    voClipsSorted = options.timeline.clips
      .filter((c) => c.track === 'audio-vo' && !c.muted)
      .sort((a, b) => a.startSec - b.startSec);
    for (let i = 0; i < voClipsSorted.length; i++) {
      const a = voClipsSorted[i]!;
      const aEnd = a.startSec + clipPlayDur(a);
      for (let j = i + 1; j < voClipsSorted.length; j++) {
        const b = voClipsSorted[j]!;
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

    if (probe.hasAudio && voClipsSorted.length > 0) {
      // Measure silent gaps between VO clips (preferring longer >= 0.7s gaps to avoid speech tails)
      const longGaps: Array<{ start: number; dur: number }> = [];
      const shortGaps: Array<{ start: number; dur: number }> = [];
      let prevEnd = 0;
      for (const c of voClipsSorted) {
        const gap = c.startSec - prevEnd;
        if (gap >= 0.7) {
          longGaps.push({ start: prevEnd + 0.12, dur: Math.min(2.0, gap - 0.24) });
        } else if (gap >= 0.45) {
          shortGaps.push({ start: prevEnd + 0.1, dur: Math.min(2.0, gap - 0.2) });
        }
        prevEnd = Math.max(prevEnd, c.startSec + clipPlayDur(c));
      }
      if (probe.durationSec - prevEnd >= 0.7) {
        longGaps.push({ start: prevEnd + 0.15, dur: Math.min(2.0, probe.durationSec - prevEnd - 0.3) });
      }
      const chosenGaps = longGaps.length > 0 ? longGaps : shortGaps;
      const gapSamples: number[] = [];
      for (const g of chosenGaps.slice(0, 6)) {
        const db = await measureSegmentMeanDb(ffmpeg, absPath, g.start, g.dur, options.signal);
        if (db !== null && Number.isFinite(db)) gapSamples.push(db);
      }
      if (gapSamples.length > 0) {
        // Use lower quartile/min to isolate true ambience bed free from stray reverb/breaths
        gapSamples.sort((a, b) => a - b);
        const floor = gapSamples[Math.floor((gapSamples.length - 1) * 0.25)]!;
        gapNoiseFloorDb = Number(floor.toFixed(1));
      }

      // Measure per-VO RMS balance (capped at 32 clips)
      const measured: Array<{ clip: EditorTimelineState['clips'][number]; endSec: number; meanDb: number }> = [];
      for (const c of voClipsSorted.slice(0, 32)) {
        const dur = clipPlayDur(c);
        const endSec = c.startSec + dur;
        const db = await measureSegmentMeanDb(ffmpeg, absPath, c.startSec, dur, options.signal);
        if (db !== null && Number.isFinite(db)) {
          measured.push({ clip: c, endSec, meanDb: db });
        }
      }
      const med = medianNumber(measured.map((m) => m.meanDb));
      if (med !== null) {
        voMedianDb = Number(med.toFixed(1));
        for (const m of measured) {
          const diff = Number((m.meanDb - med).toFixed(1));
          if (Math.abs(diff) > 5.0) {
            const curVol = m.clip.volume ?? 1;
            const rec = Number(Math.max(0.25, Math.min(3.0, curVol * Math.pow(10, (med - m.meanDb) / 20))).toFixed(2));
            voLevelFlags.push({
              clipId: m.clip.id,
              label: m.clip.label,
              startSec: Number(m.clip.startSec.toFixed(2)),
              endSec: Number(m.endSec.toFixed(2)),
              meanDb: Number(m.meanDb.toFixed(1)),
              deviationFromMedianDb: diff,
              currentVolume: curVol,
              recommendedVolume: rec,
            });
          }
        }
      }
    }

    // Speed-based tempo flags (also enriched with wordsPerSec if verifyTranscript runs below)
    for (const c of voClipsSorted) {
      const sp = c.speed !== undefined && Number.isFinite(c.speed) ? c.speed : 1;
      if (sp > 1.3) {
        const endSec = c.startSec + clipPlayDur(c);
        tempoFlags.push({
          clipId: c.id,
          label: c.label,
          startSec: Number(c.startSec.toFixed(2)),
          endSec: Number(endSec.toFixed(2)),
          speed: sp,
          reason: `Speed ${sp}x exceeds 1.30x natural comfort threshold.`,
        });
      }
    }
  }

  // Optional compact mono AAC audio proxy (~1 MB for 70s video) for agent listening
  let audioPreviewPath: string | undefined;
  let audioPreviewBytes: number | undefined;
  if (probe.hasAudio && (options.audioPreviewOutputPath || options.verifyTranscript)) {
    const absAudioOut = path.resolve(
      options.audioPreviewOutputPath ?? path.join(path.dirname(absPath), `.qa-audio-${Date.now()}.m4a`),
    );
    await mkdir(path.dirname(absAudioOut), { recursive: true });
    await execFileAsync(
      ffmpeg,
      ['-y', '-i', absPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'aac', '-b:a', '48k', absAudioOut],
      { timeout: 60_000, signal: options.signal },
    );
    audioPreviewPath = absAudioOut;
    try {
      const { stat } = await import('node:fs/promises');
      audioPreviewBytes = (await stat(absAudioOut)).size;
    } catch {
      // fail-open: file size metadata is optional
    }
  }

  let transcriptCheck: QaTranscriptCheck | undefined;
  if (options.verifyTranscript && audioPreviewPath) {
    const tr = await transcribeWords(audioPreviewPath, {
      language: options.language,
      modelSize: 'tiny',
      signal: options.signal,
    });
    const allWords = tr.segments.flatMap((s) => s.words);
    transcriptCheck = {
      language: tr.language,
      durationSec: tr.durationSec,
      text: tr.text,
      segmentCount: tr.segments.length,
      wordCount: allWords.length,
    };
    for (const c of voClipsSorted) {
      const endSec = c.startSec + clipPlayDur(c);
      const dur = Math.max(0.2, endSec - c.startSec);
      const winWords = allWords.filter((w) => w.startSec >= c.startSec - 0.1 && w.endSec <= endSec + 0.15);
      const wps = Number((winWords.length / dur).toFixed(2));
      const existing = tempoFlags.find((f) => f.clipId === c.id);
      if (existing) {
        existing.wordsPerSec = wps;
      } else if (wps > 3.6 && winWords.length >= 4) {
        tempoFlags.push({
          clipId: c.id,
          label: c.label,
          startSec: Number(c.startSec.toFixed(2)),
          endSec: Number(endSec.toFixed(2)),
          speed: c.speed ?? 1,
          wordsPerSec: wps,
          reason: `Speech density ${wps} words/sec exceeds 3.6 wps.`,
        });
      }
    }
  }

  // Seam color/brightness jump check across consecutive video clip cuts
  if (options.timeline && probe.hasVideo && probe.durationSec > 0.5) {
    const vClips = options.timeline.clips
      .filter((c) => c.track === 'video')
      .sort((a, b) => a.startSec - b.startSec);
    for (let i = 0; i < vClips.length - 1; i++) {
      const a = vClips[i]!;
      const b = vClips[i + 1]!;
      const cutSec = b.startSec;
      if (cutSec <= 0.15 || cutSec >= probe.durationSec - 0.15) continue;
      const [before, after] = await Promise.all([
        probeFrameColorAt(ffmpeg, absPath, Math.max(0, cutSec - 0.08), options.signal),
        probeFrameColorAt(ffmpeg, absPath, Math.min(probe.durationSec - 0.05, cutSec + 0.08), options.signal),
      ]);
      if (!before || !after) continue;
      const deltaY = Number((after.y - before.y).toFixed(1));
      const chromaDelta = Number(Math.hypot(after.u - before.u, after.v - before.v).toFixed(1));
      const sceneGroupChanged = Boolean(a.sceneGroup !== b.sceneGroup && (a.sceneGroup || b.sceneGroup));
      if (!sceneGroupChanged && (Math.abs(deltaY) >= 22 || chromaDelta >= 12)) {
        seamIssues.push({
          fromClipId: a.id,
          fromLabel: a.label,
          toClipId: b.id,
          toLabel: b.label,
          cutSec: Number(cutSec.toFixed(2)),
          deltaY,
          chromaDelta,
          sceneGroupChanged: false,
          severity: 'warn',
          message: `Seam "${a.label}" -> "${b.label}" at ${cutSec.toFixed(2)}s jumps (dY=${deltaY}, dChroma=${chromaDelta}). Enable autoColorMatch or add a cutaway.`,
        });
      } else if (sceneGroupChanged && (Math.abs(deltaY) >= 22 || chromaDelta >= 12)) {
        seamIssues.push({
          fromClipId: a.id,
          fromLabel: a.label,
          toClipId: b.id,
          toLabel: b.label,
          cutSec: Number(cutSec.toFixed(2)),
          deltaY,
          chromaDelta,
          sceneGroupChanged: true,
          severity: 'info',
          message: `Scene change "${a.sceneGroup || 'default'}" -> "${b.sceneGroup || 'default'}" at ${cutSec.toFixed(2)}s (dY=${deltaY}, dChroma=${chromaDelta}).`,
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
  if (hasAmbienceBed && gapNoiseFloorDb !== null && gapNoiseFloorDb < -42) {
    warnings.push(
      `Ambience/BGM bed is nearly inaudible in silent gaps (${gapNoiseFloorDb} dB). Target -34 to -30 dB.`,
    );
  }
  if (voLevelFlags.length > 0) {
    warnings.push(
      `${voLevelFlags.length} voiceover clip(s) deviate >5 dB from median VO level (${voMedianDb} dB).`,
    );
  }
  if (tempoFlags.length > 0) {
    warnings.push(
      `${tempoFlags.length} voiceover clip(s) flagged for high tempo (>1.30x or >3.6 words/sec).`,
    );
  }
  const seamWarns = seamIssues.filter((s) => s.severity === 'warn');
  if (seamWarns.length > 0) {
    warnings.push(`${seamWarns.length} cut seam(s) have large brightness/color jumps.`);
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
    gapNoiseFloorDb,
    voMedianDb,
    voLevelFlags,
    tempoFlags,
    seamIssues,
    blackFrames,
    frozenFrames,
    voOverlaps,
    ...(audioPreviewPath ? { audioPreviewPath, audioPreviewBytes } : {}),
    ...(transcriptCheck ? { transcriptCheck } : {}),
    ...(contactSheetPath ? { contactSheetPath } : {}),
    warnings,
    passed: warnings.length === 0,
  };
}
