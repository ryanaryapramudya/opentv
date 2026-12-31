import type { CanvasDocument, EditorTimelineClip, EditorTimelineState, ProjectMetadata } from '../../shared/types.ts';
import type { ProjectAccess } from '../projects/source-access.ts';
import type { ProjectStore } from '../projects/store.ts';
import { resolveStitchAsset } from './asset-access.ts';
import type { StitchAudioInput, StitchClipInput, StitchOverlayInput } from './ffmpeg.ts';
import { cacheTimelineMedia } from './template-media.ts';

export async function resolveTimelineInputs(
  store: ProjectStore, project: ProjectMetadata, canvas: CanvasDocument, timeline: EditorTimelineState,
  visuals: EditorTimelineClip[], signal: AbortSignal, access: ProjectAccess,
) {
  const projectId = project.id;
  const clips: StitchClipInput[] = [];
  const audio: StitchAudioInput[] = [];
  const overlays: StitchOverlayInput[] = [];
  const videoTimelineClips = visuals.sort((a, b) => a.startSec - b.startSec);
  const resolveClipPath = async (clip: EditorTimelineClip) => {
    const owner = clip.sourceProjectId || projectId;
    if (!access(owner)) throw new Error('Asset not found');
    if (clip.assetPath?.startsWith('remote/') && clip.kind !== 'image') {
      return (await cacheTimelineMedia(store, project, canvas, clip, signal, access)).file;
    }
    return store.resolveAssetAbsolutePath(owner, clip.assetPath);
  };

  for (const cl of videoTimelineClips) {
    const abs = await resolveStitchAsset(() => resolveClipPath(cl));
    clips.push({
      path: abs,
      trimStartSec: cl.trimStartSec,
      trimEndSec: cl.trimEndSec,
      durationSec: cl.durationSec,
      speed: cl.speed,
      speedSegments: cl.speedSegments,
      preservePitch: cl.preservePitch,
      zoom: cl.zoom,
      zoomEnd: cl.zoomEnd,
      zoomEasing: cl.zoomEasing,
      zoomKeyframes: cl.zoomKeyframes,
      cropX: cl.cropX,
      cropY: cl.cropY,
      freezeEndSec: cl.freezeEndSec,
      highpassHz: cl.highpassHz,
      denoise: cl.denoise,
      vocalEq: cl.vocalEq,
      muteRanges: cl.muteRanges,
      volume: cl.volume,
      muted: cl.muted,
      brightness: cl.brightness,
      contrast: cl.contrast,
      saturation: cl.saturation,
      filterPreset: cl.filterPreset,
      sceneGroup: cl.sceneGroup,
      transitionIn: cl.transitionIn,
      transitionDurationSec: cl.transitionDurationSec,
    });
  }

  for (const cl of timeline.clips) {
    if (cl.track === 'video' || cl.muted) continue;
    const abs = await resolveStitchAsset(() => resolveClipPath(cl));
    const role: 'voiceover' | 'bgm' | 'sfx' =
      cl.track === 'audio-bgm' ? 'bgm' : cl.track === 'audio-sfx' ? 'sfx' : 'voiceover';
    audio.push({
      path: abs,
      role,
      startSec: cl.startSec,
      trimStartSec: cl.trimStartSec,
      trimEndSec: cl.trimEndSec,
      durationSec: cl.durationSec,
      speed: cl.speed,
      preservePitch: cl.preservePitch,
      fadeInSec: cl.fadeInSec,
      fadeOutSec: cl.fadeOutSec,
      highpassHz: cl.highpassHz,
      denoise: cl.denoise,
      vocalEq: cl.vocalEq,
      muteRanges: cl.muteRanges,
      volume: cl.volume ?? (role === 'bgm' ? 0.25 : 1.0),
      volumeKeyframes: cl.volumeKeyframes,
    });
  }

  for (const ov of timeline.overlays ?? []) {
    const owner = ov.sourceProjectId || projectId;
    if (!access(owner)) throw new Error('Asset not found');
    const abs = await resolveStitchAsset(() => store.resolveAssetAbsolutePath(owner, ov.assetPath));
    overlays.push({
      path: abs,
      startSec: ov.startSec,
      durationSec: ov.durationSec,
      x: ov.x,
      y: ov.y,
      scale: ov.scale,
      opacity: ov.opacity,
      fadeInSec: ov.fadeInSec,
      fadeOutSec: ov.fadeOutSec,
      slideFrom: ov.slideFrom,
    });
  }

  return { clips, audio, overlays };
}
