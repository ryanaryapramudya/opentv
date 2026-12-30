import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { REPO_ROOT } from '../paths.ts';
import { resolveMediaBinaries } from './ffmpeg.ts';
import type { EditorSubtitleItem, SubtitleWordTiming } from '../../shared/types.ts';

const execFileAsync = promisify(execFile);

export interface LipSpeakingWindow {
  startSec: number;
  endSec: number;
  trackId?: string;
  zone?: string;
  avgMar: number;
  peakMar: number;
  cropX: number;
  cropY: number;
}

export interface LipSpeakerTrack {
  trackId?: string;
  zone: string;
  framesSeen: number;
  activityScore: number;
  cropX: number;
  cropY: number;
  speakingWindows: LipSpeakingWindow[];
}

export interface FacePathPoint {
  t: number;
  trackId?: string;
  cropX: number;
  cropY: number;
}

export interface LipActivityResult {
  sourceDurationSec: number;
  sampleFps: number;
  samplesCount: number;
  faceDetectedRatio: number;
  suggestedCrop: { cropX: number; cropY: number } | null;
  speakingWindows: LipSpeakingWindow[];
  speakerTracks?: LipSpeakerTrack[];
  facePath?: FacePathPoint[];
}

export function normalizeMatchTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0);
}

const NUMBER_WORDS = new Set([
  'nol', 'kosong', 'satu', 'se', 'dua', 'tiga', 'empat', 'lima', 'enam', 'tujuh', 'delapan', 'sembilan',
  'sepuluh', 'sebelas', 'belas', 'puluh', 'ratus', 'ribu', 'juta',
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
  'ten', 'eleven', 'twelve', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'hundred', 'thousand',
]);

function isNumericToken(tok: string): boolean {
  return /^\d+$/.test(tok) || NUMBER_WORDS.has(tok);
}

export function tokenSimilarity(a: string, b: string): number {
  const ta = normalizeMatchTokens(a);
  const tb = normalizeMatchTokens(b);
  if (ta.length === 0 || tb.length === 0) return 0;
  const setA = new Set(ta);
  const setB = new Set(tb);
  let hits = 0;
  for (const tok of ta) {
    if (setB.has(tok)) hits += 1;
  }
  const recall = hits / ta.length;
  let precisionHits = 0;
  for (const tok of tb) {
    if (setA.has(tok)) precisionHits += 1;
  }
  const precision = precisionHits / tb.length;
  const f1 = recall + precision > 0 ? (2 * recall * precision) / (recall + precision) : 0;
  const unionSize = new Set([...ta, ...tb]).size;
  const intersectionSize = [...setA].filter((tok) => setB.has(tok)).length;
  const jaccard = unionSize > 0 ? intersectionSize / unionSize : 0;
  let score = 0.55 * f1 + 0.45 * jaccard;
  // Penalize unmatched number words/digits so "delapan menit" does not collide with "enam puluh delapan menit".
  let numMismatch = 0;
  for (const tok of setA) {
    if (isNumericToken(tok) && !setB.has(tok)) numMismatch += 1;
  }
  for (const tok of setB) {
    if (isNumericToken(tok) && !setA.has(tok)) numMismatch += 1;
  }
  if (numMismatch > 0) {
    score *= Math.pow(0.65, numMismatch);
  }
  return score;
}

/** Monotonic DP alignment matching expected script lines to candidate transcript windows. */
export function alignExpectedTextsToWindows(
  expectedTexts: ReadonlyArray<string>,
  windows: ReadonlyArray<{ startSec: number; endSec: number; text: string }>,
): Array<{ windowIndex: number | null; score: number }> {
  const n = expectedTexts.length;
  const m = windows.length;
  if (n === 0) return [];
  if (m === 0) return expectedTexts.map(() => ({ windowIndex: null, score: 0 }));

  const sim: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: m }, (_, j) => tokenSimilarity(expectedTexts[i]!, windows[j]!.text)),
  );
  const dp: number[][] = Array.from({ length: n + 1 }, () => Array(m + 1).fill(0));
  const choice: Array<Array<'skip_i' | 'skip_j' | 'match'>> = Array.from({ length: n + 1 }, () =>
    Array(m + 1).fill('skip_j'),
  );
  for (let i = 1; i <= n; i++) {
    dp[i]![0] = 0;
    choice[i]![0] = 'skip_i';
    for (let j = 1; j <= m; j++) {
      let best = dp[i]![j - 1]!;
      let how: 'skip_i' | 'skip_j' | 'match' = 'skip_j';
      if (dp[i - 1]![j]! > best) {
        best = dp[i - 1]![j]!;
        how = 'skip_i';
      }
      const s = sim[i - 1]![j - 1]!;
      if (s >= 0.25 && dp[i - 1]![j - 1]! + s > best) {
        best = dp[i - 1]![j - 1]! + s;
        how = 'match';
      }
      dp[i]![j] = best;
      choice[i]![j] = how;
    }
  }
  const out: Array<{ windowIndex: number | null; score: number }> = Array.from({ length: n }, () => ({
    windowIndex: null,
    score: 0,
  }));
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const how = choice[i]![j]!;
    if (how === 'match') {
      out[i - 1] = { windowIndex: j - 1, score: Number(sim[i - 1]![j - 1]!.toFixed(3)) };
      i -= 1;
      j -= 1;
    } else if (how === 'skip_i') {
      i -= 1;
    } else {
      j -= 1;
    }
  }
  return out;
}

/** Break long subtitle cues into short Reels/TikTok word chunks (e.g. 2-4 words per cue). */
export function chunkSubtitleItems(
  items: ReadonlyArray<EditorSubtitleItem>,
  maxWordsPerCue: number,
): EditorSubtitleItem[] {
  const limit = Math.max(1, Math.min(12, Math.round(maxWordsPerCue)));
  const out: EditorSubtitleItem[] = [];
  let counter = 0;
  for (const item of items) {
    const words = item.words;
    if (!words || words.length <= limit) {
      counter += 1;
      out.push({ ...item, id: item.id || `sub-c-${counter}` });
      continue;
    }
    for (let i = 0; i < words.length; i += limit) {
      const slice = words.slice(i, i + limit);
      if (slice.length === 0) continue;
      counter += 1;
      out.push({
        id: `sub-c-${counter}`,
        startSec: slice[0]!.startSec,
        endSec: Math.max(slice[0]!.startSec + 0.08, slice[slice.length - 1]!.endSec),
        text: slice.map((w) => w.text).join(' '),
        style: item.style ?? 'karaoke',
        words: slice,
      });
    }
  }
  return out;
}

/** Build smooth face-following zoom keyframes from MediaPipe facePath points (for 16:9 -> 9:16 reframe). */
export function buildAutoReframeKeyframes(
  facePath: ReadonlyArray<FacePathPoint>,
  options: { targetZoom?: number; minStepSec?: number; easing?: 'linear' | 'easeInOut' | 'easeOut' } = {},
) {
  if (facePath.length === 0) return [];
  const zoom = options.targetZoom !== undefined ? Math.max(1, Math.min(3, options.targetZoom)) : 1.35;
  const minStepSec = options.minStepSec ?? 0.6;
  const easing = options.easing ?? 'easeInOut';
  const kfs: Array<{ atSec: number; zoom: number; cropX: number; cropY: number; easing: 'linear' | 'easeInOut' | 'easeOut' }> = [];
  for (const pt of facePath) {
    const last = kfs[kfs.length - 1];
    if (!last || pt.t - last.atSec >= minStepSec - 1e-6) {
      kfs.push({
        atSec: Number(pt.t.toFixed(3)),
        zoom: Number(zoom.toFixed(3)),
        cropX: Number(Math.max(0, Math.min(1, pt.cropX)).toFixed(3)),
        cropY: Number(Math.max(0, Math.min(1, pt.cropY)).toFixed(3)),
        easing,
      });
    }
  }
  return kfs;
}

export interface TranscriptSegmentResult {
  startSec: number;
  endSec: number;
  text: string;
  words: SubtitleWordTiming[];
}

export interface WordTranscriptionResult {
  language: string;
  languageProbability: number;
  durationSec: number;
  modelSize: string;
  text: string;
  segments: TranscriptSegmentResult[];
  subtitleItems: EditorSubtitleItem[];
}

function resolveEditorAiPython(): string {
  const envPy = process.env.OPENTV_EDITOR_AI_PYTHON?.trim();
  if (envPy && existsSync(envPy)) return envPy;
  const siblingVenv = path.resolve(REPO_ROOT, '..', 'editor-ai-venv', 'bin', 'python');
  if (existsSync(siblingVenv)) return siblingVenv;
  throw new Error(
    'Fase 3B Python environment not found. Expected ../editor-ai-venv/bin/python or OPENTV_EDITOR_AI_PYTHON.',
  );
}

async function runEditorAiScript<T>(
  scriptName: string,
  args: string[],
  timeoutMs = 180_000,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const python = resolveEditorAiPython();
  const scriptPath = path.join(REPO_ROOT, 'scripts', 'editor-ai', scriptName);
  if (!existsSync(scriptPath)) {
    throw new Error(`Editor AI script not found: ${scriptPath}`);
  }
  const { stdout, stderr } = await execFileAsync(python, [scriptPath, ...args], {
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    signal,
  });
  const text = stdout.trim();
  if (!text) {
    throw new Error(`Editor AI script returned empty output. stderr: ${stderr.slice(-800)}`);
  }
  const parsed = JSON.parse(text) as T & { error?: string };
  if (parsed && typeof parsed === 'object' && 'error' in parsed && parsed.error) {
    throw new Error(String(parsed.error));
  }
  return parsed;
}

export async function detectLipActivity(
  videoPath: string,
  options: {
    sampleFps?: number;
    marThreshold?: number;
    deltaThreshold?: number;
    minSpeakingSec?: number;
    mergeGapSec?: number;
    signal?: AbortSignal;
  } = {},
): Promise<LipActivityResult> {
  const args = [path.resolve(videoPath)];
  if (options.sampleFps !== undefined) args.push('--sample-fps', String(options.sampleFps));
  if (options.marThreshold !== undefined) args.push('--mar-threshold', String(options.marThreshold));
  if (options.deltaThreshold !== undefined) args.push('--delta-threshold', String(options.deltaThreshold));
  if (options.minSpeakingSec !== undefined) args.push('--min-speaking-sec', String(options.minSpeakingSec));
  if (options.mergeGapSec !== undefined) args.push('--merge-gap-sec', String(options.mergeGapSec));
  return runEditorAiScript<LipActivityResult>('analyze_lip_activity.py', args, 180_000, options.signal);
}

export async function transcribeWords(
  mediaPath: string,
  options: {
    language?: string;
    modelSize?: 'tiny' | 'base' | 'small';
    vadFilter?: boolean;
    offsetSec?: number;
    style?: EditorSubtitleItem['style'];
    maxWordsPerCue?: number;
    signal?: AbortSignal;
  } = {},
): Promise<WordTranscriptionResult> {
  const args = [path.resolve(mediaPath)];
  if (options.language?.trim()) args.push('--language', options.language.trim());
  if (options.modelSize) args.push('--model-size', options.modelSize);
  if (options.vadFilter === false) args.push('--no-vad');
  const { ffmpeg } = await resolveMediaBinaries();
  if (ffmpeg) args.push('--ffmpeg-bin', ffmpeg);
  const raw = await runEditorAiScript<Omit<WordTranscriptionResult, 'subtitleItems'>>(
    'transcribe_words.py',
    args,
    300_000,
    options.signal,
  );
  const offset = options.offsetSec ?? 0;
  const style = options.style ?? 'karaoke';
  let subtitleItems: EditorSubtitleItem[] = raw.segments.map((seg, i) => ({
    id: `sub-w-${i + 1}`,
    startSec: Number((seg.startSec + offset).toFixed(3)),
    endSec: Number((seg.endSec + offset).toFixed(3)),
    text: seg.text,
    style,
    words: seg.words.map((w) => ({
      text: w.text,
      startSec: Number((w.startSec + offset).toFixed(3)),
      endSec: Number((w.endSec + offset).toFixed(3)),
    })),
  }));
  if (options.maxWordsPerCue && options.maxWordsPerCue > 0) {
    subtitleItems = chunkSubtitleItems(subtitleItems, options.maxWordsPerCue);
  }
  return { ...raw, subtitleItems };
}
