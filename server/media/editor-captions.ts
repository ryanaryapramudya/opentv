import { subtitleInk } from '../../shared/editor-subtitle.ts';
import type { SubtitleStyleKind, SubtitleWordTiming } from '../../shared/types.ts';

// ASS encodes opaque colors in BGR order.
function assInk(hex: string) {
  return '&H00' + hex.slice(5, 7) + hex.slice(3, 5) + hex.slice(1, 3);
}

type Cue = {
  start: number;
  end: number;
  text: string;
  style?: SubtitleStyleKind;
  words?: SubtitleWordTiming[];
};

function assTime(ms: number) {
  const cs = Math.round(ms / 10);
  const two = (n: number) => String(n).padStart(2, '0');
  return Math.floor(cs / 360000) + ':' + two(Math.floor(cs / 6000) % 60) + ':' +
    two(Math.floor(cs / 100) % 60) + '.' + two(cs % 100);
}

function escapeAssText(text: string) {
  return text.replace(/\\/g, '\\\u200b').replace(/\{/g, '\\{').replace(/\n/g, '\\N');
}

function buildKaraokeAssText(cue: Cue): string {
  const totalCs = Math.max(1, Math.round((cue.end - cue.start) / 10));
  if (cue.words && cue.words.length > 0) {
    return cue.words
      .map((w) => {
        const wCs = Math.max(1, Math.round((w.endSec - w.startSec) * 100));
        return `{\\kf${wCs}}${escapeAssText(w.text)}`;
      })
      .join(' ');
  }
  const tokens = cue.text.split(/(\s+)/);
  const wordTokens = tokens.filter((t) => t.trim().length > 0);
  if (wordTokens.length === 0) return escapeAssText(cue.text);
  const totalWeight = wordTokens.reduce((sum, w) => sum + Math.max(1, w.length), 0);
  let remainingCs = totalCs;
  let wordIdx = 0;
  return tokens
    .map((tok) => {
      if (!tok.trim()) return escapeAssText(tok);
      wordIdx += 1;
      const isLast = wordIdx === wordTokens.length;
      const weight = Math.max(1, tok.length);
      const wCs = isLast
        ? Math.max(1, remainingCs)
        : Math.max(1, Math.round((totalCs * weight) / totalWeight));
      remainingCs = Math.max(1, remainingCs - wCs);
      return `{\\kf${wCs}}${escapeAssText(tok)}`;
    })
    .join('');
}

// Keep editor colours independent of the OS theme. ASS colours are AABBGGRR
// with inverted alpha. No user text is interpolated into FFmpeg filter syntax.
export function editorAss(
  cues: Cue[],
  width: number,
  height: number,
  size: number,
  font: string,
  safeZone?: 'default' | 'reels',
) {
  const isReels = safeZone === 'reels';
  const margin = Math.round(height * (isReels ? 0.18 : 0.08));
  const side = Math.round(width * (isReels ? 0.10 : 0.06));
  const box = Math.round(size * 0.15);
  const style = (
    name: SubtitleStyleKind,
    foreground: string,
    background: string,
    cinema = false,
    secondary = foreground,
  ) =>
    ['Style: ' + name, font, Math.round(size * 1.3), foreground, secondary, background, background,
      -1, 0, 0, 0, 100, 100, cinema ? size * 0.04 : 0, 0, cinema ? 1 : 3,
      cinema ? 0 : box, cinema ? size * 0.06 : 0, 2, side, side, margin, 1].join(',');
  return [
    '[Script Info]', 'ScriptType: v4.00+', 'ScaledBorderAndShadow: yes',
    'PlayResX: ' + width, 'PlayResY: ' + height, '', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    style('classic', assInk(subtitleInk.white), '&H29000000'),
    style('cinema', assInk(subtitleInk.white), '&H40000000', true),
    style('vivid', assInk(subtitleInk.yellow), '&H5C000000'),
    style('karaoke', assInk(subtitleInk.yellow), '&H47000000', false, assInk(subtitleInk.white)),
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...cues.map(cue => {
      const name: SubtitleStyleKind =
        cue.style === 'vivid' || cue.style === 'cinema' || cue.style === 'karaoke'
          ? cue.style
          : 'classic';
      const text = name === 'karaoke' ? buildKaraokeAssText(cue) : escapeAssText(cue.text);
      return ['Dialogue: 0', assTime(cue.start), assTime(cue.end), name, '', 0, 0, 0, '', text].join(',');
    }), '',
  ].join('\n');
}
