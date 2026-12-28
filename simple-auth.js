'use strict';

const auth = require('./authenticate');
if (require.main === module) auth.cli();
module.exports = auth;
