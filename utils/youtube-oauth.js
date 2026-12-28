'use strict';

const http = require('node:http');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { once } = require('node:events');

const config = path.resolve(__dirname, '../config');
const channelPattern = /^UC[\w-]{22}$/;
const scopes = ['youtube.readonly', 'youtube.upload'].map(s => 'https://www.googleapis.com/auth/' + s);
const analyticsScope = 'https://www.googleapis.com/auth/yt-analytics.readonly';

async function readJson(file) {
  let body;
  try {
    body = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('Could not read the local connection file');
  }
  try {
    const obj = JSON.parse(body);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error();
    return obj;
  } catch {
    throw new Error('Invalid local configuration. Check the JSON file.');
  }
}

async function saveJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(tmp, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

function validateClient(client) {
  if (typeof client?.client_id !== 'string' || !/^[\w-]+\.apps\.googleusercontent\.com$/.test(client.client_id) ||
      typeof client.client_secret !== 'string' || !client.client_secret.trim()) {
    throw new Error('Select a Google Desktop app client JSON file');
  }
  return { client_id: client.client_id, client_secret: client.client_secret };
}

async function readConnection(directory = config) {
  const connection = await readJson(path.join(directory, 'youtube.private.json'));
  if (!connection) return null;
  validateClient(connection.client);
  if (!channelPattern.test(connection.channelId) || typeof connection.tokens?.refresh_token !== 'string' ||
      !connection.tokens.refresh_token) throw new Error('Reconnect the YouTube channel');
  return connection;
}

async function channelInfo(youtube, expected) {
  let data;
  try {
    ({ data } = await youtube.channels.list({ part: ['id', 'snippet'], mine: true, maxResults: 2 },
      { timeout: 20000, retry: false }));
  } catch {
    throw new Error('YouTube channel verification failed. Check authorization and API access.');
  }
  const channel = data?.items?.[0];
  if (data?.items?.length !== 1 || data.nextPageToken || !channelPattern.test(channel?.id) ||
      (expected && expected !== channel.id)) {
    throw new Error('The authorized YouTube channel does not uniquely match the selection');
  }
  return { channelId: channel.id, title: String(channel.snippet?.title || '') };
}

async function consentCode(google, client, requested, show, timeout) {
  const state = randomBytes(32).toString('base64url');
  const server = http.createServer({ requestTimeout: 10000, headersTimeout: 10000 });
  let timer;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const redirect = origin + '/';
    const auth = new google.auth.OAuth2(client.client_id, client.client_secret, redirect);
    const { codeVerifier, codeChallenge } = await auth.generateCodeVerifierAsync();
    const link = auth.generateAuthUrl({
      access_type: 'offline', scope: requested, prompt: 'select_account consent', state,
      code_challenge: codeChallenge, code_challenge_method: 'S256'
    });
    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('YouTube sign-in timed out')), timeout);
      server.on('error', reject);
      let consumed = false;
      server.on('request', (req, res) => {
        const reply = (status, message) => {
          res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'", Connection: 'close' });
          res.end(message);
        };
        if (consumed || req.method !== 'GET' || req.headers.host !== origin.slice(7) || !req.url.startsWith('/?')) {
          return reply(404, 'Unknown request.');
        }
        const params = new URL(req.url, origin).searchParams;
        if (params.getAll('state').length !== 1 || params.get('state') !== state) {
          return reply(400, 'This request does not match the current sign-in.');
        }
        consumed = true;
        if (params.has('error') || params.getAll('code').length !== 1 || !params.get('code')) {
          reply(400, 'Sign-in was not completed. Return to the terminal.');
          reject(new Error('YouTube authorization was cancelled or incomplete'));
          return;
        }
        reply(200, 'Response received. Return to the terminal to verify the channel.');
        resolve(params.get('code'));
      });
      Promise.resolve(show(link)).catch(reject);
    });
    return { auth, code, codeVerifier, redirect_uri: redirect };
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}

async function connect({ clientFile, expected, confirm, analytics = false, directory = config, google,
  show = url => console.log('Open this link in a browser on this computer\n' + url), timeout = 300000 }) {
  if (expected && !channelPattern.test(expected)) throw new Error('Use a 24-character YouTube channel ID starting with UC');
  if (!clientFile) throw new Error('Provide a Google Desktop app client JSON path');
  const client = validateClient((await readJson(clientFile))?.installed);
  const existing = await readConnection(directory);
  if (existing && expected && existing.channelId !== expected) {
    throw new Error('This installation is connected to a different YouTube channel');
  }
  const requested = analytics ? [...scopes, analyticsScope] : [...scopes];
  google ||= require('googleapis').google;
  const { auth, ...exchange } = await consentCode(google, client, requested, show, timeout);
  let tokens;
  try {
    ({ tokens } = await auth.getToken(exchange));
  } catch {
    throw new Error('Google could not complete authorization. Check the Desktop client and retry sign-in.');
  }
  const granted = new Set(String(tokens?.scope || '').split(/\s+/));
  if (!tokens?.refresh_token || !tokens.access_token || !requested.every(s => granted.has(s))) {
    throw new Error('Missing offline access or a required YouTube permission. No change was saved.');
  }
  auth.setCredentials(tokens);
  const info = await channelInfo(google.youtube({ version: 'v3', auth }), expected || existing?.channelId);
  if (!expected && !existing && !(await confirm?.(info))) throw new Error('Channel was not confirmed. No change was saved.');
  await saveJson(path.join(directory, 'youtube.private.json'), {
    channelId: info.channelId, client, tokens: { refresh_token: tokens.refresh_token, scope: tokens.scope }
  });
  return info;
}

module.exports = { readJson, saveJson, readConnection, channelInfo, connect, scopes };
