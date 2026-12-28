'use strict';

function mediaMode(env = process.env) {
  // Library callers may not have run the dashboard's dotenv bootstrap.
  let mode = env.MEDIA_MODE;
  if (env === process.env && mode === undefined) {
    try {
      const file = require('node:path').join(__dirname, '..', '.env');
      mode = require('node:util').parseEnv(require('node:fs').readFileSync(file, 'utf8')).MEDIA_MODE;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  mode ??= 'local';
  if (!['offline', 'local'].includes(mode)) throw new Error('Use MEDIA_MODE=offline or local. All rendering stays on this computer.');
  return mode;
}

function requireYouTube() {
  if (mediaMode() === 'offline') throw new Error('Offline mode cannot contact YouTube');
}

function restoreChannelSettings({ channel = {}, content = {} }, env = process.env) {
  const settings = {
    CHANNEL_NAME: channel.channelName,
    DEFAULT_AUTHOR: channel.channelName,
    WEBSITE_URL: channel.websiteUrl,
    BUSINESS_EMAIL: channel.businessEmail,
    TARGET_AUDIENCE: content.targetAudience,
    COMPETITOR_CHANNELS: Array.isArray(content.competitorChannels) ? content.competitorChannels.join(',') : '',
    POSTING_FREQUENCY: content.postingFrequency,
    PREFERRED_POST_TIME: content.preferredPostTime
  };
  for (const [key, value] of Object.entries(settings)) {
    if (!env[key] && typeof value === 'string' && value.trim()) env[key] = value;
  }
  env.DEFAULT_PRIVACY_STATUS = 'private';
}

function nextUploadTime(preference = process.env.PREFERRED_POST_TIME || '14:00', now = new Date()) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(preference)) throw new Error('Invalid preferred post time');
  const [hours, minutes] = preference.split(':').map(Number);
  const next = new Date(now);
  next.setHours(hours, minutes, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next.toISOString();
}

module.exports = { restoreChannelSettings, nextUploadTime, mediaMode, requireYouTube };
