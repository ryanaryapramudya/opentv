import type { CanvasModelPolicy } from './types.ts';

export interface ShotPlanLine {
  speaker?: string;
  text: string;
  sceneGroup?: string;
  chainMode?: 'new_angle' | 'same_action';
}

export interface PlannedShot {
  index: number;
  label: string;
  speaker?: string;
  text: string;
  wordCount: number;
  estimatedDurSec: number;
  recommendedDurationSec: number;
  sceneGroup?: string;
  chainMode: 'new_angle' | 'same_action';
  chainHopDepth: number;
  splitFromLineIndex?: number;
  warnings: string[];
}

export interface ShotPlanResult {
  videoModel?: string;
  maxClipSec: number;
  minClipSec: number;
  maxWordsPerSec: number;
  headTailBufferSec: number;
  effectiveTalkSec: number;
  maxWordsPerShot: number;
  totalShots: number;
  totalEstimatedDurSec: number;
  splitLineCount: number;
  shots: PlannedShot[];
}

export function countDialogueWords(text: string): number {
  return text
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0).length;
}

export function inferMaxClipSec(videoModel?: string): number {
  const m = (videoModel ?? '').toLowerCase();
  if (!m) return 8;
  if (m.includes('veo')) return 8;
  if (m.includes('omni')) return 10;
  if (m.includes('kling')) return 10;
  if (m.includes('sora')) return 10;
  if (m.includes('wan') || m.includes('happywan')) return 5;
  return 8;
}

function splitTextToWordLimit(text: string, maxWords: number): string[] {
  const clean = text.trim();
  if (!clean) return [''];
  if (countDialogueWords(clean) <= maxWords) return [clean];

  // Prefer natural punctuation clauses before hard word splitting.
  const sentences = clean
    .split(/(?<=[.!?,;:])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let buf = '';
  for (const seg of sentences) {
    const segWords = countDialogueWords(seg);
    if (segWords > maxWords) {
      if (buf) {
        chunks.push(buf);
        buf = '';
      }
      const words = seg.split(/\s+/);
      for (let i = 0; i < words.length; i += maxWords) {
        chunks.push(words.slice(i, i + maxWords).join(' '));
      }
      continue;
    }
    const candidate = buf ? `${buf} ${seg}` : seg;
    if (countDialogueWords(candidate) <= maxWords) {
      buf = candidate;
    } else {
      if (buf) chunks.push(buf);
      buf = seg;
    }
  }
  if (buf) chunks.push(buf);
  return chunks.length > 0 ? chunks : [clean];
}

/**
 * Split script lines into model-safe shots matching Veo (8s), Omni (10s), etc.
 * Reserves head/tail buffer for autoTrimFrozenEnds and enforces maxLastFrameHops.
 */
export function planShotsForModelLimit(
  lines: ReadonlyArray<ShotPlanLine>,
  options: {
    videoModel?: string;
    modelPolicy?: CanvasModelPolicy;
    maxClipSec?: number;
    minClipSec?: number;
    maxWordsPerSec?: number;
    headTailBufferSec?: number;
    maxLastFrameHops?: number;
  } = {},
): ShotPlanResult {
  const videoModel = options.videoModel ?? options.modelPolicy?.videoModel;
  const maxClipSec = Math.max(
    3,
    Math.min(30, options.maxClipSec ?? options.modelPolicy?.maxClipSec ?? inferMaxClipSec(videoModel)),
  );
  const minClipSec = Math.max(2, Math.min(maxClipSec, options.minClipSec ?? options.modelPolicy?.targetMinClipSec ?? 3));
  const maxWordsPerSec = Math.max(1.2, Math.min(4.5, options.maxWordsPerSec ?? options.modelPolicy?.maxWordsPerSec ?? 2.6));
  const headTailBufferSec = Math.max(0, Math.min(2.0, options.headTailBufferSec ?? options.modelPolicy?.headTailBufferSec ?? 0.9));
  const maxHops = Math.max(1, Math.min(4, options.maxLastFrameHops ?? 2));

  const effectiveTalkSec = Math.max(1.5, maxClipSec - headTailBufferSec);
  const maxWordsPerShot = Math.max(4, Math.floor(effectiveTalkSec * maxWordsPerSec));

  const shots: PlannedShot[] = [];
  let hopDepth = 0;
  let splitLineCount = 0;

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!;
    const parts = splitTextToWordLimit(line.text, maxWordsPerShot);
    if (parts.length > 1) splitLineCount += 1;

    for (let pi = 0; pi < parts.length; pi++) {
      const partText = parts[pi]!;
      const wc = countDialogueWords(partText);
      const estimatedDurSec = Number((wc / maxWordsPerSec + headTailBufferSec).toFixed(2));
      const recommendedDurationSec = Math.min(
        maxClipSec,
        Math.max(minClipSec, Math.ceil(estimatedDurSec)),
      );
      const warnings: string[] = [];

      let chainMode: 'new_angle' | 'same_action' =
        pi === 0 ? (line.chainMode ?? 'new_angle') : 'same_action';
      if (shots.length === 0) {
        chainMode = 'new_angle';
        hopDepth = 0;
      } else if (chainMode === 'same_action') {
        if (hopDepth >= maxHops) {
          chainMode = 'new_angle';
          hopDepth = 0;
          warnings.push(`Reset to new_angle (Master Anchor) after ${maxHops} last-frame hops to prevent drift.`);
        } else {
          hopDepth += 1;
        }
      } else {
        hopDepth = 0;
      }

      if (parts.length > 1 && pi === 0) {
        warnings.push(`Line ${li + 1} exceeded ${maxWordsPerShot} words for ${maxClipSec}s clip limit; split into ${parts.length} shots.`);
      }

      const shotNum = shots.length + 1;
      const suffix = parts.length > 1 ? ` Part ${pi + 1}` : '';
      const speakerTag = line.speaker?.trim() ? ` - ${line.speaker.trim()}` : '';
      shots.push({
        index: shotNum - 1,
        label: `SH-${String(shotNum).padStart(2, '0')}${speakerTag}${suffix}`,
        ...(line.speaker?.trim() ? { speaker: line.speaker.trim() } : {}),
        text: partText,
        wordCount: wc,
        estimatedDurSec,
        recommendedDurationSec,
        ...(line.sceneGroup?.trim() ? { sceneGroup: line.sceneGroup.trim() } : {}),
        chainMode,
        chainHopDepth: hopDepth,
        ...(parts.length > 1 ? { splitFromLineIndex: li } : {}),
        warnings,
      });
    }
  }

  return {
    ...(videoModel ? { videoModel } : {}),
    maxClipSec,
    minClipSec,
    maxWordsPerSec,
    headTailBufferSec,
    effectiveTalkSec: Number(effectiveTalkSec.toFixed(2)),
    maxWordsPerShot,
    totalShots: shots.length,
    totalEstimatedDurSec: Number(shots.reduce((s, sh) => s + sh.recommendedDurationSec, 0).toFixed(1)),
    splitLineCount,
    shots,
  };
}
