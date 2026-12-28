'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { createReadStream, constants, promises: fs } = require('node:fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { requireYouTube } = require('./channel-settings');

const run = promisify(execFile);
const videoId = /^[\w-]{11}$/;
const sha = /^[a-f0-9]{64}$/;
const channel = /^UC[\w-]{22}$/;
const defaultReceipts = path.resolve(__dirname, '../data/private-uploads');

async function regularMp4(file) {
  if (typeof file !== 'string' || !/\.mp4$/i.test(file)) throw new Error('A real local MP4 is required');
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size < 12) throw new Error('Expected a nonempty regular MP4 file');
  return stat;
}

async function inspectVideo(videoPath) {
  const { size } = await regularMp4(videoPath);
  const file = path.resolve(videoPath);
  const opts = { timeout: 20 * 60 * 1000, maxBuffer: 1024 * 1024 };
  const input = ['-protocol_whitelist', 'file', '-f', 'mov', '-i', file];
  // Browser-produced fragmented MP4s often omit nb_frames in their headers.
  // Count actual packets in each track and still require a complete decode.
  const { stdout, stderr } = await run('ffprobe', ['-v', 'error', ...input, '-count_packets', '-show_entries',
    'format=duration:stream=codec_type,codec_name,width,height,duration,nb_read_packets', '-of', 'json'], opts);
  if (stderr.trim()) throw new Error('Invalid MP4 packet data');
  const { streams, format } = JSON.parse(stdout);
  const video = streams.find(s => s.codec_type === 'video');
  const audio = streams.find(s => s.codec_type === 'audio');
  if (streams.length !== 2 || video?.codec_name !== 'h264' || audio?.codec_name !== 'aac' ||
      !(video.width > 0 && video.height > 0 && Number(format.duration) > 0) ||
      !streams.every(s => Number(s.nb_read_packets) > 0 && Number(s.duration) > 0 &&
        Math.abs(Number(s.duration) - Number(format.duration)) <= 0.5)) {
    throw new Error('MP4 requires synchronized H.264 video and AAC audio');
  }
  // Decode both tracks all the way through. A playable header alone is insufficient.
  await run('ffmpeg', ['-v', 'error', '-nostdin', '-xerror', '-abort_on', 'empty_output_stream',
    ...input, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-'], opts);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return { sha256: hash.digest('hex'), size, duration: Number(format.duration),
    width: video.width, height: video.height };
}

// This binds a trusted review to the bytes and all outbound metadata.
// Approval is provided by the caller's trusted operator / authenticated review system.
function reviewDigest({ videoSha256, channelId, title, description, madeForKids, containsSyntheticMedia }) {
  if (typeof videoSha256 !== 'string' || !sha.test(videoSha256) ||
      typeof channelId !== 'string' || !channel.test(channelId) ||
      typeof title !== 'string' || !title.trim() || [...title].length > 100 ||
      typeof description !== 'string' || Buffer.byteLength(description) > 5000 ||
      /[<>\x00]/.test(title + description) ||
      typeof madeForKids !== 'boolean' || typeof containsSyntheticMedia !== 'boolean') {
    throw new Error('Invalid review metadata, missing channel or disclosure decision');
  }
  return createHash('sha256').update(JSON.stringify([
    'private-upload-v1', videoSha256, channelId, title, description, madeForKids, containsSyntheticMedia
  ])).digest('hex');
}

async function confirmOwner(youtube, channelId) {
  const mine = await youtube.channels.list({ part: ['id'], mine: true, maxResults: 2 });
  if (mine.data?.items?.length !== 1 || mine.data.items[0]?.id !== channelId || mine.data.nextPageToken) {
    throw new Error('YouTube authorization does not uniquely match the approved channel');
  }
}

async function submittedId(receipt, digest) {
  const existing = JSON.parse(await fs.readFile(receipt, 'utf8'));
  if (existing.digest !== digest) throw new Error('This video already has a different submission');
  if (existing.state !== 'submitted' || typeof existing.id !== 'string' || !videoId.test(existing.id)) {
    throw new Error('Upload in progress or outcome unknown; reconcile in Studio before retrying');
  }
  if (existing.disclosureMismatch) throw new Error('Synthetic media disclosure mismatch. Check YouTube Studio.');
  return existing.id;
}

async function verifyPrivate(youtube, id, review) {
  const { data } = await youtube.videos.list({ id: [id], part: ['snippet', 'status'] });
  const video = data?.items?.[0];
  if (data?.items?.length !== 1 || video?.id !== id || video?.snippet?.channelId !== review.channelId ||
      video?.status?.privacyStatus !== 'private' || video.status.publishAt ||
      !['uploaded', 'processed'].includes(video.status.uploadStatus)) {
    throw new Error('Private upload readback failed; reconcile in Studio');
  }
  const description = video.snippet.description;
  if (video.snippet.title !== review.title || typeof description !== 'string' ||
      description.replace(/\r\n/g, '\n') !== review.description.replace(/\r\n/g, '\n') ||
      video.status.selfDeclaredMadeForKids !== review.madeForKids) {
    throw new Error('Private upload readback failed. Check title, description, campaign link and audience in Studio.');
  }
  return video.status.uploadStatus;
}

async function reconcilePrivate({ youtube, receiptDir = defaultReceipts, videoSha256, review }) {
  requireYouTube();
  const digest = reviewDigest({ ...review, videoSha256 });
  if (digest !== review.approvedDigest) throw new Error('Scheduled review has changed');
  const receipt = path.join(receiptDir, review.channelId + '-' + videoSha256 + '.json');
  const id = await submittedId(receipt, digest);
  await confirmOwner(youtube, review.channelId);
  const uploadStatus = await verifyPrivate(youtube, id, review);
  return { id, privacyStatus: 'private', uploadStatus, videoSha256, replayed: true };
}

async function uploadPrivate({ youtube, videoPath, channelId, title, description, madeForKids,
  containsSyntheticMedia, approvedDigest, receiptDir = defaultReceipts, simulated = false }) {
  requireYouTube();
  if (simulated || typeof approvedDigest !== 'string' || !sha.test(approvedDigest)) {
    throw new Error('A reviewed real MP4 is required');
  }
  await regularMp4(videoPath);
  // The sender gets a snapshot, so replacing a mutable render between validation and
  // upload cannot change the reviewed bytes.
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'private-video-'));
  try {
    const file = path.join(dir, 'reviewed.mp4');
    await fs.copyFile(videoPath, file, constants.COPYFILE_EXCL);
    const { sha256: videoSha256 } = await inspectVideo(file);
    const digest = reviewDigest({ videoSha256, channelId, title, description, madeForKids, containsSyntheticMedia });
    if (digest !== approvedDigest) throw new Error('Reviewed video or metadata has changed');
    await confirmOwner(youtube, channelId);
    await fs.mkdir(receiptDir, { recursive: true, mode: 0o700 });
    const receipt = path.join(receiptDir, channelId + '-' + videoSha256 + '.json');
    let replayed = false;
    let id;
    try {
      // Exactly one sender per channel and file on a shared persistent filesystem.
      // Never automatically clear a claim after an ambiguous response or crash.
      await fs.writeFile(receipt, JSON.stringify({ digest, state: 'submitting' }), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      id = await submittedId(receipt, digest);
      replayed = true;
    }
    if (!replayed) {
      const body = createReadStream(file);
      let disclosureMismatch;
      try {
        const response = await youtube.videos.insert({
          part: ['snippet', 'status'], notifySubscribers: false,
          requestBody: {
            snippet: { title, description },
            status: { privacyStatus: 'private', selfDeclaredMadeForKids: madeForKids, containsSyntheticMedia }
          },
          media: { mimeType: 'video/mp4', body }
        }, { retry: false });
        id = response.data?.id;
        if (typeof id !== 'string' || !videoId.test(id)) throw new Error('Missing upload ID');
        const disclosure = response.data.status?.containsSyntheticMedia;
        disclosureMismatch = disclosure !== containsSyntheticMedia && (containsSyntheticMedia || disclosure !== undefined);
      } catch {
        throw new Error('Upload outcome unknown; reconcile in Studio before retrying');
      } finally {
        body.destroy();
      }
      // Persist the ID before the readback. Retrying a failed read only repeats the read.
      const next = receipt + '.' + randomUUID();
      await fs.writeFile(next, JSON.stringify({ digest, id, state: 'submitted', disclosureMismatch }), { mode: 0o600, flag: 'wx' });
      await fs.rename(next, receipt);
      if (disclosureMismatch) throw new Error('Synthetic media disclosure mismatch. Check YouTube Studio.');
    }
    const uploadStatus = await verifyPrivate(youtube, id, { channelId, title, description, madeForKids });
    return { id, privacyStatus: 'private', uploadStatus, videoSha256, replayed };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

module.exports = { inspectVideo, reviewDigest, uploadPrivate, reconcilePrivate };
