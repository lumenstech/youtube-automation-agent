# YouTube Automation Agent

This agent renders drafts on your computer with FFmpeg and uploads approved MP4 files privately. All scene images and recordings come from local files. Optional speech synthesis runs on the same computer. It never schedules public visibility or subscriber notifications. Review the final upload in YouTube Studio before any public release.

## Offline preparation

Install Node.js 24, FFmpeg with libx264 and AAC support, and ffprobe. Run the offline suite without OAuth, external generation services or an npm install.

```sh
node --test test/private-video.test.js test/youtube-oauth.test.js
```

The test renders sample media, exercises SQLite transitions, and substitutes a recording stub for the YouTube client. It does not validate live API access.

Use prepared media directly or assemble local PNG/JPEG scenes and WAV, M4A or MP3 narration.

```js
const { renderVideo } = require('./utils/render-video');
const result = await renderVideo({
  images: ['opening.png', 'detail.jpg'], narration: 'voice.wav',
  portrait: true, output: 'preview.mp4'
});
```

The renderer fits each image to the frame, divides narration time across the scenes, encodes H.264/AAC and decodes both tracks before returning a SHA-256 checksum. The destination must be new. Missing images or narration stop the render. For jobs that use `ProductionManagementAgent`, supply a reviewed script from `ScriptWriterAgent`. Trusted Node callers can provide the local assets in `media: { images, narration, portrait }`.

## Review a video

Create a private file named `episode.review.json`. Supply the actual channel ID, title, description and audience and disclosure decisions. This example is illustrative.

```json
{
  "channelId": "UC1234567890123456789012",
  "title": "An original demonstration",
  "description": "A short walkthrough using our own footage.",
  "madeForKids": false,
  "containsSyntheticMedia": true
}
```

```sh
node private-video.js inspect preview.mp4 episode.review.json
```

Watch the entire video. Verify facts, rights, offer links, AI disclosures and audience designation. After approval, add the printed digest as `approvedDigest` in the private JSON file. This checksum binds the approved content, metadata and channel. Only a trusted operator or authenticated application may authorize an upload. A checksum alone cannot establish the identity of the reviewer.

## Connect YouTube on the upload computer

Use Node.js 24, a persistent data directory, FFmpeg and a local browser. Enable the YouTube Data API v3 for the Google project. Keep the Desktop OAuth client JSON outside this checkout. Do not paste codes, passwords or tokens into chat or terminal prompts.

```sh
npm ci
node authenticate.js connect /absolute/path/to/desktop-client.json
node authenticate.js check
```

Open the displayed Google sign-in link on that computer. Choose the intended channel. Confirm its ID in the terminal, then use the returned channel ID in Lumens Media Studio. If you know the ID already, append it to both commands to require an exact match. Sign-in expires after five minutes. Neither command uploads a video. The check queries the channel and current grant. Its result does not prove that YouTube accepted a video.

The sign-in uses a loopback callback with state and PKCE. It requests read and upload access. Add `--analytics` to the connect command if reports are needed. The setup wizard and older auth entry points use this same flow. Calling an older entry point without arguments runs the connection check.

Keep the local config directory private. The client and refresh token are stored as plaintext in `config/youtube.private.json` with owner-only file permissions on POSIX. This file takes precedence over the earlier pair of credential and token files. Reconnection only replaces the same channel after a successful check. Retain the private upload receipt directory. Keep all connection files, receipts, sources and review decisions outside version control.

## Upload privately

Select `MEDIA_MODE=local` for connected uploads. In Lumens Media Studio, export the reviewed MP4 and its matching review JSON. Use their actual file names in the upload command. The private uploader and scheduler share the same connection and duplicate protection.

Choose one of the following commands.

```sh
# Send a reviewed external render to the approved channel now.
node private-video.js upload preview.mp4 episode.review.json

# Or approve an existing queue entry for the scheduler.
node private-video.js approve SCHEDULE_ID episode.review.json
```

For integration from Node, call `inspectVideo(path)`, `reviewDigest({ videoSha256, channelId, title, description, madeForKids, containsSyntheticMedia })` and `uploadPrivate({ youtube, videoPath, channelId, title, description, madeForKids, containsSyntheticMedia, approvedDigest, receiptDir })` from `utils/private-upload.js`. Pass an OAuth-authorized Google YouTube v3 client and a persistent shared receipt directory. Only trusted code should supply file paths. Store the reviewed digest with the operator identity and approved revision in your own access-controlled review system.

The uploader checks the OAuth channel, sends only a verified snapshot, then reads the exact video ID back to check channel, privacy and processing state. A result with `uploadStatus: "uploaded"` still needs processing. Check the cut, thumbnail and draft captions in Studio. The adapter sends only the video and approved fields. It leaves sidecar files local for review.

## Recover a private upload

The uploader checks the saved title, full description (including campaign links), owner audience declaration, channel and privacy. It checks for a conflicting synthetic media disclosure on the write response. YouTube omits that field from video reads. A metadata mismatch keeps the video on hold.

If a scheduled upload stops, find its ID under `/schedule` on the local dashboard. Wait for any active uploader to finish. On the same installation, run the following command for an interrupted or failed entry.

```sh
node private-video.js reconcile SCHEDULE_ID
```

Recovery reads the existing receipt and YouTube record. It cannot send a video or change its visibility. It updates the queue only if the video and review still match. If the receipt is missing, has no confirmed video ID, or records a disclosure conflict, check YouTube Studio directly. Preserve the receipt and hold the upload. For a direct upload with an existing submitted receipt, repeat the original upload command with the same file and review to repeat only the verification.

## Generate from reviewed copy

The local dashboard and scheduler use one operator-selected file. They never invent a script from a topic. Existing MP4s and the offline renderer above can skip this step.

Choose the mode in the project’s private `.env` file and restart after changing it.

| MEDIA_MODE | Render inputs | YouTube |
| --- | --- | --- |
| `offline` | Local images and a recording or local voice | No uploads or analytics jobs |
| `local` | Same local renderer | Connected channel, reviewed private uploads only |

Copy `.env.example` to `.env` before setup to start offline. To preserve existing connected installations, omitting the mode defaults to `local`. The old `provider` value now stops startup. Replace it with `offline` before restarting. No generation keys are required or used, even when present in an older configuration. The Google connection commands remain separate from the scheduler.

The dashboard keeps overdue items visible while offline. Check the queue before reconnecting. An approved scheduled video that has passed its upload time can upload privately on the next connected queue run. Paused and unapproved items stay on hold.

1. Create a private `script.review.json` with string fields `title`, `description` and `narration`. Use the exact spoken copy. Include a `media` object as shown below. File paths resolve relative to the script file.
2. Run `node private-video.js inspect-script script.review.json` and review every field. After approval, add the printed digest as `approvedScriptDigest` in that file.
3. Run `npm ci` once. Set `REVIEWED_SCRIPT_FILE` to the absolute path in the project’s `.env` and run `npm start`. The loopback dashboard can trigger generation but cannot set the file, approve a review or publish.
4. To enable the daily check at 06:00 server time, set `ENABLE_DAILY_GENERATION=true`. Restart after changing settings. Process variables take precedence over `.env`, then the saved channel configuration supplies missing values. The preferred upload time uses the server time zone.
5. Review the resulting MP4 separately. Changing the artwork or voice track requires a fresh video review. The script digest covers the copy only. In connected modes the queue checks for approved private uploads every 15 minutes.

```json
{
  "title": "Which four apartments need covers first?",
  "description": "Compare a single delivery with a split order.",
  "narration": "Ask for a separate price for the four that need to arrive early.",
  "media": {
    "images": ["room.png", "worksheet.jpg"],
    "narration": "voice.wav",
    "portrait": true
  }
}
```

For a computer-generated English voice, replace the `"narration": "voice.wav"` field inside `media` with `"voice": "flite"`. Keep the top-level narration text. The renderer speaks the approved text with FFmpeg’s local Flite `slt` voice. A missing voice stops preparation before the script is claimed. You can supply a local WAV, M4A or MP3 recording instead. Review timing and pronunciation in the resulting draft. Nothing falls back to a cloud service.

Each script digest gets one generation attempt per database. Before retrying an interrupted attempt, stop the scheduler and check existing files. Only an operator can clear the corresponding `generation:<digest>` key in the SQLite `settings` table. Upload receipts are independent and must be retained.

## Queue and recovery

Legacy unreviewed entries are held. Re-render old simulated outputs before reviewing. The dashboard uses only recent reports marked as retrieved from YouTube. If reports are missing or inaccessible, metrics are unavailable. The local score uses observed views, retention and engagement.

All senders for a given channel must share one durable filesystem supporting exclusive file creation and atomic rename. The default receipt directory is `data/private-uploads/`. Do not rotate or delete receipts during normal operations.

- An accepted video ID is stored before readback. Repeating the same submission only checks that ID.
- A changed review or different title for the same submitted file is blocked. Edit the existing upload in Studio.
- An unresolved claim or a queue entry left in `uploading` needs manual reconciliation with the actual channel. Do not blindly resubmit. If no upload exists, retain a backup of the claim before an operator resets the attempt.
- After a failed attempt, reapprove the exact review to retry validation or readback. Reverting code alone does not remove private uploads. Stop the scheduler first and keep the receipts and database together.

References include the YouTube API documentation for [inserting videos](https://developers.google.com/youtube/v3/docs/videos/insert) and [reading a private video](https://developers.google.com/youtube/v3/docs/videos/list).

## License

[MIT](LICENSE)
