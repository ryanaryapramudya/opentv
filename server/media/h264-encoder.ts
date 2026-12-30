import { runCommand as execFileAsync } from '../child-processes.ts';

const encoders = new Map<string, Promise<string>>();

async function detectH264Encoder(ffmpeg: string): Promise<string> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(ffmpeg, ['-hide_banner', '-encoders'], {
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
    }));
  } catch (error) {
    const err = error as Error & { stderr?: string };
    const stderrTail = err.stderr ? err.stderr.slice(-1200) : err.message;
    throw new Error(`FFmpeg failed: ${stderrTail}`);
  }
  if (process.env.OPENTV_USE_VIDEOTOOLBOX === '1' && /\bh264_videotoolbox\b/.test(stdout)) {
    return 'h264_videotoolbox';
  }
  if (/\blibx264\b/.test(stdout)) return 'libx264';
  if (/\blibopenh264\b/.test(stdout)) return 'libopenh264';
  throw new Error('FFmpeg needs libopenh264 or libx264 to export H.264 video');
}

export async function probeEncoder(ffmpeg: string): Promise<string> {
  // Share concurrent probes, but allow a retry after a timeout or transient failure.
  let probe = encoders.get(ffmpeg);
  if (!probe) {
    probe = detectH264Encoder(ffmpeg).catch(error => {
      encoders.delete(ffmpeg);
      throw error;
    });
    encoders.set(ffmpeg, probe);
  }
  return probe;
}

export async function videoEncoderArgs(ffmpeg: string, width: number, height: number, fps: number): Promise<string[]> {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0) || !Number.isFinite(fps) || fps <= 0) {
    throw new Error('Expected positive integer width and height and a positive finite frame rate');
  }
  const encoder = await probeEncoder(ffmpeg);
  if (encoder === 'libx264') return ['-c:v', encoder, '-preset', 'fast', '-crf', '20'];
  const bitrate = Math.min(50_000_000, Math.max(500_000, Math.round(width * height * fps * 0.15)));
  return ['-c:v', encoder, '-b:v', String(bitrate)];
}

/** Higher-bitrate settings for intermediate stitch passes to avoid multi-pass softening. */
export async function intermediateVideoEncoderArgs(
  ffmpeg: string,
  width: number,
  height: number,
  fps: number,
): Promise<string[]> {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0) || !Number.isFinite(fps) || fps <= 0) {
    throw new Error('Expected positive integer width and height and a positive finite frame rate');
  }
  const encoder = await probeEncoder(ffmpeg);
  if (encoder === 'libx264') return ['-c:v', encoder, '-preset', 'ultrafast', '-crf', '15'];
  const bitrate = Math.min(60_000_000, Math.max(1_500_000, Math.round(width * height * fps * 0.35)));
  return ['-c:v', encoder, '-b:v', String(bitrate)];
}
