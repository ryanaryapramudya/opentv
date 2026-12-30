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
  zone?: string;
  avgMar: number;
  peakMar: number;
  cropX: number;
  cropY: number;
}

export interface LipSpeakerTrack {
  zone: string;
  framesSeen: number;
  activityScore: number;
  cropX: number;
  cropY: number;
  speakingWindows: LipSpeakingWindow[];
}

export interface LipActivityResult {
  sourceDurationSec: number;
  sampleFps: number;
  samplesCount: number;
  faceDetectedRatio: number;
  suggestedCrop: { cropX: number; cropY: number } | null;
  speakingWindows: LipSpeakingWindow[];
  speakerTracks?: LipSpeakerTrack[];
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
  const subtitleItems: EditorSubtitleItem[] = raw.segments.map((seg, i) => ({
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
  return { ...raw, subtitleItems };
}
