'use strict';

const { createInterface } = require('node:readline/promises');
const path = require('node:path');
const { connect, readConnection, readJson, channelInfo, scopes } = require('./utils/youtube-oauth');

async function confirm({ channelId, title }) {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const label = JSON.stringify(title).replace(/[\u007f-\u009f]/g, '');
    return (await rl.question('Confirm ' + label + ' by entering its channel ID ' + channelId + '\n')).trim() === channelId;
  } finally {
    rl.close();
  }
}

async function check(expected) {
  const saved = await readConnection();
  let client = saved?.client, tokens = saved?.tokens;
  if (!saved) {
    client = (await readJson(path.join(__dirname, 'config/credentials.json')))?.youtube;
    tokens = (await readJson(path.join(__dirname, 'config/tokens.json')))?.youtube;
  }
  if (!client || !tokens?.refresh_token) throw new Error('No offline YouTube connection. Run node authenticate.js connect with the Desktop client JSON path.');
  if (saved && expected && expected !== saved.channelId) throw new Error('Unexpected channel for this installation');
  const { google } = require('googleapis');
  const auth = new google.auth.OAuth2(client.client_id, client.client_secret);
  auth.setCredentials(tokens);
  const channel = await channelInfo(google.youtube({ version: 'v3', auth }), expected || saved?.channelId);
  const token = await auth.getAccessToken();
  const details = await auth.getTokenInfo(token.token);
  const granted = new Set(details.scopes);
  if (!scopes.every(s => granted.has(s) || granted.has('https://www.googleapis.com/auth/youtube'))) {
    throw new Error('The active Google grant is missing YouTube read or upload access');
  }
  return { ...channel, offlineAccess: true, permissionsChecked: true, uploaded: false };
}

async function authenticate(args = process.argv.slice(2)) {
  const analytics = args.includes('--analytics');
  const [command = 'check', file, expected, extra] = args.filter(x => x !== '--analytics');
  if (command === 'check' && !expected && !analytics) return check(file);
  if (command !== 'connect' || extra) throw new Error('Use connect DESKTOP.json [CHANNEL_ID] [--analytics] or check [CHANNEL_ID]');
  const info = await connect({ clientFile: file, expected, analytics, confirm });
  return { ...info, connected: true, uploaded: false };
}

function cli() {
  authenticate().then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
    const safe = error.response || error.config || error.request || error.code;
    console.error(safe ? 'Authorization check failed. Check local dependencies, connection and channel permissions.' : error.message);
    process.exitCode = 1;
  });
}

if (require.main === module) cli();
module.exports = { authenticate, confirm, cli };
