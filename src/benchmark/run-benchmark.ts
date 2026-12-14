import { promises as fs } from 'node:fs';
import path from 'node:path';
import { checkDependencies } from '../config/dependencies.js';
import { loadRuntimeConfig } from '../config/runtime-config.js';
import { runProcess } from '../security/process-runner.js';
import { benchmarkScenarios, type BenchmarkScenario } from './benchmark-runner.js';

async function synthClip(ffmpegBin: string, args: readonly string[]): Promise<void> {
  const res = await runProcess(ffmpegBin, ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    timeoutMs: 30_000,
  });
  if (res.exitCode !== 0) {
    throw new Error(`FFmpeg synth error: ${res.stderr}`);
  }
}

async function main(): Promise<void> {
  const cfg = loadRuntimeConfig();
  const deps = await checkDependencies(cfg);
  if (!deps.ffmpeg.available || !deps.ffmpeg.binary_path) {
    process.stderr.write(`FFmpeg missing: ${deps.ffmpeg.install_hint}\n`);
    process.exit(1);
  }

  const benchRoot = path.resolve('.tmp-benchmark');
  const videoDir = path.join(benchRoot, 'videos');
  const dataDir = path.join(benchRoot, 'data');
  await fs.rm(benchRoot, { recursive: true, force: true });
  await fs.mkdir(videoDir, { recursive: true });

  const staticPath = path.join(videoDir, 'static_5s.mp4');
  await synthClip(deps.ffmpeg.binary_path, [
    '-f',
    'lavfi',
    '-i',
    'color=c=#1e2430:s=1280x720:r=15:d=5',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    staticPath,
  ]);

  const errorPopupPath = path.join(videoDir, 'error_popup_6s.mp4');
  await synthClip(deps.ffmpeg.binary_path, [
    '-f',
    'lavfi',
    '-i',
    'color=c=#f4f6f8:s=1280x720:r=15:d=6',
    '-f',
    'lavfi',
    '-i',
    'color=c=#d32f2f:s=360x140:r=15:d=6',
    '-filter_complex',
    "[0:v]drawbox=x=30:y=30:w=1220:h=64:color=#263238:t=fill[bg];[bg][1:v]overlay=x=460:y=290:enable='between(t,2.5,3.2)'[v]",
    '-map',
    '[v]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    errorPopupPath,
  ]);

  const multiPath = path.join(videoDir, 'multi_transitions_9s.mp4');
  await synthClip(deps.ffmpeg.binary_path, [
    '-f',
    'lavfi',
    '-i',
    'color=c=#1a1f2b:s=1280x720:r=15:d=3',
    '-f',
    'lavfi',
    '-i',
    'color=c=#1b4f72:s=1280x720:r=15:d=3',
    '-f',
    'lavfi',
    '-i',
    'color=c=#1e6b43:s=1280x720:r=15:d=3',
    '-filter_complex',
    '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
    '-map',
    '[v]',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    multiPath,
  ]);

  const scenarios: BenchmarkScenario[] = [
    {
      name: 'static_5s',
      video_path: staticPath,
      ground_truth_events: [{ label: 'steady_screen', start_sec: 0, end_sec: 5 }],
    },
    {
      name: 'error_popup_6s',
      video_path: errorPopupPath,
      ground_truth_events: [
        { label: 'pre_error', start_sec: 0, end_sec: 2.3 },
        { label: 'error_popup', start_sec: 2.5, end_sec: 3.2, is_error_state: true },
        { label: 'post_error', start_sec: 3.5, end_sec: 5.9 },
      ],
    },
    {
      name: 'multi_transitions_9s',
      video_path: multiPath,
      ground_truth_events: [
        { label: 'state_1', start_sec: 0, end_sec: 2.8 },
        { label: 'state_2', start_sec: 3.0, end_sec: 5.8 },
        { label: 'state_3', start_sec: 6.0, end_sec: 8.8 },
      ],
    },
  ];

  try {
    const results = await benchmarkScenarios({
      scenarios,
      allowedDirs: [videoDir],
      dataDir,
    });
    process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  } finally {
    await fs.rm(benchRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  process.stderr.write(`Benchmark failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
