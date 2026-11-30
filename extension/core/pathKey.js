'use strict';

const path = require('path');

function pathKey(file) {
  const value = path.resolve(file).replace(/\\/g, '/');
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

module.exports = { pathKey };
