// Cuts the launch video, launch/superkeep-demo.mp4 (1280x720, 30 fps, silent):
// the title card, the two README demos and the closing card, joined by short
// dips to black. Needs ffmpeg on PATH.
//
//   node --no-warnings scripts/readme-demo/video.ts
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const project = join(root, 'assets', 'brand', 'readme');
const frames = join(root, 'build', 'readme-demo', 'video-frames');
const out = join(root, 'launch', 'superkeep-demo.mp4');
const FPS = 30;

function run(cmd: string, args: string[]): void {
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' && cmd === 'npx' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed`);
}

// Scenes on the project's timeline (assets/brand/readme/index.html), in the
// order the video shows them, each with the fade that leads into the next.
const scenes = [
  { start: 34.2, seconds: 3, fade: 0.5 }, // intro
  { start: 0, seconds: 18.2, fade: 0.5 }, // hero
  { start: 18.2, seconds: 14, fade: 0.5 }, // confirm
  { start: 37.2, seconds: 4, fade: 0 }, // outro
];

rmSync(frames, { recursive: true, force: true });
run('npx', ['--yes', 'hyperframes@0.10.23', 'render', project, '--format', 'png-sequence', '--fps', String(FPS), '-o', frames, '--quiet']);

const inputs = scenes.flatMap((s) => ['-framerate', String(FPS), '-start_number', String(Math.round(s.start * FPS) + 1), '-i', join(frames, 'frame_%06d.png')]);
const trims = scenes.map((s, i) => `[${i}]trim=end_frame=${Math.round(s.seconds * FPS)},setpts=PTS-STARTPTS,format=yuv420p[s${i}]`);
const fades: string[] = [];
let length = scenes[0]!.seconds;
let last = 's0';
for (let i = 1; i < scenes.length; i++) {
  const fade = scenes[i - 1]!.fade;
  const next = i === scenes.length - 1 ? 'v' : `x${i}`;
  fades.push(`[${last}][s${i}]xfade=transition=fadeblack:duration=${fade}:offset=${(length - fade).toFixed(3)}[${next}]`);
  length += scenes[i]!.seconds - fade;
  last = next;
}
mkdirSync(dirname(out), { recursive: true });
run('ffmpeg', [
  ...['-v', 'error', '-y', ...inputs],
  ...['-filter_complex', [...trims, ...fades].join(';'), '-map', '[v]'],
  ...['-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-movflags', '+faststart', out],
]);
console.log(`${out} (${length.toFixed(1)} s)`);
