'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { renderVideo } = require('./render-video');
const { mediaMode } = require('./channel-settings');

class AIVideoGenerator {
  constructor(credentials = {}) {
    if (mediaMode() !== 'provider') return;
    const config = credentials.credentials || credentials;
    const apiKey = config.openai?.apiKey || process.env.OPENAI_API_KEY;
    if (apiKey) this.openai = new (require('openai'))({ apiKey });
    this.elevenLabsApiKey = config.elevenLabs?.apiKey || process.env.ELEVENLABS_API_KEY;
    this.elevenLabsVoiceId = config.elevenLabs?.voiceId || process.env.ELEVENLABS_VOICE_ID;
  }

  async generateTTSAudio(text, outputPath) {
    if (!text.trim()) throw new Error('Missing narration script');
    if (this.elevenLabsApiKey && this.elevenLabsVoiceId) {
      const axios = require('axios');
      const response = await axios({
        method: 'POST',
        url: 'https://api.elevenlabs.io/v1/text-to-speech/' + encodeURIComponent(this.elevenLabsVoiceId),
        data: { text, model_id: 'eleven_multilingual_v2' },
        headers: { Accept: 'audio/mpeg', 'xi-api-key': this.elevenLabsApiKey },
        responseType: 'stream', maxRedirects: 0, timeout: 120000
      });
      await pipeline(response.data, require('node:fs').createWriteStream(outputPath, { flags: 'wx' }));
    } else {
      if (!this.openai) throw new Error('Configure a narration provider or supply narration');
      const response = await this.openai.audio.speech.create({
        model: process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts', voice: 'nova', input: text
      });
      await fs.writeFile(outputPath, Buffer.from(await response.arrayBuffer()), { flag: 'wx' });
    }
    return outputPath;
  }

  async generateVisualAssets(prompt, style = 'editorial', count = 1) {
    if (!this.openai) throw new Error('Configure an image provider or supply scene images');
    const response = await this.openai.images.generate({
      model: process.env.OPENAI_IMAGE_MODEL || 'gpt-image-1',
      prompt: prompt + '. ' + style + ' composition. No writing or logos.',
      n: count, size: '1536x1024'
    });
    if (response.data?.length !== count) throw new Error('Missing generated image');
    const assets = [];
    for (const image of response.data) {
      if (!image.b64_json) throw new Error('Expected inline image data');
      const destination = path.join(__dirname, '../data/assets', randomUUID() + '.png');
      await fs.writeFile(destination, Buffer.from(image.b64_json, 'base64'), { flag: 'wx' });
      assets.push(destination);
    }
    return assets;
  }

  async generateVideo(script, visualAssets, audioPath, outputPath, portrait = false) {
    return renderVideo({ images: visualAssets, narration: audioPath, output: outputPath, portrait });
  }
}

module.exports = { AIVideoGenerator };
