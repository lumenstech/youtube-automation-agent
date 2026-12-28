'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const { DatabaseSync } = require('node:sqlite');
// Use fake clients regardless of the operator's local .env.
process.env.MEDIA_MODE = 'local';
const { inspectVideo, uploadPrivate, reconcilePrivate, reviewDigest } = require('../utils/private-upload');
const { renderVideo } = require('../utils/render-video');

// Silence the application's file logger, leaving media and queue logic intact.
const logger = require.resolve('../utils/logger');
require.cache[logger] = { loaded: true, exports: { Logger: class {
  info() {} error() {} success() {} warn() {} startTimer() { return { end() {} }; }
} } };
const { Database } = require('../database/db');
const { DailyAutomation } = require('../schedules/daily-automation');
const { PublishingSchedulingAgent } = require('../agents/publishing-scheduling-agent');
const { ProductionManagementAgent } = require('../agents/production-management-agent');

const { scriptDigest } = require('../utils/reviewed-script');
const { ScriptWriterAgent, generateReviewedContent } = require('../agents/script-writer-agent');
const { ContentStrategyAgent } = require('../agents/content-strategy-agent');
const { SEOOptimizerAgent } = require('../agents/seo-optimizer-agent');
const { AnalyticsOptimizationAgent } = require('../agents/analytics-optimization-agent');
const { restoreChannelSettings, nextUploadTime, mediaMode } = require('../utils/channel-settings');
const source = { title: 'Review the measurement', description: 'Read the scale.', narration: 'Check the mark.' };
const signed = { ...source, approvedScriptDigest: scriptDigest(source) };
const review = { channelId: 'UC1234567890123456789012', title: 'Draft',
  description: 'https://partwall.com/?utm_content=nyc01_long\n\nReview me', madeForKids: false, containsSyntheticMedia: true };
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
        return { data: { id, status: { containsSyntheticMedia: request.requestBody.status.containsSyntheticMedia } } };
      },
      list: async () => ({ data: { items: [{ id, snippet: { channelId: review.channelId, title: review.title,
        description: review.description.replace(/\n/g, '\r\n') },
        status: { privacyStatus: 'private', uploadStatus: 'processed', selfDeclaredMadeForKids: review.madeForKids } }] } })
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

test('fragmented browser-style MP4 validates and streams the reviewed bytes privately', async () => {
  const file = temporary('browser.mp4');
  await exec('ffmpeg', ['-v', 'error', '-nostdin', '-i', videoPath, '-c', 'copy',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof', file]);
  const fragment = await inspectVideo(file);
  assert.equal(fragment.width, proof.width);
  assert.equal(fragment.height, proof.height);
  assert.ok(Math.abs(fragment.duration - proof.duration) < 0.5);
  const { options, calls } = fixture('fragmented');
  await uploadPrivate({ ...options, videoPath: file,
    approvedDigest: reviewDigest({ ...review, videoSha256: fragment.sha256 }) });
  assert.equal(calls.length, 1);
  const bytes = await fs.readFile(file);
  assert.deepEqual(calls[0].bytes, bytes);
  await fs.writeFile(file, bytes.subarray(0, Math.floor(bytes.length / 2)));
  await assert.rejects(inspectVideo(file));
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

test('rejects changed campaign text or audience and only repeats readback', async () => {
  const { options, calls } = fixture('metadata');
  const list = options.youtube.videos.list;
  for (const change of [
    v => { v.snippet.description = 'Review me'; },
    v => { v.snippet.description = review.description.replace('nyc01_long', 'nyc01_short'); },
    v => { v.snippet.title = 'A different title'; },
    v => { v.status.selfDeclaredMadeForKids = true; },
    v => { delete v.status.selfDeclaredMadeForKids; }
  ]) {
    options.youtube.videos.list = async () => {
      const response = await list();
      change(response.data.items[0]);
      return response;
    };
    await assert.rejects(uploadPrivate(options), /readback failed/);
  }
  options.youtube.videos.list = list;
  assert.equal((await uploadPrivate(options)).replayed, true);
  assert.equal(calls.length, 1);
});

test('a missing or conflicting positive disclosure stays on hold across retries', async () => {
  for (const echoed of [false, undefined]) {
    const { options, calls } = fixture('disclosure-' + echoed);
    const insert = options.youtube.videos.insert;
    options.youtube.videos.insert = async (...args) => {
      const response = await insert(...args);
      response.data.status.containsSyntheticMedia = echoed;
      return response;
    };
    for (let i = 0; i < 2; i++) await assert.rejects(uploadPrivate(options), /disclosure mismatch/);
    assert.equal(calls.length, 1);
  }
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

test('interrupted uploads stay visible and recover only from a matching durable receipt', async t => {
  const db = await sqlite(t);
  const { options, calls } = fixture('restart');
  const scheduler = new PublishingSchedulingAgent(db, { getYouTubeClient: () => options.youtube }, options);
  await scheduler.initialize();
  await db.executeQuery("INSERT INTO productions(id, status) VALUES ('restart', 'ready')");
  const entry = await db.saveScheduleEntry({ productionId: 'restart', title: review.title, priority: 1,
    publishTime: new Date(1).toISOString(), status: 'scheduled',
    metadata: { video: proof, review: { ...review, approvedDigest } } });
  await db.claimScheduleEntry(entry);
  assert.equal((await db.getUpcomingSchedule())[0].status, 'uploading');
  assert.equal((await scheduler.getUpcomingSchedule())[0].status, 'uploading');
  assert.equal(await scheduler.processPublishQueue(), 0);
  await assert.rejects(scheduler.reconcileContent(entry.id), { code: 'ENOENT' });
  await fs.mkdir(options.receiptDir);
  const file = path.join(options.receiptDir, review.channelId + '-' + proof.sha256 + '.json');
  const receipt = { digest: approvedDigest, state: 'submitted', id };
  for (const bad of [{ state: 'submitting' }, { digest: '0'.repeat(64) }, { id: 'x' }, { disclosureMismatch: true }]) {
    await fs.writeFile(file, JSON.stringify({ ...receipt, ...bad }));
    await assert.rejects(scheduler.reconcileContent(entry.id));
  }
  await fs.writeFile(file, JSON.stringify(receipt));
  const list = options.youtube.videos.list;
  options.youtube.videos.list = async () => ({ data: { items: [] } });
  await assert.rejects(scheduler.reconcileContent(entry.id), /readback failed/);
  assert.equal((await db.getUpcomingSchedule())[0].status, 'uploading');
  options.youtube.videos.list = list;
  const saved = await scheduler.reconcileContent(entry.id);
  assert.equal(saved.status, 'uploaded_private');
  assert.equal(saved.metadata.receipt.replayed, true);
  assert.equal(saved.youtubeId, id);
  assert.equal((await db.getUpcomingSchedule()).length, 0);
  await assert.rejects(scheduler.reconcileContent(entry.id));
  assert.equal(calls.length, 0);
});

test('visible recovery entries never fill the daily generation buffer', async t => {
  const db = await sqlite(t);
  await db.setSetting('content_buffer_days', '3');
  const upcoming = [{ status: 'uploading' }, { status: 'failed' }, { status: 'failed' }];
  const automation = new DailyAutomation({ publishing: { getUpcomingSchedule: async () => upcoming } }, db);
  assert.equal(await automation.shouldGenerateContentToday(), true);
  upcoming.push(...Array(3).fill({ status: 'scheduled', publishTime: new Date(1).toISOString() }));
  assert.equal(await automation.shouldGenerateContentToday(), true);
  upcoming.push(...Array(3).fill({ status: 'scheduled', publishTime: new Date(Date.now() + 86400000).toISOString() }));
  assert.equal(await automation.shouldGenerateContentToday(), false);
});

test('recovery cannot claim a different review during a provider read', async t => {
  const db = await sqlite(t);
  const { options, calls } = fixture('changed-queue');
  await uploadPrivate(options);
  const agent = new PublishingSchedulingAgent(db, { getYouTubeClient: () => options.youtube }, options);
  await agent.initialize();
  await db.executeQuery("INSERT INTO productions(id, status) VALUES ('changed', 'ready')");
  const entry = await db.saveScheduleEntry({ productionId: 'changed', title: review.title, priority: 1,
    publishTime: new Date(1).toISOString(), status: 'failed',
    metadata: { video: proof, review: { ...review, approvedDigest } } });
  const list = options.youtube.videos.list;
  options.youtube.videos.list = async () => {
    await db.executeQuery("UPDATE publish_schedule SET metadata='{}' WHERE id=?", [entry.id]);
    return list();
  };
  await assert.rejects(agent.reconcileContent(entry.id), /Queue entry changed/);
  assert.equal((await db.getPublishQueue())[0].status, 'failed');
  assert.equal(calls.length, 1);
});

test('production → SQLite review → restart → atomic queue claim → verified private receipt', async t => {
  const db = await sqlite(t);
  const { options, calls } = fixture('queue');
  const production = new ProductionManagementAgent(db, {});
  await production.initialize();
  const script = await new ScriptWriterAgent(db).generateScript({ topic: source.title }, signed);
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

test('offline holds overdue uploads before any API call or queue claim and shows paused entries', async t => {
  const db = await sqlite(t);
  const { options, calls } = fixture('held');
  const prior = process.env.MEDIA_MODE;
  t.after(() => { process.env.MEDIA_MODE = prior; });
  process.env.MEDIA_MODE = 'offline';
  const queue = new PublishingSchedulingAgent(db, {
    getYouTubeClient: () => assert.fail('offline initialization requested YouTube')
  }, options);
  await queue.initialize();
  const decision = { ...review, approvedDigest };
  for (const status of ['scheduled', 'paused']) {
    await db.executeQuery("INSERT INTO productions(id, status) VALUES (?, 'ready')", [status]);
    await db.saveScheduleEntry({ productionId: status, title: review.title, priority: 1,
      publishTime: new Date(1).toISOString(), status, metadata: { video: proof, review: decision } });
  }
  await assert.rejects(uploadPrivate(options), /Offline mode/);
  await assert.rejects(reconcilePrivate({ ...options, videoSha256: proof.sha256, review: decision }), /Offline mode/);
  await assert.rejects(queue.publishContent('scheduled'), /Offline mode/);
  await assert.rejects(queue.reconcileContent('scheduled'), /Offline mode/);
  assert.equal(await queue.processPublishQueue(), 0);
  assert.equal(calls.length, 0);
  for (const list of [await db.getUpcomingSchedule(), await queue.getUpcomingSchedule()]) {
    assert.deepEqual(list.map(e => e.status).sort(), ['paused', 'scheduled']);
  }
});

test('offline mode renders supplied files without contacting a provider or submitting a queued video', async t => {
  const db = await sqlite(t);
  const file = temporary('offline.review.json');
  assert.equal(mediaMode({}), 'local');
  assert.throws(() => mediaMode({ MEDIA_MODE: 'automatic' }), /MEDIA_MODE/);
  const saved = { MEDIA_MODE: process.env.MEDIA_MODE, REVIEWED_SCRIPT_FILE: process.env.REVIEWED_SCRIPT_FILE };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.MEDIA_MODE = 'offline';
  process.env.REVIEWED_SCRIPT_FILE = file;
  const agents = {
    strategy: new ContentStrategyAgent(db, {}), scriptWriter: new ScriptWriterAgent(db),
    thumbnailDesigner: { generateThumbnail: async () => null }, seoOptimizer: new SEOOptimizerAgent(db),
    production: new ProductionManagementAgent(db, { openai: { apiKey: 'unused' } }),
    publishing: new PublishingSchedulingAgent(db)
  };
  await agents.production.initialize();
  assert.equal(agents.production.credentials, undefined);
  const calls = [];
  agents.publishing.processPublishQueue = () => { calls.push('upload'); throw new Error('unexpected'); };
  const automation = new DailyAutomation(agents, db);
  await automation.processPublishQueue();
  const media = { images: images.map(p => path.basename(p)), narration: path.basename(narration), portrait: true };
  for (const invalid of [undefined, null, {}, { ...media, images: [] }, { ...media, narration: 'https://example.invalid/audio.wav' },
    { ...media, images: ['missing.png'] }, { ...media, portrait: 'no' },
    { ...media, voice: 'flite' }, { images: media.images, voice: 'remote' }, { images: media.images }]) {
    await fs.writeFile(file, JSON.stringify({ ...signed, media: invalid }));
    await assert.rejects(generateReviewedContent(agents, db));
  }
  assert.equal((await db.getRow('SELECT COUNT(*) n FROM productions')).n, 0);
  await fs.writeFile(file, JSON.stringify({ ...signed, media, approvedDigest }));
  await automation.runDailyContentGeneration();
  const item = agents.production.pipeline.at(-1);
  assert.equal(item?.status, 'ready');
  t.after(async () => {
    for (const f of [item.assets.script.originalPath, item.assets.script.ttsPath,
      item.assets.finalVideo.path, item.assets.captions.path]) await fs.unlink(f);
  });
  assert.equal(item.assets.finalVideo.height, 1920);
  assert.equal(item.assets.audio.supplied, true);
  assert.equal(item.assets.video.supplied, true);
  const [entry] = await db.getPublishQueue();
  assert.equal(entry.status, 'needs_review');
  assert.equal(entry.metadata.review, undefined);
  assert.deepEqual(calls, []);
  await assert.rejects(generateReviewedContent(agents, db), /already/);
  await assert.rejects(exec(process.execPath, [path.resolve(__dirname, '../private-video.js'),
    'upload', videoPath, file]), /Offline mode cannot contact YouTube/);
});

test('retired generation settings cannot call a service, upload, or claim a script', async t => {
  const old = process.env.MEDIA_MODE;
  t.after(() => { process.env.MEDIA_MODE = old; });
  process.env.MEDIA_MODE = 'provider';
  const { options, calls } = fixture('retired');
  await assert.rejects(uploadPrivate(options), /MEDIA_MODE/);
  await assert.rejects(generateReviewedContent({}, {}), /MEDIA_MODE/);
  await assert.rejects(new ProductionManagementAgent({}).processContent({}), /MEDIA_MODE/);
  assert.equal(calls.length, 0);
  const manifest = require('../package.json');
  const lock = require('../package-lock.json');
  for (const name of ['openai', '@google/generative-ai', 'microsoft-cognitiveservices-speech-sdk', 'replicate']) {
    assert.equal(manifest.dependencies[name], undefined);
    assert.equal(lock.packages['node_modules/' + name], undefined);
  }
});

test('local speech renders reviewed copy without network access and stops at review', async t => {
  const { checkLocalVoice, renderLocalVoice } = require('../utils/ai-video-generator');
  const db = await sqlite(t);
  const file = temporary('voice.review.json');
  const prior = { MEDIA_MODE: process.env.MEDIA_MODE, REVIEWED_SCRIPT_FILE: process.env.REVIEWED_SCRIPT_FILE };
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.MEDIA_MODE = 'offline';
  process.env.REVIEWED_SCRIPT_FILE = file;
  await fs.writeFile(file, JSON.stringify({ ...signed, media: { images, voice: 'flite' } }));
  const agents = {
    strategy: new ContentStrategyAgent(db, {}), scriptWriter: new ScriptWriterAgent(db),
    thumbnailDesigner: { generateThumbnail: async () => null }, seoOptimizer: new SEOOptimizerAgent(db),
    production: new ProductionManagementAgent(db), publishing: new PublishingSchedulingAgent(db)
  };
  await agents.production.initialize();
  t.mock.method(globalThis, 'fetch', () => assert.fail('No network allowed'));
  t.mock.method(require('node:net').Socket.prototype, 'connect', () => assert.fail('No network allowed'));
  const { stdout } = await exec('ffmpeg', ['-hide_banner', '-filters']);
  if (!/\bflite\s/.test(stdout)) {
    await assert.rejects(generateReviewedContent(agents, db), /Local speech needs/);
    assert.equal(await db.getSetting('generation:' + signed.approvedScriptDigest) ?? null, null);
    return;
  }
  await checkLocalVoice();
  await generateReviewedContent(agents, db);
  const item = agents.production.pipeline.at(-1);
  t.after(async () => {
    for (const output of [item.assets.script.originalPath, item.assets.script.ttsPath, item.assets.audio.path,
      item.assets.finalVideo.path, item.assets.captions.path]) await fs.unlink(output);
  });
  assert.equal(item.status, 'ready');
  assert.equal(item.assets.audio.supplied, false);
  assert.match(item.assets.audio.path, /[.]wav$/);
  const wav = await fs.readFile(item.assets.audio.path);
  assert.ok(wav.length > 1000 && wav.subarray(100).some(x => x !== 0));
  assert.ok(item.assets.finalVideo.duration > 0);
  await assert.rejects(renderLocalVoice(source.narration, item.assets.audio.path), { code: 'EEXIST' });
  assert.equal((await db.getPublishQueue())[0].status, 'needs_review');
  assert.equal((await db.getPublishQueue())[0].metadata.review, undefined);
});

test('only approved local copy reaches generation, once per script, including scheduled runs', async t => {
  const db = await sqlite(t);
  const oldMode = process.env.MEDIA_MODE;
  process.env.MEDIA_MODE = 'local';
  t.after(() => {
    if (oldMode === undefined) delete process.env.MEDIA_MODE;
    else process.env.MEDIA_MODE = oldMode;
  });
  const prior = process.env.REVIEWED_SCRIPT_FILE;
  t.after(() => {
    if (prior === undefined) delete process.env.REVIEWED_SCRIPT_FILE;
    else process.env.REVIEWED_SCRIPT_FILE = prior;
  });
  delete process.env.REVIEWED_SCRIPT_FILE;
  const agents = {
    strategy: new ContentStrategyAgent(db, {}),
    scriptWriter: new ScriptWriterAgent(db),
    thumbnailDesigner: { generateThumbnail: async () => null },
    seoOptimizer: new SEOOptimizerAgent(db),
    production: new ProductionManagementAgent(db, {}),
    publishing: new PublishingSchedulingAgent(db)
  };
  await agents.production.initialize();
  await assert.rejects(generateReviewedContent(agents, db), /REVIEWED_SCRIPT_FILE/);
  await assert.rejects(agents.scriptWriter.generateScript({ topic: 'Explainer' }), /REVIEWED_SCRIPT_FILE/);
  const file = temporary('script.review.json');
  process.env.REVIEWED_SCRIPT_FILE = file;
  for (const change of [{ approvedScriptDigest: '' }, { title: 'Edited' }, { description: 'Edited' },
    { narration: 'Unapproved' }, { narration: '[Specific case study]' }, { narration: '{{Person}}' }]) {
    await fs.writeFile(file, JSON.stringify({ ...signed, ...change }));
    await assert.rejects(generateReviewedContent(agents, db), /approval|placeholder/);
  }
  await fs.writeFile(file, JSON.stringify(signed));
  await assert.rejects(generateReviewedContent(agents, db), /requires images/);
  await fs.writeFile(file, JSON.stringify({ ...signed, media: { images, narration } }));
  const { stdout } = await exec(process.execPath, [path.resolve(__dirname, '../private-video.js'), 'inspect-script', file]);
  assert.equal(JSON.parse(stdout).digest, signed.approvedScriptDigest);
  await assert.rejects(generateReviewedContent(agents, db, 'Other'), /differs/);
  const validScript = await agents.scriptWriter.generateScript({ topic: source.title });
  const staleScript = { ...validScript, fullScript: 'Substituted after approval' };
  await assert.rejects(agents.production.processContent({ script: staleScript }), /approval/);
  await assert.rejects(agents.production.processContent({ script: validScript }), /local scene images/);
  assert.equal((await db.getRow('SELECT COUNT(*) n FROM productions')).n, 0);
  const scheduler = new DailyAutomation(agents, db);
  await scheduler.runDailyContentGeneration();
  const item = agents.production.pipeline.at(-1);
  assert.equal(item?.status, 'ready');
  t.after(async () => {
    for (const file of [item.assets.script.originalPath, item.assets.script.ttsPath,
      item.assets.finalVideo.path, item.assets.captions.path]) await fs.unlink(file);
  });
  const [entry] = await db.getPublishQueue();
  assert.equal(entry.status, 'needs_review');
  assert.equal(entry.metadata.seo.title, source.title);
  assert.equal(entry.metadata.seo.description, source.description);
  assert.equal(await fs.readFile(item.assets.script.ttsPath, 'utf8'), source.narration);
  await assert.rejects(generateReviewedContent(agents, db), /already/);
  await assert.rejects(db.claimScript(signed.approvedScriptDigest), /already/);
  assert.equal(item.assets.audio.path, narration);
});

test('channel and scheduling settings survive a restart and privacy remains private', async t => {
  const env = { DEFAULT_PRIVACY_STATUS: 'public', WEBSITE_URL: 'https://example.com' };
  restoreChannelSettings({ channel: { channelName: 'Example', defaultPrivacy: 'public', websiteUrl: 'old' },
    content: { postingFrequency: 'weekly', preferredPostTime: '10:42', competitorChannels: ['a', 'b'] } }, env);
  assert.equal(env.DEFAULT_PRIVACY_STATUS, 'private');
  assert.equal(env.WEBSITE_URL, 'https://example.com');
  assert.equal(env.CHANNEL_NAME, 'Example');
  assert.equal(env.COMPETITOR_CHANNELS, 'a,b');
  const now = new Date(2026, 5, 10, 11);
  const next = new Date(nextUploadTime(env.PREFERRED_POST_TIME, now));
  assert.deepEqual([next.getDate(), next.getHours(), next.getMinutes()], [11, 10, 42]);
  assert.throws(() => nextUploadTime('25:00'), /Invalid/);
  const db = await sqlite(t);
  const prior = process.env.POSTING_FREQUENCY;
  t.after(() => {
    if (prior === undefined) delete process.env.POSTING_FREQUENCY;
    else process.env.POSTING_FREQUENCY = prior;
  });
  process.env.POSTING_FREQUENCY = env.POSTING_FREQUENCY;
  await db.setSetting('last_content_generation', new Date(Date.now() - 2 * 86400000).toISOString());
  const scheduler = new DailyAutomation({ publishing: new PublishingSchedulingAgent(db) }, db);
  assert.equal(await scheduler.shouldGenerateContentToday(), false);
});

test('failed, empty and legacy simulated analytics stay unavailable, real reports survive restart', async t => {
  const db = await sqlite(t);
  const agent = new AnalyticsOptimizationAgent(db);
  agent.youtube = { videos: { list: async () => ({ data: { items: [{
    snippet: { title: 'Draft', description: 'Details' }, contentDetails: { duration: 'PT10S' },
    statistics: { viewCount: '52', likeCount: '3', commentCount: '1' }
  }] } }) } };
  const reports = { query: async () => { throw new Error('Provider error'); } };
  agent.youtubeAnalytics = { reports };
  await assert.rejects(agent.analyzeVideoPerformance(id), /unavailable/);
  assert.equal(await agent.getDemographicsAnalytics(id), null);
  assert.equal(await agent.analyzeThumbnailPerformance(id), null);
  reports.query = async () => ({ data: { rows: [] } });
  await assert.rejects(agent.analyzeVideoPerformance(id), /unavailable/);
  assert.equal((await db.getRow('SELECT COUNT(*) n FROM analytics_reports')).n, 0);
  await db.executeQuery("INSERT INTO analytics_reports(id, video_id, analytics_data) VALUES ('old', 'fake', '{}')");
  await agent.loadHistoricalData();
  assert.deepEqual(await agent.getRecentAnalytics(), {
    available: false, totalVideos: null, averagePerformanceScore: null, topPerformers: [], insights: []
  });
  reports.query = async ({ metrics, dimensions }) => {
    if (metrics === 'viewerPercentage' || metrics.startsWith('impressions')) throw new Error('Unavailable');
    if (metrics.startsWith('estimatedMinutes')) return { data: { rows: [[3, 5, 50]] } };
    return { data: { rows: [[dimensions === 'day' ? '2026-04-15' : 'SEARCH', 12]] } };
  };
  const report = await agent.analyzeVideoPerformance(id);
  assert.equal(report.analytics.views.totalViews, 12);
  assert.equal(report.thumbnailMetrics, null);
  assert.equal(report.analytics.demographics, null);
  const restart = new AnalyticsOptimizationAgent(db);
  await restart.loadHistoricalData();
  const summary = await restart.getRecentAnalytics();
  assert.equal(summary.available, true);
  assert.equal(summary.totalVideos, 1);
  assert.equal(summary.averagePerformanceScore, report.performance.score);
});
