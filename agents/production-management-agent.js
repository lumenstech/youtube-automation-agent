const path = require('path');
const fs = require('fs').promises;
const { Logger } = require('../utils/logger');
const { verifyScript } = require('../utils/reviewed-script');
const { renderLocalVoice } = require('../utils/ai-video-generator');
const { renderVideo } = require('../utils/render-video');
const { mediaMode } = require('../utils/channel-settings');

class ProductionManagementAgent {
  constructor(db) {
    this.db = db;
    this.logger = new Logger('ProductionManagement');
    this.pipeline = [];
    this.assets = new Map();
  }

  async initialize() {
    this.logger.info('Initializing Production Management Agent...');
    await this.setupDirectories();
    await this.loadPipeline();
    return true;
  }

  async setupDirectories() {
    const dirs = [
      'data/production',
      'data/assets',
      'data/videos',
      'data/audio',
      'data/scripts',
      'temp/processing'
    ];

    for (const dir of dirs) {
      await fs.mkdir(path.join(__dirname, '..', dir), { recursive: true });
    }
  }

  async loadPipeline() {
    try {
      const pipeline = await this.db.getProductionPipeline();
      this.pipeline = pipeline || [];
    } catch (error) {
      this.logger.warn('No existing pipeline found, starting fresh');
    }
  }

  async processContent(contentData) {
    let productionData;
    try {
      this.logger.info('Processing content for production...');
      
      mediaMode();
      const { strategy, script, thumbnail, seo, media } = contentData;
      this.formatScriptForTTS(script);
      if (!Array.isArray(media?.images) || !media.images.length || media.images.length > 20) {
        throw new Error('Supply 1–20 local scene images');
      }
      if (media.voice === undefined ? !media.narration : media.voice !== 'flite' || media.narration !== undefined) {
        throw new Error('Choose one local narration file or set voice to flite');
      }
      
      // Create production entry
      const productionId = this.generateProductionId();
      
      productionData = {
        id: productionId,
        strategy,
        script,
        thumbnail,
        seo,
        status: 'processing',
        assets: {
          script: await this.processScript(script, productionId),
          thumbnail: await this.processThumbnail(thumbnail),
          audio: null, // Will be generated later
          video: null, // Will be generated later
          captions: null // Will be generated later
        },
        timeline: {
          created: new Date().toISOString(),
          scriptReady: new Date().toISOString(),
          thumbnailReady: new Date().toISOString(),
          audioGenerated: null,
          videoGenerated: null,
          captionsGenerated: null,
          readyForUpload: null
        },
        scheduledPublishTime: this.calculatePublishTime(strategy),
        priority: this.calculatePriority(strategy),
        estimatedDuration: script.duration ?? null,
        createdAt: new Date().toISOString()
      };
      
      // Add to pipeline
      this.pipeline.push(productionData);
      
      // Save to database
      await this.db.saveProductionData(productionData);
      
      productionData.portrait = media.portrait === true;
      productionData.assets.video = { visualAssets: media.images, fps: 30, supplied: true };
      productionData.timeline.videoGenerated = new Date().toISOString();
      const audioPath = media.voice === 'flite'
        ? await renderLocalVoice(this.formatScriptForTTS(script),
          path.join(__dirname, '../data/audio', productionId + '_narration.wav'))
        : media.narration;
      productionData.assets.audio = { path: audioPath, supplied: media.voice === undefined };
      productionData.timeline.audioGenerated = new Date().toISOString();

      await this.assembleVideo(productionData);
      await this.generateCaptions(productionData);
      
      // Mark as ready
      productionData.status = 'ready';
      productionData.timeline.readyForUpload = new Date().toISOString();
      
      await this.db.updateProductionData(productionData);
      
      this.logger.info(`Content processing complete: ${productionId}`);
      return productionData;
    } catch (error) {
      if (productionData) {
        productionData.status = 'failed';
        await this.db.updateProductionData(productionData);
      }
      this.logger.error('Failed to process content:', error);
      throw error;
    }
  }

  generateProductionId() {
    const timestamp = Date.now();
    const random = Math.random().toString(36).substring(2, 15);
    const extra = Math.random().toString(36).substring(2, 15);
    return `prod_${timestamp}_${random}_${extra}`;
  }

  async processScript(script, productionId) {
    const scriptPath = path.join(__dirname, '..', 'data', 'scripts', `${productionId}_script.json`);
    
    // Create formatted script for TTS
    const ttsScript = this.formatScriptForTTS(script);
    
    // Save script files
    await fs.writeFile(scriptPath, JSON.stringify(script, null, 2));
    await fs.writeFile(
      scriptPath.replace('.json', '_tts.txt'), 
      ttsScript
    );
    
    return {
      originalPath: scriptPath,
      ttsPath: scriptPath.replace('.json', '_tts.txt'),
      duration: script.duration,
      sections: script.mainContent.sections.length
    };
  }

  formatScriptForTTS(script) {
    return verifyScript({ ...script, narration: script.fullScript });
  }

  async processThumbnail(thumbnail) {
    if (!thumbnail) return null;
    if (thumbnail.simulated || !/\.(png|jpe?g)$/i.test(thumbnail.path) ||
        !(await fs.stat(thumbnail.path)).size) throw new Error('Invalid thumbnail');
    return thumbnail;
  }

  calculatePublishTime(strategy) {
    // Use strategy's recommended time or calculate optimal time
    if (strategy.bestPublishTime) {
      return strategy.bestPublishTime;
    }
    
    // Default: next optimal publishing window
    const now = new Date();
    const tomorrow = new Date(now);
    tomorrow.setDate(now.getDate() + 1);
    tomorrow.setHours(14, 0, 0, 0); // 2 PM default
    
    return tomorrow.toISOString();
  }

  calculatePriority(strategy) {
    let priority = 50; // Base priority
    
    // Adjust based on estimated views
    if (strategy.estimatedViews > 100000) priority += 30;
    else if (strategy.estimatedViews > 50000) priority += 20;
    else if (strategy.estimatedViews > 10000) priority += 10;
    
    // Adjust based on trend score
    if (strategy.competitorAnalysis && strategy.competitorAnalysis.length > 0) {
      priority += 10;
    }
    
    // Time sensitivity
    const hoursUntilPublish = (new Date(strategy.bestPublishTime) - new Date()) / (1000 * 60 * 60);
    if (hoursUntilPublish < 24) priority += 20;
    else if (hoursUntilPublish < 48) priority += 10;
    
    return Math.min(100, priority);
  }

  async generateCaptions(productionData) {
    this.logger.info('Generating captions...');
    
    const captionsPath = path.join(__dirname, '..', 'data', 'captions', `${productionData.id}_captions.srt`);
    
    // Generate SRT captions based on script timing
    const captions = await this.createSRTCaptions(productionData);
    
    await fs.mkdir(path.dirname(captionsPath), { recursive: true });
    await fs.writeFile(captionsPath, captions);
    
    productionData.assets.captions = {
      path: captionsPath,
      format: 'srt',
      language: 'en',
      autoGenerated: true
    };
    
    productionData.timeline.captionsGenerated = new Date().toISOString();
    
    return captionsPath;
  }

  // Draft captions use measured media duration. Review timing before adding in Studio.
  async createSRTCaptions(productionData) {
    const text = this.formatScriptForTTS(productionData.script);
    const words = text.trim().split(/\s+/);
    const milliseconds = Math.round(productionData.assets.finalVideo.duration * 1000);
    const timestamp = i => new Date(Math.round(milliseconds * i / words.length))
      .toISOString().slice(11, 23).replace('.', ',');
    const lines = [];
    for (let i = 0; i < words.length; i += 8) {
      lines.push(String(1 + i / 8), timestamp(i) + ' --> ' + timestamp(Math.min(i + 8, words.length)),
        words.slice(i, i + 8).join(' '), '');
    }
    return lines.join('\n');
  }

  async assembleVideo(productionData) {
    const destination = path.join(__dirname, '../data/videos', productionData.id + '_final.mp4');
    const result = await renderVideo({
      images: productionData.assets.video.visualAssets, narration: productionData.assets.audio.path,
      output: destination, portrait: productionData.portrait
    });
    if (!result?.sha256 || !result.size || result.simulated) throw new Error('Missing verified video');
    productionData.assets.finalVideo = { ...result, path: destination, fileSize: result.size, format: 'mp4' };
  }

  async getPipelineStatus() {
    return this.pipeline.map(item => ({
      id: item.id,
      title: item.script?.title || 'Untitled',
      status: item.status,
      priority: item.priority,
      scheduledPublishTime: item.scheduledPublishTime,
      progress: this.calculateProgress(item)
    }));
  }

  calculateProgress(productionData) {
    const milestones = [
      'scriptReady',
      'thumbnailReady',
      'audioGenerated',
      'videoGenerated',
      'captionsGenerated',
      'readyForUpload'
    ];
    
    const completed = milestones.filter(milestone => 
      productionData.timeline[milestone] !== null
    ).length;
    
    return Math.round((completed / milestones.length) * 100);
  }

  async getNextReadyContent() {
    const ready = this.pipeline
      .filter(item => item.status === 'ready')
      .sort((a, b) => b.priority - a.priority);
    
    return ready[0] || null;
  }
}

module.exports = { ProductionManagementAgent };
