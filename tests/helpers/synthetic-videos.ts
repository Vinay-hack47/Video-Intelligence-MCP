import { promises as fs } from 'node:fs';
import path from 'node:path';
import { loadRuntimeConfig } from '../../src/config/runtime-config.js';
import { checkDependencies } from '../../src/config/dependencies.js';
import { runProcess } from '../../src/security/process-runner.js';

let cachedFfmpegBin: string | null | undefined;

export async function getTestFfmpegBin(): Promise<string | null> {
  if (cachedFfmpegBin !== undefined) return cachedFfmpegBin;
  const deps = await checkDependencies(loadRuntimeConfig());
  cachedFfmpegBin = deps.ffmpeg.available ? deps.ffmpeg.binary_path : null;
  return cachedFfmpegBin;
}

async function runFfmpegSynth(ffmpegBin: string, args: readonly string[]): Promise<void> {
  const res = await runProcess(ffmpegBin, ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    timeoutMs: 30_000,
  });
  if (res.exitCode !== 0) {
    throw new Error(`Synthetic video generation failed: ${res.stderr}`);
  }
}

/** 1. Static screen recording (5s, no audio). */
export async function createStaticRecording(ffmpegBin: string, outPath: string): Promise<string> {
  await runFfmpegSynth(ffmpegBin, [
    '-f',
    'lavfi',
    '-i',
    'color=c=#1e2430:s=640x360:r=15:d=5',
    '-vf',
    'drawbox=x=20:y=20:w=600:h=48:color=#2c3446:t=fill,drawbox=x=20:y=84:w=180:h=256:color=#252c3b:t=fill',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    outPath,
  ]);
  return outPath;
}

/** 2. Multiple UI transitions (9s: 3 distinct screen states at 0s, 3s, 6s). */
export async function createMultiTransitionRecording(
  ffmpegBin: string,
  outPath: string,
): Promise<string> {
  await runFfmpegSynth(ffmpegBin, [
    '-f',
    'lavfi',
    '-i',
    'color=c=#1a1f2b:s=640x360:r=15:d=3',
    '-f',
    'lavfi',
    '-i',
    'color=c=#1b4f72:s=640x360:r=15:d=3',
    '-f',
    'lavfi',
    '-i',
    'color=c=#1e6b43:s=640x360:r=15:d=3',
    '-filter_complex',
    '[0:v]drawbox=x=40:y=40:w=220:h=120:color=white:t=fill[v0];' +
      '[1:v]drawbox=x=200:y=80:w=340:h=180:color=#f4d03f:t=fill[v1];' +
      '[2:v]drawbox=x=80:y=180:w=480:h=120:color=#ebedef:t=fill[v2];' +
      '[v0][v1][v2]concat=n=3:v=1:a=0[v]',
    '-map',
    '[v]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    outPath,
  ]);
  return outPath;
}

/** 3. Short error popup (6s static screen with bright red error modal between 2.5s and 3.4s). */
export async function createErrorPopupRecording(
  ffmpegBin: string,
  outPath: string,
): Promise<string> {
  await runFfmpegSynth(ffmpegBin, [
    '-f',
    'lavfi',
    '-i',
    'color=c=#f4f6f8:s=640x360:r=15:d=6',
    '-f',
    'lavfi',
    '-i',
    'color=c=#d32f2f:s=220x90:r=15:d=6',
    '-filter_complex',
    "[0:v]drawbox=x=20:y=20:w=600:h=44:color=#263238:t=fill[bg];[bg][1:v]overlay=x=210:y=135:enable='between(t,2.5,3.4)'[v]",
    '-map',
    '[v]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    outPath,
  ]);
  return outPath;
}

/** 4. Repeated frames (6s alternating A -> B -> A -> A). */
export async function createRepeatedFramesRecording(
  ffmpegBin: string,
  outPath: string,
): Promise<string> {
  await runFfmpegSynth(ffmpegBin, [
    '-f',
    'lavfi',
    '-i',
    'color=c=#222222:s=480x270:r=10:d=1.5',
    '-f',
    'lavfi',
    '-i',
    'color=c=#eeeeee:s=480x270:r=10:d=1.5',
    '-f',
    'lavfi',
    '-i',
    'color=c=#222222:s=480x270:r=10:d=3',
    '-filter_complex',
    '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
    '-map',
    '[v]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    outPath,
  ]);
  return outPath;
}

/** 5. Fast navigation (4.2s with 6 distinct 0.7s screen states). */
export async function createFastNavigationRecording(
  ffmpegBin: string,
  outPath: string,
): Promise<string> {
  await runFfmpegSynth(ffmpegBin, [
    '-f',
    'lavfi',
    '-i',
    'color=c=#c0392b:s=480x270:r=15:d=0.7',
    '-f',
    'lavfi',
    '-i',
    'color=c=#2980b9:s=480x270:r=15:d=0.7',
    '-f',
    'lavfi',
    '-i',
    'color=c=#27ae60:s=480x270:r=15:d=0.7',
    '-f',
    'lavfi',
    '-i',
    'color=c=#8e44ad:s=480x270:r=15:d=0.7',
    '-f',
    'lavfi',
    '-i',
    'color=c=#d35400:s=480x270:r=15:d=0.7',
    '-f',
    'lavfi',
    '-i',
    'color=c=#2c3e50:s=480x270:r=15:d=0.7',
    '-filter_complex',
    '[0:v][1:v][2:v][3:v][4:v][5:v]concat=n=6:v=1:a=0[v]',
    '-map',
    '[v]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    outPath,
  ]);
  return outPath;
}

/** 6. Audio-only file with audible tone (no video stream). */
export async function createAudioOnlyClip(ffmpegBin: string, outPath: string): Promise<string> {
  await runFfmpegSynth(ffmpegBin, [
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=2.5',
    '-c:a',
    'pcm_s16le',
    outPath,
  ]);
  return outPath;
}

/** 7. Video with audible non-silent audio track. */
export async function createVideoWithAudio(ffmpegBin: string, outPath: string): Promise<string> {
  await runFfmpegSynth(ffmpegBin, [
    '-f',
    'lavfi',
    '-i',
    'testsrc=s=320x240:r=15:d=3',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=3',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    outPath,
  ]);
  return outPath;
}

/** 8. Video with silent audio track (below -55dB threshold). */
export async function createSilentAudioVideo(ffmpegBin: string, outPath: string): Promise<string> {
  await runFfmpegSynth(ffmpegBin, [
    '-f',
    'lavfi',
    '-i',
    'color=c=#111827:s=320x240:r=10:d=2',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=16000:cl=mono:d=2',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    outPath,
  ]);
  return outPath;
}

/** 9. Portrait 720x1280 @ 60fps clip. */
export async function createHighFpsPortraitVideo(
  ffmpegBin: string,
  outPath: string,
): Promise<string> {
  await runFfmpegSynth(ffmpegBin, [
    '-f',
    'lavfi',
    '-i',
    'testsrc=s=720x1280:r=60:d=2',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    outPath,
  ]);
  return outPath;
}

/** 10. Corrupted / invalid media file. */
export async function createCorruptedFile(outPath: string): Promise<string> {
  await fs.writeFile(outPath, Buffer.from('not-a-valid-mp4-container-header-0000'));
  return outPath;
}

/** 11. 32s clip with early transitions (0-6s) followed by 26s static plateau. */
export async function createLongEarlyActiveRecording(
  ffmpegBin: string,
  outPath: string,
): Promise<string> {
  await runFfmpegSynth(ffmpegBin, [
    '-f',
    'lavfi',
    '-i',
    'color=c=#c0392b:s=480x270:r=10:d=2',
    '-f',
    'lavfi',
    '-i',
    'color=c=#2980b9:s=480x270:r=10:d=2',
    '-f',
    'lavfi',
    '-i',
    'color=c=#27ae60:s=480x270:r=10:d=28',
    '-filter_complex',
    '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
    '-map',
    '[v]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    outPath,
  ]);
  return outPath;
}
