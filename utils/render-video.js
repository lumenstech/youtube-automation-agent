'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { inspectVideo } = require('./private-upload');
const run = promisify(execFile);

async function media(file, extensions) {
  if (typeof file !== 'string' || !extensions.test(file)) throw new Error('Unsupported media path');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || !stat.size) throw new Error('Missing or empty source media');
  return path.resolve(file);
}

// Assemble supplied artwork and narration locally. Every scene holds for its
// share of the narration. No browser, network fetches, or shell interpolation.
async function renderVideo({ images, narration, output, portrait = false }) {
  if (!Array.isArray(images) || !images.length || images.length > 20) {
    throw new Error('Expected 1–20 real scene images');
  }
  if (typeof output !== 'string' || !/\.mp4$/i.test(output)) throw new Error('Expected MP4 output path');
  const audio = await media(narration, /\.(mp3|wav|m4a)$/i);
  const audioInput = ['-protocol_whitelist', 'file', '-format_whitelist', 'mp3,wav,mov,mp4,m4a,3gp,3g2,mj2', '-i', audio];
  const { stdout } = await run('ffprobe', ['-v', 'error', ...audioInput, '-show_entries',
    'format=duration', '-of', 'json'], { timeout: 30000 });
  const duration = Number(JSON.parse(stdout).format.duration);
  if (!Number.isFinite(duration) || duration < images.length / 30) throw new Error('Expected timed narration');
  const [w, h] = portrait ? [1080, 1920] : [1920, 1080];
  const args = ['-nostdin', '-n', '-v', 'error', '-xerror', '-filter_complex_threads', '2'];
  const filters = [];
  for (const [index, image] of images.entries()) {
    const source = await media(image, /\.(png|jpe?g)$/i);
    args.push('-threads', '1', '-loop', '1', '-framerate', '30', '-protocol_whitelist', 'file',
      '-f', 'image2', '-pattern_type', 'none', '-i', source);
    const frames = Math.ceil(duration * 30 * (index + 1) / images.length) - Math.ceil(duration * 30 * index / images.length);
    filters.push('[' + index + ':v:0]trim=end_frame=' + frames + ',setpts=PTS-STARTPTS,' +
      'scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease,' +
      'pad=' + w + ':' + h + ':(ow-iw)/2:(oh-ih)/2:color=0x101820,setsar=1,format=yuv420p[v' + index + ']');
  }
  filters.push(images.map((_, i) => '[v' + i + ']').join('') + 'concat=n=' + images.length + ':v=1:a=0[out]');
  const dest = path.resolve(output);
  const staging = await fs.mkdtemp(path.join(path.dirname(dest), '.render-'));
  try {
    const tmp = path.join(staging, 'video.mp4');
    await run('ffmpeg', [...args, ...audioInput, '-filter_complex', filters.join(';'),
      '-map', '[out]', '-map', images.length + ':a:0', '-map_metadata', '-1',
      '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '4', '-crf', '19', '-r', '30',
      '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-shortest', tmp],
    { timeout: 30 * 60 * 1000 });
    const result = await inspectVideo(tmp);
    if (Math.abs(result.duration - duration) > 0.5) throw new Error('Truncated narration');
    await fs.link(tmp, dest);
    return result;
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

module.exports = { renderVideo };
