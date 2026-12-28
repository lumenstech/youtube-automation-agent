const { connect, readConnection, readJson, saveJson } = require('./youtube-oauth');
const path = require('path');
const { google } = require('googleapis');
const inquirer = require('inquirer');
const chalk = require('chalk');
const { restoreChannelSettings, mediaMode } = require('./channel-settings');
const { Logger } = require('./logger');

class CredentialManager {
  constructor() {
    this.logger = new Logger('CredentialManager');
    this.credentialsPath = path.join(__dirname, '..', 'config', 'credentials.json');
    this.tokensPath = path.join(__dirname, '..', 'config', 'tokens.json');
    this.credentials = {};
    this.tokens = {};
  }

  async initialize() {
    try {
      await this.loadCredentials();
      await this.loadTokens();
      return true;
    } catch (error) {
      this.logger.error('Failed to initialize credentials:', error);
      return false;
    }
  }

  async loadCredentials() {
    this.privateYouTube = await readConnection();
    this.credentials = (await readJson(this.credentialsPath)) || {};
    restoreChannelSettings(this.credentials);
  }

  async loadTokens() {
    this.tokens = (await readJson(this.tokensPath)) || {};
  }

  async saveCredentials() {
    await saveJson(this.credentialsPath, this.credentials);
  }

  async saveTokens() {
    await saveJson(this.tokensPath, this.tokens);
  }

  async setupYouTubeCredentials() {
    const { clientFile, expected, analytics } = await inquirer.prompt([
      { type: 'input', name: 'clientFile', message: 'Path to the Google Desktop app client JSON file',
        validate: input => !!input.trim() },
      { type: 'input', name: 'expected', message: 'YouTube channel ID, or leave blank to confirm after sign-in' },
      { type: 'confirm', name: 'analytics', message: 'Also allow read-only YouTube Analytics reports?', default: false }
    ]);
    const { confirm } = require('../authenticate');
    const info = await connect({ clientFile: clientFile.trim(), expected: expected.trim(), analytics, confirm, google });
    this.privateYouTube = await readConnection();
    console.log(chalk.green('Connected to YouTube channel ' + info.channelId));
  }

  getYouTubeAuth() {
    const client = this.privateYouTube?.client || this.credentials.youtube;
    const tokens = this.privateYouTube?.tokens || this.tokens.youtube;
    if (!client || !tokens) throw new Error('YouTube credentials not configured');
    const auth = new google.auth.OAuth2(client.client_id, client.client_secret);
    auth.setCredentials(tokens);
    return auth;
  }

  getYouTubeClient() {
    const auth = this.getYouTubeAuth();
    return google.youtube({ version: 'v3', auth });
  }

  async setupOpenAICredentials() {
    if (this.credentials.openai?.apiKey || process.env.OPENAI_API_KEY) return;
    const { apiKey } = await inquirer.prompt([{
      type: 'password',
      name: 'apiKey',
      message: 'OpenAI key for images and speech in provider mode (usage charges may apply)',
      validate: input => Boolean(input.trim()) || 'An API key is required for provider mode'
    }]);
    this.credentials.openai = { apiKey: apiKey.trim() };
    await this.saveCredentials();
  }

  // Channel Configuration
  async setupChannelConfig() {
    console.log(chalk.cyan('\n📺 Channel Configuration'));
    
    const answers = await inquirer.prompt([
      {
        type: 'input',
        name: 'channelName',
        message: 'Enter your channel name:',
        validate: input => input.length > 0 || 'Channel name is required'
      },
      {
        type: 'input',
        name: 'channelDescription',
        message: 'Enter channel description:',
        default: 'Automated content channel'
      },
      {
        type: 'input',
        name: 'defaultCategory',
        message: 'Enter default video category ID (22 = People & Blogs):',
        default: '22'
      },
      {
        type: 'input',
        name: 'websiteUrl',
        message: 'Enter your website URL (optional):'
      },
      {
        type: 'input',
        name: 'businessEmail',
        message: 'Enter business email (optional):'
      }
    ]);

    this.credentials.channel = { ...answers, defaultPrivacy: 'private' };
    
    // Set environment variables for the application
    process.env.CHANNEL_NAME = answers.channelName;
    process.env.DEFAULT_PRIVACY_STATUS = 'private';
    process.env.WEBSITE_URL = answers.websiteUrl;
    process.env.BUSINESS_EMAIL = answers.businessEmail;

    await this.saveCredentials();
    console.log(chalk.green('✅ Channel configuration saved successfully!'));
  }

  // Content Configuration
  async setupContentConfig() {
    console.log(chalk.cyan('\n📝 Content Configuration'));
    
    const answers = await inquirer.prompt([
      {
        type: 'checkbox',
        name: 'contentTypes',
        message: 'Select content types to generate:',
        choices: [
          { name: 'Tutorials', value: 'tutorial', checked: true },
          { name: 'Explainers', value: 'explainer', checked: true },
          { name: 'List Videos', value: 'list', checked: true },
          { name: 'Reviews', value: 'review', checked: false },
          { name: 'Stories', value: 'story', checked: false }
        ],
        validate: input => input.length > 0 || 'Select at least one content type'
      },
      {
        type: 'input',
        name: 'competitorChannels',
        message: 'Enter competitor channel IDs (comma-separated):',
        filter: input => input.split(',').map(id => id.trim()).filter(id => id)
      },
      {
        type: 'input',
        name: 'targetAudience',
        message: 'Describe your target audience:',
        default: 'General audience interested in educational content'
      },
      {
        type: 'list',
        name: 'postingFrequency',
        message: 'Select posting frequency:',
        choices: [
          { name: 'Daily', value: 'daily' },
          { name: 'Every other day', value: 'every-2-days' },
          { name: '3 times per week', value: '3-per-week' },
          { name: 'Weekly', value: 'weekly' }
        ],
        default: 'daily'
      },
      {
        type: 'input',
        name: 'preferredPostTime',
        message: 'Preferred posting time (24h format, e.g., 14:00):',
        default: '14:00'
      }
    ]);

    this.credentials.content = answers;
    
    // Set environment variables
    process.env.COMPETITOR_CHANNELS = answers.competitorChannels.join(',');
    process.env.DEFAULT_AUTHOR = answers.channelName || 'Content Creator';
    process.env.TARGET_AUDIENCE = answers.targetAudience;

    await this.saveCredentials();
    console.log(chalk.green('✅ Content configuration saved successfully!'));
  }

  // Validation methods
  async validateAll() {
    const mode = mediaMode();
    if (mode === 'offline') return true;
    try {
      await this.loadCredentials();
      await this.loadTokens();
    } catch {
      return false;
    }

    const requiredCredentials = mode === 'provider' ? ['youtube', 'openai'] : ['youtube'];
    const missing = [];

    for (const service of requiredCredentials) {
      if (service === 'youtube' && this.privateYouTube) continue;
      if (service === 'openai') {
        if (!this.credentials.openai?.apiKey && !process.env.OPENAI_API_KEY) missing.push(service);
        continue;
      }
      if (!this.credentials[service]) {
        missing.push(service);
      }
    }

    if (missing.length > 0) {
      console.log(chalk.yellow(`\n⚠️  Missing credentials for: ${missing.join(', ')}`));
      return false;
    }

    // Validate YouTube tokens
    if (!this.tokens.youtube && !this.privateYouTube) {
      console.log(chalk.yellow('\n⚠️  YouTube authentication required'));
      return false;
    }

    return true;
  }

  async testConnections() {
    console.log(chalk.cyan('\n🔍 Testing API connections...'));
    
    const results = {
      youtube: false,
      openai: false
    };
    if (mediaMode() === 'offline') return results;

    // Test YouTube API
    try {
      const youtube = this.getYouTubeClient();
      await youtube.channels.list({
        part: 'snippet',
        mine: true
      });
      results.youtube = true;
      console.log(chalk.green('✅ YouTube API connection successful'));
    } catch (error) {
      console.log(chalk.red('❌ YouTube API connection failed'));
      this.logger.error('YouTube API test failed');
    }

    // Test OpenAI API
    const apiKey = this.credentials.openai?.apiKey || process.env.OPENAI_API_KEY;
    if (mediaMode() === 'provider' && apiKey) {
      try {
        const OpenAI = require('openai');
        const openai = new OpenAI({ apiKey });
        
        await openai.models.list();
        results.openai = true;
        console.log(chalk.green('✅ OpenAI API connection successful'));
      } catch (error) {
        console.log(chalk.red('❌ OpenAI API connection failed'));
        this.logger.error('OpenAI API test failed');
      }
    }

    return results;
  }

  // Setup wizard
  async runSetupWizard() {
    if (mediaMode() === 'offline') {
      console.log('Offline preparation uses local media only. No accounts are required.');
      return;
    }
    await this.loadCredentials();
    await this.loadTokens();
    console.log(chalk.cyan.bold('\n🚀 YouTube Automation Agent Setup Wizard'));
    console.log(chalk.gray('Let\'s configure your credentials and settings...\n'));

    const setupSteps = [
      { name: '🎬 YouTube API', action: () => this.setupYouTubeCredentials() },
      ...(mediaMode() === 'provider' ? [
        { name: 'OpenAI images and speech', action: () => this.setupOpenAICredentials() }
      ] : []),
      { name: '📺 Channel Configuration', action: () => this.setupChannelConfig() },
      { name: '📝 Content Configuration', action: () => this.setupContentConfig() }
    ];

    for (const step of setupSteps) {
      console.log(chalk.cyan(`\n${step.name}`));
      await step.action();
    }

    console.log(chalk.green.bold('\n🎉 Setup completed successfully!'));
    console.log(chalk.cyan('You can now run: npm start'));
    
    // Test connections
    await this.testConnections();
  }
}

// CLI interface for credential setup
if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const credentialManager = new CredentialManager();
  
  const args = process.argv.slice(2);
  if (args.includes('setup')) {
    credentialManager.runSetupWizard().catch(console.error);
  } else {
    console.log('Usage: node credential-manager.js setup');
  }
}

module.exports = { CredentialManager };
