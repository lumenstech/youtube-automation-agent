'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const os = require('node:os');
const fs = require('node:fs/promises');
const path = require('node:path');
const { readConnection, saveJson, connect, scopes } = require('../utils/youtube-oauth');

const channel = 'UC1234567890123456789012';
const other = 'UC0000000000000000000000';
const desktop = { installed: { client_id: 'demo.apps.googleusercontent.com', client_secret: 'dummy-test-input' } };
const fileName = 'youtube.private.json';
const validateSdk = process.env.CHECK_GOOGLE_SDK === '1';

if (validateSdk) test('offline dashboard starts with no Google or paid credentials and disables the upload scheduler', async t => {
  const prior = process.env.MEDIA_MODE;
  t.after(() => {
    if (prior === undefined) delete process.env.MEDIA_MODE;
    else process.env.MEDIA_MODE = prior;
  });
  process.env.MEDIA_MODE = 'offline';
  const { CredentialManager } = require('../utils/credential-manager');
  const { YouTubeAutomationAgent } = require('../index');
  const { DailyAutomation } = require('../schedules/daily-automation');
  const app = new YouTubeAutomationAgent();
  app.credentials = new CredentialManager();
  app.credentials.loadCredentials = async () => assert.fail('offline startup accessed credentials');
  app.credentials.getYouTubeClient = () => assert.fail('offline startup requested a channel');
  assert.equal(await app.credentials.validateAll(), true);
  await app.credentials.runSetupWizard();
  const empty = async () => [];
  app.db = { getContentHistory: empty, getAnalyticsHistory: empty, getProductionPipeline: empty,
    getKeywordHistory: empty, getPublishQueue: empty, getUpcomingSchedule: empty };
  await app.initializeAgents();
  assert.equal(app.agents.publishing.youtube, null);
  assert.equal(app.agents.analytics.youtube, null);
  const scheduler = new DailyAutomation(app.agents, app.db);
  t.after(() => { for (const task of scheduler.scheduledTasks.values()) task.stop(); });
  await scheduler.setupScheduledTasks();
  assert.deepEqual([...scheduler.scheduledTasks.keys()], ['daily-content-generation']);
  app.setupAPI();
  const server = app.app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await require('node:events').once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.mediaMode, 'offline');
  assert.equal((await fetch(base + '/publish/test', { method: 'POST' })).status, 403);
  process.env.MEDIA_MODE = 'local';
  app.credentials.loadCredentials = async () => { app.credentials.privateYouTube = { channelId: channel }; };
  app.credentials.loadTokens = async () => {};
  assert.equal(await app.credentials.validateAll(), true);
});

if (validateSdk) test('setup requests only channels and services used in the selected mode', async t => {
  const prior = process.env.MEDIA_MODE;
  t.after(() => {
    if (prior === undefined) delete process.env.MEDIA_MODE;
    else process.env.MEDIA_MODE = prior;
  });
  const { CredentialManager } = require('../utils/credential-manager');
  for (const mode of ['offline', 'local', 'provider']) {
    process.env.MEDIA_MODE = mode;
    const manager = new CredentialManager();
    const steps = [];
    for (const method of ['loadCredentials','loadTokens','setupChannelConfig','setupContentConfig']) {
      manager[method] = async () => {};
    }
    manager.setupYouTubeCredentials = async () => steps.push('channel');
    manager.getYouTubeClient = () => ({ channels: { list: async () => steps.push('check') } });
    if (mode === 'provider') {
      await assert.rejects(manager.runSetupWizard(), /MEDIA_MODE/);
      await assert.rejects(manager.testConnections(), /MEDIA_MODE/);
      await assert.rejects(manager.validateAll(), /MEDIA_MODE/);
    } else {
      await manager.runSetupWizard();
    }
    assert.deepEqual(steps, mode === 'local' ? ['channel', 'check'] : []);
  }
});

class OfflineOAuth {
  constructor(id, secret, redirect) { this.redirectUri = redirect; }
  async generateCodeVerifierAsync() {
    const codeVerifier = randomBytes(48).toString('base64url');
    return { codeVerifier, codeChallenge: createHash('sha256').update(codeVerifier).digest('base64url') };
  }
  generateAuthUrl(params) {
    const query = new URLSearchParams({ ...params, scope: params.scope.join(' '), redirect_uri: this.redirectUri });
    return 'https://accounts.google.com/o/oauth2/v2/auth?' + query;
  }
  setCredentials(value) { this.credentials = value; }
}

async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'media-connect-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const clientFile = path.join(directory, 'desktop.json');
  await saveJson(clientFile, desktop);
  const results = { exchanges: 0, checks: 0 };
  const base = validateSdk ? require('googleapis').google.auth.OAuth2 : OfflineOAuth;
  const google = {
    auth: { OAuth2: class extends base {
      async getToken(values) {
        results.exchanges++;
        results.exchange = values;
        if (options.exchangeFailure) throw new Error('hidden-test-value');
        return { tokens: { access_token: 'not-stored', refresh_token: 'offline-test', scope: scopes.join(' '), ...options.tokens } };
      }
    } },
    youtube({ auth }) {
      return { channels: { async list({ mine }) {
        assert.equal(mine, true);
        assert.equal(auth.credentials.access_token, 'not-stored');
        results.checks++;
        return { data: options.data || { items: [{ id: channel, snippet: { title: 'Private test' } }] } };
      } } };
    }
  };
  const show = async link => {
    const url = new URL(link);
    assert.equal(url.hostname, 'accounts.google.com');
    const params = url.searchParams;
    results.params = params;
    const target = new URL(params.get('redirect_uri'));
    assert.equal(target.hostname, '127.0.0.1');
    assert.ok(target.port);
    target.searchParams.set('state', 'wrong');
    target.searchParams.set('code', 'ignored');
    const invalid = await fetch(target);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.headers.get('cache-control'), 'no-store');
    if (options.timeout) return;
    target.searchParams.set('state', params.get('state'));
    target.searchParams.set('code', 'temporary');
    if (options.denied) target.searchParams.set('error', 'denied');
    results.callback = fetch(target);
  };
  return { results, input: { google, clientFile, directory, expected: channel, show } };
}

test('browser callback, desktop PKCE and private persistent refresh grant', async t => {
  const { input, results } = await fixture(t);
  assert.deepEqual(await connect(input), { channelId: channel, title: 'Private test' });
  const response = await results.callback;
  assert.equal(response.status, 200);
  assert.doesNotMatch(await response.text(), /temporary|offline-test/);
  const { params, exchange } = results;
  assert.equal(results.exchanges, 1);
  assert.equal(results.checks, 1);
  assert.equal(exchange.code, 'temporary');
  assert.equal(exchange.redirect_uri, params.get('redirect_uri'));
  assert.equal(params.get('access_type'), 'offline');
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.ok(params.get('state').length >= 40);
  assert.equal(params.get('code_challenge'), createHash('sha256').update(exchange.codeVerifier).digest('base64url'));
  assert.deepEqual(params.get('scope').split(' '), scopes);
  const saved = await readConnection(input.directory);
  assert.equal(saved.channelId, channel);
  assert.equal(saved.tokens.refresh_token, 'offline-test');
  assert.equal(saved.tokens.access_token, undefined);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(path.join(input.directory, fileName))).mode & 0o777, 0o600);
  }
});

test('an operator can choose the channel interactively without guessing an ID', async t => {
  const { input, results } = await fixture(t);
  const result = await connect({ ...input, expected: undefined, confirm: async info => info.channelId === channel });
  assert.equal(result.channelId, channel);
  await results.callback;
});

for (const [name, options, error] of [
  ['denied consent', { denied: true }, /cancelled/],
  ['token exchange failure', { exchangeFailure: true }, /Google could not/],
  ['no upload permission', { tokens: { scope: scopes[0] } }, /permission/],
  ['no refresh token', { tokens: { refresh_token: null } }, /offline/],
  ['wrong channel', { data: { items: [{ id: other }] } }, /does not uniquely match/],
  ['multiple channels', { data: { items: [{ id: channel }], nextPageToken: 'more' } }, /does not uniquely match/]
]) {
  test(name + ' leaves the working connection unchanged', async t => {
    const { input, results } = await fixture(t, options);
    const original = { client: desktop.installed, channelId: channel, tokens: { refresh_token: 'old' } };
    await saveJson(path.join(input.directory, fileName), original);
    await assert.rejects(connect(input), error);
    await results.callback;
    assert.deepEqual(await readConnection(input.directory), original);
    if (options.denied) assert.equal(results.exchanges, 0);
  });
}

test('unconfirmed selection, wrong client type and expired sign-in create no connection', async t => {
  const { input, results } = await fixture(t);
  await assert.rejects(connect({ ...input, expected: '', confirm: async () => false }), /not confirmed/);
  await results.callback;
  await assert.rejects(connect({ ...input, show() {}, timeout: 20 }), /timed out/);
  await saveJson(input.clientFile, { web: desktop.installed });
  await assert.rejects(connect(input), /Desktop app/);
  assert.equal(await readConnection(input.directory), null);
});
