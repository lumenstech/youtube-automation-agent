'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const run = require('node:util').promisify(execFile);

async function checkLocalVoice() {
  try {
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
      'flite=text=Ready:voice=slt', '-f', 'null', '-'], { timeout: 15000 });
  } catch {
    throw new Error('Local speech needs FFmpeg with the Flite slt voice. You can supply a narration file instead.');
  }
}

async function renderLocalVoice(text, destination) {
  if (typeof text !== 'string' || !text.trim() || text.includes('\0')) throw new Error('Missing narration');
  const out = path.resolve(destination);
  const cwd = await fs.mkdtemp(path.join(path.dirname(out), '.speech-'));
  try {
    await fs.writeFile(path.join(cwd, 'narration.txt'), text, { flag: 'wx', mode: 0o600 });
    await run('ffmpeg', ['-nostdin', '-n', '-v', 'error', '-xerror', '-f', 'lavfi', '-i',
      'flite=textfile=narration.txt:voice=slt', '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le',
      'speech.wav'], { cwd, timeout: 180000 });
    const wav = path.join(cwd, 'speech.wav');
    if ((await fs.stat(wav)).size <= 80) throw new Error('Local narration is empty');
    await fs.link(wav, out);
    return out;
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}

module.exports = { checkLocalVoice, renderLocalVoice };
