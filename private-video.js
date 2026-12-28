'use strict';

const fs = require('node:fs/promises');
const { inspectVideo, reviewDigest, uploadPrivate } = require('./utils/private-upload');

async function main([command, file, reviewFile]) {
  if (command === 'inspect-script' && file) {
    const { scriptDigest } = require('./utils/reviewed-script');
    const source = JSON.parse(await fs.readFile(file, 'utf8'));
    return { digest: scriptDigest(source) };
  }
  if (!['inspect', 'upload', 'approve'].includes(command) || !file || !reviewFile) {
    throw new Error('Expected inspect-script SOURCE.json, inspect|upload FILE METADATA.json or approve SCHEDULE_ID METADATA.json');
  }
  const { title, description, channelId, madeForKids, containsSyntheticMedia, approvedDigest } =
    JSON.parse(await fs.readFile(reviewFile, 'utf8'));
  const review = { title, description, channelId, madeForKids, containsSyntheticMedia };
  if (command === 'inspect') {
    const video = await inspectVideo(file);
    return { video, review, digest: reviewDigest({ ...review, videoSha256: video.sha256 }) };
  }
  if (!approvedDigest) throw new Error('Review the video and supply the approved digest');
  if (command === 'approve') {
    const { Database } = require('./database/db');
    const { PublishingSchedulingAgent } = require('./agents/publishing-scheduling-agent');
    const db = new Database();
    try {
      await db.initialize();
      const agent = new PublishingSchedulingAgent(db);
      const result = await agent.approveContent(file, { ...review, approvedDigest });
      return { id: result.id, status: result.status, privateUploadAt: result.publishTime };
    } finally {
      await db.close();
    }
  }
  const { CredentialManager } = require('./utils/credential-manager');
  const credentials = new CredentialManager();
  if (!(await credentials.initialize())) throw new Error('Check your local credentials before uploading');
  return uploadPrivate({ ...review, approvedDigest, videoPath: file, youtube: credentials.getYouTubeClient() });
}

if (require.main === module) {
  main(process.argv.slice(2)).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
    // SDK errors can carry token-bearing request details. Never dump them.
    console.error(error.response || error.config ? 'Provider request failed. Check authorization and Studio.' : error.message);
    process.exitCode = 1;
  });
}
