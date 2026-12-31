import { runCommand } from '../child-processes.ts';
import { resolveMediaBinaries } from './ffmpeg.ts';
import { probeImageBufferDimensions } from './image-dimensions.ts';

export class FrameError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

const formats = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,flv';
const inputs = ['-v', 'error', '-fflags', '+genpts', '-protocol_whitelist', 'file,pipe', '-format_whitelist', formats];
interface Options {
  videoPath: string;
  target: 'first' | 'last' | 'time';
  timestampSec?: number;
  pickSharpestTail?: boolean;
  tailWindowSec?: number;
  signal?: AbortSignal;
}

export async function extractVideoFrame({ videoPath, target, timestampSec, pickSharpestTail, tailWindowSec, signal }: Options) {
  if (target === 'time' && !Number.isFinite(timestampSec)) throw new FrameError('invalid_timestamp');
  const deadline = AbortSignal.timeout(15000);
  const options = { signal: signal ? AbortSignal.any([deadline, signal]) : deadline, maxBuffer: 8 * 1024 * 1024 };
  const { ffmpeg, ffprobe } = await resolveMediaBinaries();
  if (!ffmpeg || !ffprobe) throw new FrameError('ffmpeg_unavailable');

  const probe = async (args: string[]) => {
    const { stdout, stderr } = await runCommand(ffprobe, [
      ...inputs, '-select_streams', 'V:0', '-of', 'json', ...args, videoPath,
    ], options);
    if (stderr.trim()) throw new FrameError('extract_frame_failed');
    return JSON.parse(stdout);
  };
  const { streams, format } = await probe([
    '-show_entries', 'stream=time_base,start_time,duration,has_b_frames:format=format_name,start_time,duration',
  ]);
  const stream = streams?.[0];
  const [num, den] = String(stream?.time_base).split('/').map(Number);
  const tick = num / den;
  if (!Number.isFinite(tick) || tick <= 0) throw new FrameError('extract_frame_failed');
  const fileStart = Number(format?.start_time) || 0;
  const containers = format?.format_name?.split(',') ?? [];
  const matroska = containers.includes('matroska');
  // Browser mediaTime preserves MP4 presentation offsets and WebM cluster
  // timestamps. FFmpeg input seeks are still relative to fileStart.
  const origin = matroska || containers.includes('mp4') ? 0 : fileStart;
  const start = Number(stream.start_time) || 0;
  const time = target === 'time' ? Math.max(0, timestampSec!) + origin : undefined;
  const first = target === 'first' || (time !== undefined && time <= start);
  // Matroska often only declares a segment duration. Use it to seek near
  // the tail, never to infer the last picture (audio may run longer).
  const hint = Number(stream.duration) > 0 ? start + Number(stream.duration) : origin + Number(format?.duration);
  const end = hint > start ? hint : Infinity;
  const limit = first ? start : Math.min(time ?? Infinity, end);

  // Bound probes by video packets, not elapsed time: a held frame may span a long gap.
  async function probeTimestamp(from?: number) {
    for (let count = first ? 32 : 256; count <= 32_768; count *= 2) {
      const result = await probe(['-read_intervals', `${from ?? ''}%+#${count}`, '-count_packets',
        '-show_frames', '-show_entries', 'stream=nb_read_packets:frame=best_effort_timestamp']);
      const pts: number[] = result.frames.map((f: { best_effort_timestamp?: number }) => f.best_effort_timestamp ?? NaN);
      if (first) return pts[0];
      const eof = Number(result.streams[0]?.nb_read_packets ?? 0) < count;
      if (time !== undefined) {
        // Ignore the decoder's reorder buffer at a packet cutoff. Browser mediaTime is precise to 1 µs.
        const next = pts.findIndex(p => p * tick >= time + 1e-6);
        if (next >= 0 && (eof || next < pts.length - (stream.has_b_frames ?? 0))) return pts[next - 1];
      }
      if (eof) return pts.at(-1);
    }
    throw new FrameError('extract_frame_failed');
  }
  async function selectTimestamp() {
    if (!Number.isFinite(limit)) {
      // Live Matroska files may omit both durations. A backward seek beyond
      // EOF lands on the last keyframe. FFprobe uses microseconds internally.
      const tail = matroska ? Math.floor(Number.MAX_SAFE_INTEGER / 1e6) : undefined;
      return probeTimestamp(tail);
    }
    for (let span = 1; ; span *= 2) {
      const from = limit - start > span ? limit - span : undefined;
      const pts = await probeTimestamp(from);
      if (Number.isSafeInteger(pts) || from === undefined) return pts;
    }
  }
  let pts = await selectTimestamp();
  if (pts === undefined || !Number.isSafeInteger(pts)) throw new FrameError('extract_frame_failed');
  let pickedSharpTail = false;

  if (target === 'last' && pickSharpestTail) {
    const lastSec = Math.max(0, pts * tick - origin);
    const windowSec = Number.isFinite(tailWindowSec) ? Math.max(0.2, Math.min(2.0, tailWindowSec!)) : 0.6;
    if (lastSec > windowSec) {
      const scanSeek = Math.max(0, pts * tick - fileStart - windowSec);
      try {
        const { stdout } = await runCommand(ffmpeg!, [
          '-nostdin', '-v', 'error', ...inputs, '-copyts',
          ...(scanSeek > 0 ? ['-ss', String(scanSeek)] : []),
          '-i', videoPath, '-map', '0:V:0', '-an',
          '-vf', 'scale=160:-2,signalstats,blurdetect,metadata=print:file=-',
          '-f', 'null', '-',
        ], options);
        const candidates: Array<{ pts: number; yavg: number; blur: number }> = [];
        let curPts: number | null = null;
        let curYavg: number | null = null;
        let curBlur: number | null = null;
        const flush = () => {
          if (curPts !== null && Number.isSafeInteger(curPts) && curBlur !== null && curYavg !== null) {
            candidates.push({ pts: curPts, yavg: curYavg, blur: curBlur });
          }
          curPts = null;
          curYavg = null;
          curBlur = null;
        };
        for (const line of stdout.split(/\r?\n/)) {
          const fm = line.match(/^frame:\d+\s+pts:(-?\d+)/);
          if (fm) {
            flush();
            curPts = Number(fm[1]);
            continue;
          }
          const ym = line.match(/lavfi\.signalstats\.YAVG=([0-9.]+)/);
          if (ym) { curYavg = Number(ym[1]); continue; }
          const bm = line.match(/lavfi\.blur=([0-9.]+)/);
          if (bm) curBlur = Number(bm[1]);
        }
        flush();
        const tailMaxPts = pts;
        const underTail = candidates.filter((c) => c.pts <= tailMaxPts);
        const peakYavg = underTail.reduce((m, c) => Math.max(m, c.yavg), 0);
        const minBright = Math.max(18, peakYavg * 0.65);
        const valid = underTail.filter((c) => c.yavg >= minBright);
        const pool = valid.length > 0 ? valid : underTail;
        if (pool.length > 0) {
          // Pick sharpest (lowest blur); prefer later frame when sharpness is virtually tied.
          let best = pool[pool.length - 1]!;
          for (let i = pool.length - 2; i >= 0; i--) {
            const c = pool[i]!;
            if (c.blur < best.blur - 0.05) {
              best = c;
            }
          }
          if (best.pts !== pts) {
            pts = best.pts;
            pickedSharpTail = true;
          }
        }
      } catch {
        // fail-open: fall back to exact last frame PTS if sharpness scan fails
      }
    }
  }

  const actualTimeSec = Math.max(0, pts * tick - origin);
  const seekTime = pts * tick - fileStart - 0.25;
  // Match integer stream ticks, so the encoded PNG and reported PTS cannot drift.
  async function render(seek: boolean) {
    const { stdout } = await runCommand(ffmpeg!, [
      '-nostdin', '-xerror', ...inputs, '-copyts',
      ...(seek ? ['-ss', String(seekTime)] : []),
      '-i', videoPath, '-map', '0:V:0', '-an', '-vf', `select='eq(pts,${pts})'`,
      '-frames:v', '1', '-fps_mode', 'passthrough', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1',
    ], { ...options, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  }
  const seek = seekTime > 0;
  let buffer = await render(seek);
  if (!buffer.length && seek) buffer = await render(false);
  const dims = probeImageBufferDimensions(buffer);
  if (!dims || !buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    throw new FrameError('extract_frame_failed');
  }
  return { buffer, ...dims, actualTimeSec, ...(pickedSharpTail ? { pickedSharpTail: true } : {}) };
}
