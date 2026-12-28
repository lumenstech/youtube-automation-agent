const { inspectVideo, reviewDigest, uploadPrivate, reconcilePrivate } = require('../utils/private-upload');
const { Logger } = require('../utils/logger');
const { mediaMode, requireYouTube } = require('../utils/channel-settings');

class PublishingSchedulingAgent {
  constructor(db, credentials, { receiptDir } = {}) {
    this.receiptDir = receiptDir;
    this.db = db;
    this.credentials = credentials;
    this.logger = new Logger('PublishingScheduling');
    this.youtube = null;
    this.publishQueue = [];
  }

  async initialize() {
    this.logger.info('Initializing Publishing & Scheduling Agent...');
    if (mediaMode() !== 'offline') await this.setupYouTubeAPI();
    await this.loadPublishQueue();
    return true;
  }

  async setupYouTubeAPI() {
    this.youtube = this.credentials.getYouTubeClient();
  }

  async loadPublishQueue() {
    this.publishQueue = await this.db.getPublishQueue();
  }

  async scheduleContent(production) {
    const video = production.assets?.finalVideo;
    if (production.status !== 'ready' || !video || video.simulated ||
        !Number.isFinite(Date.parse(production.scheduledPublishTime))) throw new Error('Invalid production');
    const verified = await inspectVideo(video.path);
    if (verified.sha256 !== video.sha256) throw new Error('Render changed before review');
    const entry = {
      productionId: production.id, title: production.script.title, publishTime: production.scheduledPublishTime,
      status: 'needs_review', priority: production.priority,
      metadata: {
        seo: production.seo, video, thumbnail: production.assets.thumbnail, captions: production.assets.captions
      }
    };
    await this.db.saveScheduleEntry(entry);
    await this.loadPublishQueue();
    return entry;
  }

  // Trusted operator only. No approval from a scheduled task or HTTP request body.
  async approveContent(id, review) {
    await this.loadPublishQueue();
    const entry = this.publishQueue.find(item => item.id === id);
    if (!entry || !['needs_review', 'failed'].includes(entry.status)) throw new Error('Review unavailable');
    const video = entry.metadata.video;
    if (video.simulated || !video.sha256) throw new Error('Missing verified video');
    const { channelId, title, description, madeForKids, containsSyntheticMedia, approvedDigest } = review;
    const decision = { channelId, title, description, madeForKids, containsSyntheticMedia, approvedDigest };
    if (reviewDigest({ ...decision, videoSha256: video.sha256 }) !== approvedDigest) {
      throw new Error('Review does not match the scheduled video');
    }
    entry.metadata.review = decision;
    entry.status = 'scheduled';
    entry.error = null;
    await this.db.updateScheduleEntry(entry, ['needs_review', 'failed']);
    return entry;
  }

  async publishContent(contentId) {
    requireYouTube();
    await this.loadPublishQueue();
    const entry = this.publishQueue.find(e => e.id === contentId || e.productionId === contentId);
    if (!entry || entry.status !== 'scheduled' || !entry.metadata.review ||
        !(Date.parse(entry.publishTime) <= Date.now())) throw new Error('No approved upload is due');
    await this.db.claimScheduleEntry(entry);
    entry.status = 'uploading';
    let result;
    try {
      result = await this.uploadToYouTube(entry);
    } catch (error) {
      entry.status = 'failed';
      entry.error = 'Private upload failed. Check the receipt and Studio before retrying.';
      await this.db.updateScheduleEntry(entry, ['uploading']);
      throw error;
    }
    return this.recordPrivateUpload(entry, result);
  }

  async reconcileContent(id) {
    requireYouTube();
    await this.loadPublishQueue();
    const entry = this.publishQueue.find(e => e.id === id);
    if (!entry || !['uploading', 'failed'].includes(entry.status) || !entry.metadata.review ||
        !entry.metadata.video || entry.metadata.video.simulated) throw new Error('No interrupted review to reconcile');
    const result = await reconcilePrivate({ youtube: this.youtube, receiptDir: this.receiptDir,
      videoSha256: entry.metadata.video.sha256, review: entry.metadata.review });
    return this.recordPrivateUpload(entry, result);
  }

  async recordPrivateUpload(entry, result) {
    const previous = entry.status;
    const metadata = JSON.stringify(entry.metadata);
    entry.status = 'uploaded_private';
    entry.error = null;
    entry.youtubeId = result.id;
    entry.youtubeUrl = 'https://www.youtube.com/watch?v=' + result.id;
    entry.metadata.receipt = result;
    entry.metadata.verifiedAt = new Date().toISOString();
    if (!result.replayed) entry.metadata.uploadedAt = entry.metadata.verifiedAt;
    await this.db.updateScheduleEntry(entry, [previous], metadata);
    return entry;
  }

  async uploadToYouTube({ metadata }) {
    const { video, review } = metadata;
    if (!review || video.simulated) throw new Error('Missing reviewed video');
    const { channelId, title, description, madeForKids, containsSyntheticMedia, approvedDigest } = review;
    return uploadPrivate({ youtube: this.youtube, receiptDir: this.receiptDir, videoPath: video.path,
      channelId, title, description, madeForKids, containsSyntheticMedia, approvedDigest });
  }

  async processPublishQueue() {
    if (mediaMode() === 'offline') return 0;
    await this.loadPublishQueue();
    const due = this.publishQueue.filter(entry => entry.status === 'scheduled' &&
      entry.metadata.review && Date.parse(entry.publishTime) <= Date.now());
    let completed = 0;
    for (const entry of due) {
      try {
        await this.publishContent(entry.id);
        completed++;
      } catch {
        this.logger.error('Private submission failed for ' + entry.id);
      }
    }
    return completed;
  }

  async getUpcomingSchedule(days = 7) {
    await this.loadPublishQueue();
    const now = new Date();
    const endDate = new Date(now.getTime() + (days * 24 * 60 * 60 * 1000));
    
    return this.publishQueue
      .filter(entry => {
        if (['needs_review', 'failed', 'uploading'].includes(entry.status)) return true;
        const publishTime = new Date(entry.publishTime);
        return publishTime <= endDate;
      })
      .sort((a, b) => new Date(a.publishTime) - new Date(b.publishTime));
  }

  async optimizePublishTimes() {
    // The locally reviewed upload slot must not drift based on simulated analytics.
    return this.getUpcomingSchedule();
  }

  async createPublishingReport() {
    const report = {
      queueStatus: {
        total: this.publishQueue.length,
        scheduled: this.publishQueue.filter(e => e.status === 'scheduled').length,
        published: this.publishQueue.filter(e => e.status === 'published').length,
        failed: this.publishQueue.filter(e => e.status === 'failed').length
      },
      upcomingPublications: await this.getUpcomingSchedule(7),
      recentPublications: this.publishQueue
        .filter(e => e.status === 'published' && 
                new Date(e.publishedAt) > new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
        .sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt)),
      performance: await this.getPublishingPerformance(),
      generatedAt: new Date().toISOString()
    };
    
    return report;
  }

  async getPublishingPerformance() {
    const published = this.publishQueue.filter(e => e.status === 'published');
    
    if (published.length === 0) {
      return {
        totalPublished: 0,
        averageScheduleAccuracy: 0,
        publishingFrequency: 0
      };
    }
    
    // Calculate schedule accuracy
    let totalDelay = 0;
    let accuratePublishes = 0;
    
    published.forEach(entry => {
      const scheduledTime = new Date(entry.publishTime);
      const actualTime = new Date(entry.publishedAt);
      const delay = Math.abs(actualTime - scheduledTime) / (1000 * 60); // minutes
      
      totalDelay += delay;
      if (delay <= 5) accuratePublishes++; // Within 5 minutes is considered accurate
    });
    
    const averageDelay = totalDelay / published.length;
    const accuracyRate = (accuratePublishes / published.length) * 100;
    
    return {
      totalPublished: published.length,
      averageScheduleAccuracy: `${accuracyRate.toFixed(1)}%`,
      averageDelay: `${averageDelay.toFixed(1)} minutes`,
      publishingFrequency: this.calculatePublishingFrequency(published)
    };
  }

  calculatePublishingFrequency(published) {
    if (published.length < 2) return 'Insufficient data';
    
    const dates = published.map(p => new Date(p.publishedAt)).sort((a, b) => a - b);
    const totalDays = (dates[dates.length - 1] - dates[0]) / (1000 * 60 * 60 * 24);
    const frequency = published.length / totalDays;
    
    if (frequency >= 1) return `${frequency.toFixed(1)} videos per day`;
    if (frequency >= 0.14) return `${(frequency * 7).toFixed(1)} videos per week`;
    return `${(frequency * 30).toFixed(1)} videos per month`;
  }

  async emergencyPublish(contentId, delayMinutes = 0) {
    await this.loadPublishQueue();
    // For urgent publishing needs
    this.logger.info(`Emergency publish requested: ${contentId}`);
    
    const entry = this.publishQueue.find(e => 
      e.productionId === contentId || e.id === contentId
    );
    
    if (!entry) {
      throw new Error(`Content not found: ${contentId}`);
    }
    
    if (entry.status !== 'scheduled' || !entry.metadata.review) throw new Error('Approval required');
    if (delayMinutes > 0) {
      const newPublishTime = new Date(Date.now() + (delayMinutes * 60 * 1000));
      entry.publishTime = newPublishTime.toISOString();
      await this.db.updateScheduleEntry(entry);
      this.logger.info(`Emergency scheduled for: ${entry.publishTime}`);
      return entry;
    } else {
      return await this.publishContent(contentId);
    }
  }

  async pauseScheduledContent(contentId) {
    await this.loadPublishQueue();
    const entry = this.publishQueue.find(e => 
      e.productionId === contentId || e.id === contentId
    );
    
    if (!entry) {
      throw new Error(`Content not found: ${contentId}`);
    }
    
    entry.status = 'paused';
    await this.db.updateScheduleEntry(entry, ['scheduled']);
    
    this.logger.info(`Content paused: ${entry.title}`);
    return entry;
  }

  async resumeScheduledContent(contentId, newPublishTime = null) {
    await this.loadPublishQueue();
    const entry = this.publishQueue.find(e => 
      e.productionId === contentId || e.id === contentId
    );
    
    if (!entry) {
      throw new Error(`Content not found: ${contentId}`);
    }
    
    if (entry.status !== 'paused' || !entry.metadata.review) throw new Error('Approval required');
    entry.status = 'scheduled';
    if (newPublishTime) {
      entry.publishTime = new Date(newPublishTime).toISOString();
    }
    
    await this.db.updateScheduleEntry(entry, ['paused']);
    
    this.logger.info(`Content resumed: ${entry.title}`);
    return entry;
  }
}

module.exports = { PublishingSchedulingAgent };
