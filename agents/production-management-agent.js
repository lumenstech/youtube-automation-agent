const path = require('path');
const fs = require('fs').promises;
const { Logger } = require('../utils/logger');
const { AIVideoGenerator } = require('../utils/ai-video-generator');

class ProductionManagementAgent {
  constructor(db, credentials) {
    this.db = db;
    this.credentials = credentials;
    this.logger = new Logger('ProductionManagement');
    this.pipeline = [];
    this.assets = new Map();
    this.aiVideoGenerator = new AIVideoGenerator(credentials);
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
      
      const { strategy, script, thumbnail, seo } = contentData;
      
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
      
      // Trusted local callers may provide real source files instead of invoking generation.
      productionData.portrait = contentData.media?.portrait === true;
      // Generate video content
      await this.generateVideoContent(productionData, contentData.media?.images);
      
      // Generate audio narration
      await this.generateAudioNarration(productionData, contentData.media?.narration);
      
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
    let ttsText = '';
    
    // Add hook
    if (script.hook) {
      ttsText += `${script.hook.text}\n\n`;
    }
    
    // Add introduction
    if (script.introduction) {
      ttsText += `${script.introduction.greeting}\n`;
      ttsText += `${script.introduction.topicIntro}\n`;
      ttsText += `${script.introduction.valueProposition}\n`;
      ttsText += `${script.introduction.credibility}\n\n`;
    }
    
    // Add main content
    if (script.mainContent && script.mainContent.sections) {
      script.mainContent.sections.forEach((section, index) => {
        ttsText += `Section ${index + 1}: ${section.title}\n`;
        
        if (Array.isArray(section.content)) {
          section.content.forEach(line => {
            if (typeof line === 'string' && !line.startsWith('[')) {
              ttsText += `${line}\n`;
            }
          });
        } else if (section.steps) {
          section.steps.forEach(step => {
            ttsText += `${step.title}. ${step.description}\n`;
            ttsText += `${step.tip}\n`;
          });
        } else if (section.items) {
          section.items.forEach(item => {
            ttsText += `Number ${item.number}: ${item.title}. ${item.description}\n`;
          });
        } else if (typeof section.content === 'string') {
          ttsText += `${section.content}\n`;
        }
        
        ttsText += '\n';
      });
    }
    
    // Add conclusion
    if (script.conclusion) {
      script.conclusion.recap.forEach(line => {
        if (typeof line === 'string') {
          ttsText += `${line}\n`;
        }
      });
      ttsText += `\n${script.conclusion.finalThought}\n\n`;
    }
    
    // Add CTA
    if (script.callToAction) {
      ttsText += `${script.callToAction.subscribe}\n`;
      ttsText += `${script.callToAction.like}\n`;
      ttsText += `${script.callToAction.comment}\n`;
    }
    
    return ttsText;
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

  async generateVideoContent(productionData, images) {
    const visualAssets = images ?? [];
    if (images === undefined) {
      for (const prompt of this.createVisualPromptsFromScript(productionData.script)) {
        visualAssets.push(...await this.aiVideoGenerator.generateVisualAssets(prompt));
      }
    }
    if (!Array.isArray(visualAssets) || !visualAssets.length) throw new Error('Missing scene images');
    productionData.assets.video = { visualAssets, fps: 30, supplied: images !== undefined };
    productionData.timeline.videoGenerated = new Date().toISOString();
  }

  async generateAudioNarration(productionData, supplied) {
    const script = await fs.readFile(productionData.assets.script.ttsPath, 'utf8');
    const destination = path.join(__dirname, '../data/audio', productionData.id + '_narration.mp3');
    const audioPath = supplied ?? await this.aiVideoGenerator.generateTTSAudio(script, destination);
    productionData.assets.audio = { path: audioPath, supplied: supplied !== undefined };
    productionData.timeline.audioGenerated = new Date().toISOString();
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
    const text = await fs.readFile(productionData.assets.script.ttsPath, 'utf8');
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
    const result = await this.aiVideoGenerator.generateVideo(
      productionData.script, productionData.assets.video.visualAssets, productionData.assets.audio.path,
      destination, productionData.portrait
    );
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

  createVisualPromptsFromScript(script) {
    return [script.title, ...script.mainContent.sections.map(section => section.title)]
      .filter(Boolean).slice(0, 5);
  }
}

module.exports = { ProductionManagementAgent };
