'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

// This file is chosen by the machine operator. The HTTP interface cannot supply copy,
// a path or an approval. Upload approval is separate and binds the final MP4.
function scriptDigest({ title, description, narration } = {}) {
  if (typeof title !== 'string' || !title.trim() || [...title].length > 100 ||
      typeof description !== 'string' || Buffer.byteLength(description) > 5000 ||
      typeof narration !== 'string' || !narration.trim() ||
      /[<>\x00]/.test(title + description) ||
      [title, description, narration].some(s => /\x00|\[[^\]]*\]|\{\{|\}\}|\b(?:TBD|TODO)\b/i.test(s))) {
    throw new Error('Invalid script or unfilled placeholder');
  }
  return createHash('sha256').update(JSON.stringify([
    'reviewed-script-v1', title, description, narration
  ])).digest('hex');
}

function verifyScript(source) {
  if (scriptDigest(source) !== source.approvedScriptDigest) {
    throw new Error('Script requires approval for this exact copy');
  }
  return source.narration;
}

async function loadReviewedScript() {
  if (!process.env.REVIEWED_SCRIPT_FILE) throw new Error('Configure REVIEWED_SCRIPT_FILE before generation');
  const source = JSON.parse(await fs.readFile(process.env.REVIEWED_SCRIPT_FILE, 'utf8'));
  verifyScript(source);
  const { title, description, narration, approvedScriptDigest } = source;
  const media = source.media === undefined ? undefined : await localMedia(source.media, process.env.REVIEWED_SCRIPT_FILE);
  return Object.freeze({ title, description, narration, approvedScriptDigest, media });
}

async function localMedia(value, scriptFile) {
  if (!Array.isArray(value?.images) || !value.images.length || value.images.length > 20 ||
      (value.portrait !== undefined && typeof value.portrait !== 'boolean')) {
    throw new Error('Provide 1–20 local images and optional boolean portrait setting');
  }
  async function sourceFile(file, allowed) {
    if (typeof file !== 'string' || !allowed.test(file) || /^[a-z]+:\/\//i.test(file)) {
      throw new Error('Expected local artwork and narration files');
    }
    const resolved = path.resolve(path.dirname(scriptFile), file);
    const info = await fs.lstat(resolved);
    if (!info.isFile() || !info.size) throw new Error('Expected nonempty regular files');
    return resolved;
  }
  const images = await Promise.all(value.images.map(file => sourceFile(file, /\.(png|jpe?g)$/i)));
  if (value.voice !== undefined) {
    if (value.voice !== 'flite' || value.narration !== undefined) {
      throw new Error('Choose one local narration file or set voice to flite');
    }
    return { images, voice: 'flite', portrait: value.portrait === true };
  }
  const narration = await sourceFile(value.narration, /\.(wav|m4a|mp3)$/i);
  return { images, narration, portrait: value.portrait === true };
}

module.exports = { scriptDigest, verifyScript, loadReviewedScript };
