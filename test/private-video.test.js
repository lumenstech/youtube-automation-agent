'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const { DatabaseSync } = require('node:sqlite');
const { inspectVideo, uploadPrivate, reviewDigest } = require('../utils/private-upload');
const { renderVideo } = require('../utils/render-video');

// Silence the application's file logger, leaving media and queue logic intact.
const logger = require.resolve('../utils/logger');
require.cache[logger] = { loaded: true, exports: { Logger: class {
  info() {} error() {} success() {} warn() {}
} } };
const { Database } = require('../database/db');
const { DailyAutomation } = require('../schedules/daily-automation');
const { PublishingSchedulingAgent } = require('../agents/publishing-scheduling-agent');
const { ProductionManagementAgent } = require('../agents/production-management-agent');

const review = { channelId: 'UC1234567890123456789012', title: 'Draft',
  description: 'Review me', madeForKids: false, containsSyntheticMedia: true };
const id = 'vTest123456';
let directory, videoPath, proof, narration, images, approvedDigest;
const temporary = name => path.join(directory, name);
test.before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'test-video-'));
  videoPath = temporary('one video.mp4');
  narration = temporary('speech.wav');
  images = [temporary('first picture.png'), temporary('second.png')];
  for (const [index, image] of images.entries()) {
    await exec('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i',
      'color=c=' + (index ? 'blue' : 'red') + ':s=480x360:d=1', '-threads', '1', '-frames:v', '1', image]);
  }
  await exec('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono',
    '-t', '1', narration]);
  proof = await renderVideo({ images, narration, output: videoPath, portrait: true });
  approvedDigest = reviewDigest({ ...review, videoSha256: proof.sha256 });
});
test.after(() => fs.rm(directory, { recursive: true, force: true }));

function fixture(name) {
  const options = { ...review, approvedDigest, videoPath, receiptDir: temporary(name) };
  const calls = [];
  options.youtube = {
    channels: { list: async () => ({ data: { items: [{ id: review.channelId }] } }) },
    videos: {
      insert: async (request, config) => {
        const chunks = [];
        for await (const chunk of request.media.body) chunks.push(chunk);
        calls.push({ request, config, bytes: Buffer.concat(chunks) });
        return { data: { id } };
      },
      list: async () => ({ data: { items: [{ id, snippet: { channelId: review.channelId },
        status: { privacyStatus: 'private', uploadStatus: 'processed' } }] } })
    }
  };
  return { options, calls };
}

test('renders synchronized portrait audio + video, protects existing outputs and rejects placeholders', async () => {
  assert.equal(proof.width, 1080);
  assert.equal(proof.height, 1920);
  assert.equal(proof.duration, 1);
  await assert.rejects(renderVideo({ images, narration, output: videoPath }), { code: 'EEXIST' });
  await assert.rejects(renderVideo({ images: ['missing.info'], narration, output: videoPath }));
  assert.deepEqual(await inspectVideo(videoPath), proof);
  const file = temporary('fake.mp4');
  await fs.writeFile(file, JSON.stringify({ simulated: true }));
  for (const invalid of [file, 'sim.mp4.assembly.json', 'draft.placeholder', 'audio.info']) {
    await assert.rejects(inspectVideo(invalid));
  }
  await fs.writeFile(file, (await fs.readFile(videoPath)).subarray(0, proof.size / 2));
  await assert.rejects(inspectVideo(file));
  await exec('ffmpeg', ['-v', 'error', '-i', videoPath, '-an', '-c:v', 'copy', '-y', file]);
  await assert.rejects(inspectVideo(file), /synchronized/);
});

test('requires exact review and a single matching channel', async () => {
  const { options, calls } = fixture('fail-closed');
  for (const change of [{ simulated: true }, { approvedDigest: undefined }, { title: 'changed' },
    { description: 'edited' }, { madeForKids: true }, { containsSyntheticMedia: false },
    { videoPath: 'draft.info' }]) {
    await assert.rejects(uploadPrivate({ ...options, ...change }));
  }
  for (const items of [[], [{ id: 'unrelated' }], [{ id: review.channelId }, { id: 'other' }]]) {
    options.youtube.channels.list = async () => ({ data: { items } });
    await assert.rejects(uploadPrivate(options), /authorization/);
  }
  assert.equal(calls.length, 0);
});

test('sends the reviewed bytes privately exactly once, even across restarts', async () => {
  const { options, calls } = fixture('happy');
  const result = await uploadPrivate(options);
  assert.equal(result.id, id);
  assert.equal(result.replayed, false);
  assert.equal((await uploadPrivate(options)).replayed, true);
  assert.equal(calls.length, 1);
  const { request, config, bytes } = calls[0];
  assert.equal(config.retry, false);
  assert.equal(request.notifySubscribers, false);
  assert.equal(request.media.mimeType, 'video/mp4');
  assert.deepEqual(bytes, await fs.readFile(videoPath));
  assert.deepEqual(request.requestBody.status, { privacyStatus: 'private',
    selfDeclaredMadeForKids: false, containsSyntheticMedia: true });
  const edited = { ...options, title: 'Revised' };
  edited.approvedDigest = reviewDigest({ ...edited, videoSha256: proof.sha256 });
  await assert.rejects(uploadPrivate(edited), /different submission/);
  assert.equal(calls.length, 1);
});

test('failed readback preserves the remote ID and repeats only the GET', async () => {
  const { options, calls } = fixture('readback');
  const list = options.youtube.videos.list;
  for (const status of [{ privacyStatus: 'public' }, { privacyStatus: 'private', publishAt: 'later' },
    { privacyStatus: 'private', uploadStatus: 'rejected' }]) {
    options.youtube.videos.list = async () => ({ data: { items: [{ id, snippet: { channelId: review.channelId },
      status: { uploadStatus: 'processed', ...status } }] } });
    await assert.rejects(uploadPrivate(options), /readback failed/);
  }
  options.youtube.videos.list = list;
  assert.equal((await uploadPrivate(options)).replayed, true);
  assert.equal(calls.length, 1);
});

test('ambiguous insert and concurrent retries cannot double submit', async () => {
  const { options } = fixture('ambiguous');
  let count = 0;
  options.youtube.videos.insert = async ({ media }) => {
    count++;
    for await (const chunk of media.body) assert.ok(chunk.length);
    throw new Error('network timeout');
  };
  const results = await Promise.allSettled([uploadPrivate(options), uploadPrivate(options)]);
  assert.ok(results.every(x => x.status === 'rejected'));
  await assert.rejects(uploadPrivate(options), /outcome unknown/);
  assert.equal(count, 1);
});

async function sqlite(t) {
  const store = new DatabaseSync(':memory:');
  t.after(() => store.close());
  const db = new Database();
  db.executeQuery = async (s, args = []) => store.prepare(s).run(...args);
  db.getAllRows = async (s, args = []) => store.prepare(s).all(...args);
  db.getRow = async (s, args = []) => store.prepare(s).get(...args);
  await db.createTables();
  return db;
}

test('production → SQLite review → restart → atomic queue claim → verified private receipt', async t => {
  const db = await sqlite(t);
  const { options, calls } = fixture('queue');
  const production = new ProductionManagementAgent(db, {});
  await production.initialize();
  const script = { title: 'Test', mainContent: { sections: [{ title: 'Sample', content: 'Text' }] } };
  const item = await production.processContent({ media: { images, narration }, strategy: {
    bestPublishTime: new Date(1).toISOString()
  }, script, seo: {} });
  t.after(async () => {
    for (const file of [item.assets.script.originalPath, item.assets.script.ttsPath,
      item.assets.finalVideo.path, item.assets.captions.path]) await fs.unlink(file);
  });
  const video = item.assets.finalVideo;
  assert.equal(video.width, 1920);
  const decision = { ...review, approvedDigest: reviewDigest({ ...review, videoSha256: video.sha256 }) };
  const start = async () => {
    const agent = new PublishingSchedulingAgent(db, { getYouTubeClient: () => options.youtube }, options);
    await agent.initialize();
    return agent;
  };
  const scheduler = await start();
  const entry = await scheduler.scheduleContent(item);
  assert.equal(entry.status, 'needs_review');
  assert.equal(await scheduler.processPublishQueue(), 0);
  await assert.rejects(scheduler.publishContent(item.id));
  await assert.rejects(scheduler.approveContent(entry.id, { ...decision, title: 'Changed' }));
  await scheduler.approveContent(entry.id, decision);
  await scheduler.pauseScheduledContent(entry.id);
  assert.equal(await scheduler.processPublishQueue(), 0);
  await scheduler.resumeScheduledContent(entry.id);
  const other = await start();
  const counts = await Promise.all([scheduler.processPublishQueue(), other.processPublishQueue()]);
  assert.equal(counts[0] + counts[1], 1);
  assert.equal(await other.processPublishQueue(), 0);
  assert.equal(calls.length, 1);
  const saved = await db.getRow('SELECT * FROM publish_schedule WHERE id=?', [entry.id]);
  assert.equal(saved.youtube_id, id);
  assert.equal(saved.status, 'uploaded_private');
  assert.equal(saved.published_at, null);
  assert.equal(JSON.parse(saved.metadata).receipt.videoSha256, video.sha256);
  const automation = new DailyAutomation({ publishing: other }, db);
  await automation.logAutomationEvent('queue_processing', 'success', { privateUploadCount: 1 });
  assert.equal((await db.getRow('SELECT COUNT(*) n FROM automation_events')).n, 1);
});
