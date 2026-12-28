# YouTube Automation Agent

This branch prepares reviewable drafts and uploads approved MP4 files privately. It never schedules public visibility or subscriber notifications. Review the final upload in YouTube Studio before any public release.

## Offline preparation

Install Node.js 24, FFmpeg with libx264 and AAC support, and ffprobe. Run the offline suite without OAuth, paid providers or an npm install.

```sh
node --test test/private-video.test.js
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

## Upload privately

Use a trusted local machine with a persistent data directory. Install the locked dependencies with `npm ci`. Configure OAuth through the existing credential manager in `utils/credential-manager.js`. Ensure the client can read the authorized channel and private videos and upload videos. Keep `config/credentials.json`, `config/tokens.json`, private source assets and review decisions outside version control and protected on disk. The JSON credential files contain plaintext secrets.

Choose one of the following commands.

```sh
# Send a reviewed external render to the approved channel now.
node private-video.js upload preview.mp4 episode.review.json

# Or approve an existing queue entry for the scheduler.
node private-video.js approve SCHEDULE_ID episode.review.json
```

For integration from Node, call `inspectVideo(path)`, `reviewDigest({ videoSha256, channelId, title, description, madeForKids, containsSyntheticMedia })` and `uploadPrivate({ youtube, videoPath, channelId, title, description, madeForKids, containsSyntheticMedia, approvedDigest, receiptDir })` from `utils/private-upload.js`. Pass an OAuth-authorized Google YouTube v3 client and a persistent shared receipt directory. Only trusted code should supply file paths. Store the reviewed digest with the operator identity and approved revision in your own access-controlled review system.

The uploader checks the OAuth channel, sends only a verified snapshot, then reads the exact video ID back to check channel, privacy and processing state. A result with `uploadStatus: "uploaded"` still needs processing. Check the cut, thumbnail and draft captions in Studio. The adapter sends only the video and approved fields. It leaves sidecar files local for review.

## Generate from reviewed copy

The local dashboard and scheduler use one operator-selected file. They never invent a script from a topic. Existing MP4s and the offline renderer above can skip this step.

1. Create a private `script.review.json` with string fields `title`, `description` and `narration`. Use the exact copy to be spoken, with no bracketed placeholders.
2. Run `node private-video.js inspect-script script.review.json` and review every field. After approval, add the printed digest as `approvedScriptDigest` in that file.
3. Configure YouTube and OpenAI credentials. Set `REVIEWED_SCRIPT_FILE` to the absolute path in the project’s `.env` and run `npm start`. The loopback dashboard can trigger generation but cannot set the file, approve a review or publish. Both manual and scheduled rendering can incur provider charges.
4. To enable the daily check at 06:00 server time, set `ENABLE_DAILY_GENERATION=true`. Restart after changing settings. Process variables take precedence over `.env`, then the saved channel configuration supplies missing values. The preferred upload time uses the server time zone.
5. Review the resulting MP4 separately. The queue checks for approved private uploads every 15 minutes.

Each script digest gets one paid generation attempt per database. Before retrying an interrupted attempt, stop the scheduler and reconcile provider charges and existing files. Only an operator can clear the corresponding `generation:<digest>` key in the SQLite `settings` table. Upload receipts are independent and must be retained.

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
