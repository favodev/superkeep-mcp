// Builds the README pictures in assets/readme/ from the HyperFrames project in
// assets/brand/readme/: two looping GIFs and two stills. Needs ffmpeg on PATH.
//
//   node --no-warnings scripts/readme-demo/render.ts
//
// The text they show comes from capture.ts (Claude Code sessions) and
// export.ts (the export); run those first if the demo changes.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const project = join(root, 'assets', 'brand', 'readme');
const work = join(root, 'build', 'readme-demo');
const out = join(root, 'assets', 'readme');
const FPS = 20;
const HYPERFRAMES = 'hyperframes@0.10.23';

function run(cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' && cmd === 'npx' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed`);
}

// One palette per GIF, ordered dithering so still areas stay identical from
// frame to frame, and only the changed rectangle stored.
const PALETTE = '[0]split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=bayer:bayer_scale=4';

function gif(name: string, startSec: number, seconds: number): void {
  run('ffmpeg', [
    ...['-v', 'error', '-y', '-framerate', String(FPS), '-start_number', String(Math.round(startSec * FPS) + 1)],
    ...['-i', join(work, 'frames', 'frame_%06d.png'), '-frames:v', String(Math.round(seconds * FPS))],
    ...['-filter_complex', `${PALETTE}:diff_mode=rectangle`, '-loop', '0', join(out, name)],
  ]);
}

function still(name: string, atSec: number): void {
  const dir = join(work, `still-${name.replace(/\.png$/, '')}`);
  rmSync(dir, { recursive: true, force: true });
  run('npx', ['--yes', HYPERFRAMES, 'snapshot', project, '--at', String(atSec), '--no-end', '--zoom', '0,0,1280,720', '--zoom-scale', '2', '-o', dir]);
  const png = readdirSync(dir).find((f) => f.startsWith('frame-') && f.endsWith('.png'));
  if (!png) throw new Error(`No snapshot in ${dir}`);
  run('ffmpeg', ['-v', 'error', '-y', '-i', join(dir, png), '-vf', PALETTE.replace('[0]', ''), '-pred', 'mixed', join(out, name)]);
}

mkdirSync(out, { recursive: true });
rmSync(join(work, 'frames'), { recursive: true, force: true });
run('npx', ['--yes', HYPERFRAMES, 'render', project, '--format', 'png-sequence', '--fps', String(FPS), '--end', '32.2', '-o', join(work, 'frames'), '--quiet']);
// Timings from assets/brand/readme/index.html.
gif('demo.gif', 0, 18.2);
gif('confirm.gif', 18.2, 14);
still('export.png', 32.5);
still('how-it-works.png', 33.5);
for (const f of readdirSync(out)) console.log(`assets/readme/${f}`);
