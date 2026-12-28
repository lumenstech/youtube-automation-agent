'use strict';

const { loadReviewedScript, verifyScript } = require('../utils/reviewed-script');
const { mediaMode } = require('../utils/channel-settings');
const { checkLocalVoice } = require('../utils/ai-video-generator');

class ScriptWriterAgent {
  constructor(db) {
    this.db = db;
  }

  async initialize() {
    return true;
  }

  async generateScript(strategy, source) {
    const review = source ?? await loadReviewedScript();
    const fullScript = verifyScript(review);
    if (strategy.topic !== review.title) throw new Error('Requested topic differs from the reviewed title');
    const script = {
      title: review.title,
      description: review.description,
      approvedScriptDigest: review.approvedScriptDigest,
      fullScript,
      mainContent: { sections: [{ title: review.title, content: fullScript }] },
      hook: null,
      introduction: null,
      conclusion: null,
      callToAction: null,
      duration: null,
      tone: null,
      pacing: null,
      keywords: strategy.keywords || [],
      metadata: { strategy, generatedAt: new Date().toISOString() }
    };
    await this.db.saveScript(script);
    return script;
  }
}

// Manual and scheduled runs share the same durable script claim.
async function generateReviewedContent(agents, db, requestedTopic = null) {
  mediaMode();
  const source = await loadReviewedScript();
  if (!source.media) throw new Error('Local rendering requires images and narration');
  if (requestedTopic !== null && requestedTopic !== source.title) {
    throw new Error('Requested topic differs from the reviewed title');
  }
  if (await db.getSetting('generation:' + source.approvedScriptDigest)) {
    throw new Error('This script already has a generation attempt');
  }
  if (source.media.voice === 'flite') await checkLocalVoice();
  const strategy = await agents.strategy.generateContentStrategy(source.title);
  const script = await agents.scriptWriter.generateScript(strategy, source);
  const thumbnail = await agents.thumbnailDesigner.generateThumbnail(script);
  const seo = await agents.seoOptimizer.optimize(script, strategy);
  await db.claimScript(source.approvedScriptDigest);
  const production = await agents.production.processContent({ strategy, script, thumbnail, seo, media: source.media });
  const entry = await agents.publishing.scheduleContent(production);
  await db.setSetting('last_content_generation', new Date().toISOString());
  return { contentId: entry.id, title: script.title, scheduledFor: entry.publishTime };
}

module.exports = { ScriptWriterAgent, generateReviewedContent };
