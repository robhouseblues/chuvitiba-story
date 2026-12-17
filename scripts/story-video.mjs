// The day's Story as a video (chuvitiba-hoje's src/story.ts): the Story page opened in a headless browser on a
// stopped clock, its scene drawn a frame at a time (its pixel.js leaves that to us) and each frame
// handed to ffmpeg, so the video plays as smoothly as the page whatever the machine. The MP4 is
// what Instagram takes for a Story: H.264, 1080 x 1920, 24 frames a second (each of the
// scene's 12 shown twice), with a silent soundtrack, which Instagram's rules for video expect,
// its index at the front and no edit lists.
//
//   node scripts/story-video.mjs [--url https://staff.chuvitibahoje.com/story] [--saida story.mp4] [--segundos 10] [--relogio 2026-10-24T13:00:00Z]
//
// `--relogio` sets the page's clock (the day's passers-by, a weekend's, are by its date); the real time otherwise.
//
// Needs Playwright's Chromium (npx playwright install chromium) and ffmpeg on the PATH.

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';

/** On GitHub Actions, the run's identity, which lets it open the page on the dashboard's host (the site's src/oidc.ts); elsewhere, nothing. */
async function identityHeaders(page) {
  const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: token } = process.env;
  if (!url || !token || new URL(page).hostname !== 'staff.chuvitibahoje.com') return {};
  const response = await fetch(`${url}&audience=${encodeURIComponent('https://chuvitibahoje.com')}`, { headers: { authorization: `bearer ${token}` } });
  if (!response.ok) throw new Error(`GitHub gave no identity token (${response.status})`);
  const { value } = await response.json();
  return { authorization: `Bearer ${value}` };
}

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'https://staff.chuvitibahoje.com/story' },
    saida: { type: 'string', default: 'story.mp4' },
    segundos: { type: 'string' },
    relogio: { type: 'string' },
  },
});
if (spawnSync('ffmpeg', ['-version']).error) throw new Error('ffmpeg is not on the PATH');

const WIDTH = 1080;
const HEIGHT = 1920;
const VIDEO_FPS = 24;
/**
 * Duna's day Story (17/12/2026, user): the worm going across behind the greenhouse with the Fremen riding it. The
 * scene's round (public/cena/duna.js CICLO) has it crossing from 45.4 s to 59.4 s, so the video starts the scene a
 * little before (`from`) and runs until it is gone.
 */
const DUNA = { from: 44, seconds: 16 };

const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    extraHTTPHeaders: await identityHeaders(values.url),
    viewport: { width: WIDTH, height: HEIGHT },
    deviceScaleFactor: 1,
    locale: 'pt-BR',
    timezoneId: 'America/Sao_Paulo',
  });
  // The clock reads the real time, and only moves when we move it.
  const start = values.relogio ? Date.parse(values.relogio) : Date.now();
  if (!Number.isFinite(start)) throw new Error(`--relogio: not a date: ${values.relogio}`);
  await page.clock.install({ time: start });
  await page.clock.pauseAt(start);
  await page.addInitScript(() => {
    window.chuvitibaGravando = true;
  });
  const response = await page.goto(values.url, { waitUntil: 'networkidle' });
  if (!response?.ok()) throw new Error(`${values.url}: ${response?.status() ?? 'no response'}`);
  if (!(await page.evaluate(() => document.documentElement.hasAttribute('data-story')))) throw new Error(`${values.url}: not the page to record`);
  // How long: as asked, or as the page says (a match day's Story, sped up, runs longer: data-acelerado), or 10 seconds.
  // Duna's day: the ridden worm going across (DUNA above).
  const dia = await page.evaluate(() => ({ acelerado: document.documentElement.dataset.acelerado, evento: document.documentElement.dataset.eventoDia }));
  const from = dia.evento === 'duna' ? DUNA.from : 0;
  const seconds = Number(values.segundos ?? dia.acelerado ?? (dia.evento === 'duna' ? DUNA.seconds : 10));
  if (!(seconds >= 3 && seconds <= 60)) throw new Error('--segundos: a Story video runs 3 to 60 seconds');
  await page.evaluate(() => document.fonts.ready);
  // Long enough for what the page does on timers once it is up: the scene laid out again for
  // the font, 80 ms after it arrives.
  await page.clock.runFor(2000);
  // A hand-drawn picture with nothing moving in it never asks to be drawn: its frames are all one.
  const fps = await page.evaluate(() => window.chuvitibaQuadros?.fps ?? 12);
  if (VIDEO_FPS % fps !== 0) throw new Error(`the scene's ${fps} frames a second don't go into ${VIDEO_FPS}`);

  const ffmpeg = spawn('ffmpeg', [
    '-loglevel', 'error', '-y',
    '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-',
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
    '-t', String(seconds),
    // Each frame repeated up to 24 a second, in the colours of HD video.
    '-vf', `fps=${VIDEO_FPS},scale=out_color_matrix=bt709:out_range=tv,format=yuv420p`,
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    // No B-frames: without an edit list, they would start the picture two frames after the sound.
    '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'slow', '-crf', '16', '-g', String(VIDEO_FPS * 2), '-bf', '0',
    '-c:a', 'aac', '-b:a', '128k',
    // The index first, so Instagram can start reading at once, and no edit lists, which it refuses.
    '-movflags', '+faststart', '-use_editlist', '0',
    values.saida,
  ], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = once(ffmpeg, 'close');

  for (let i = 0; i < seconds * fps; i++) {
    await page.evaluate((t) => window.chuvitibaQuadros?.draw(t), from + i / fps);
    const png = await page.screenshot({ type: 'png' });
    if (!ffmpeg.stdin.write(png)) await once(ffmpeg.stdin, 'drain');
    await page.clock.runFor(1000 / fps);
  }
  ffmpeg.stdin.end();
  const [code] = await done;
  if (code !== 0) throw new Error(`ffmpeg exited with ${code}`);
  console.log(`${values.saida}: ${seconds} s from ${values.url}`);
} finally {
  await browser.close();
}
