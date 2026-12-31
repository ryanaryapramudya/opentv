import type { ConsistencyLock } from './types.ts';

export interface ContinuityPromptResult {
  prompt: string;
  negativePromptAddition?: string;
  appliedLocks: string[];
}

/**
 * Append missing Continuity Lock fragments (style, lighting, wardrobe, camera)
 * to a node prompt without duplicating text that is already present.
 */
export function applyContinuityLock(
  rawPrompt: string,
  lock: ConsistencyLock | undefined,
): ContinuityPromptResult {
  const prompt = rawPrompt.trim();
  if (!lock?.locked) {
    return { prompt, appliedLocks: [] };
  }
  const lower = prompt.toLowerCase();
  const fragments: Array<{ key: string; value: string }> = [];
  const candidates: Array<[string, string | undefined]> = [
    ['style', lock.stylePrompt],
    ['lighting', lock.lightingLock],
    ['wardrobe', lock.wardrobeLock],
    ['camera', lock.cameraLock],
  ];
  for (const [key, val] of candidates) {
    const clean = val?.trim();
    if (!clean) continue;
    if (lower.includes(clean.toLowerCase())) continue;
    fragments.push({ key, value: clean });
  }
  const appliedLocks = fragments.map((f) => f.key);
  let nextPrompt = prompt;
  if (fragments.length > 0) {
    const block = fragments.map((f) => f.value).join('. ');
    nextPrompt = prompt ? `${prompt}\n[Continuity: ${block}]` : `[Continuity: ${block}]`;
  }
  const neg = lock.negativeLock?.trim();
  if (neg) {
    appliedLocks.push('negative');
  }
  return {
    prompt: nextPrompt,
    ...(neg ? { negativePromptAddition: neg } : {}),
    appliedLocks,
  };
}
