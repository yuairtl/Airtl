'use strict';
// Vivado installation and library directory locator (delegates to native-bridge).

const airtl = require('./native-bridge');

function probe(setting) {
  return airtl.vivadoLocate(setting || '').exe || null;
}

function rootOf(setting) {
  return airtl.vivadoLocate(setting || '').dir || null;
}

function libDirs(setting) {
  const result = airtl.vivadoLocate(setting || '');
  return { unisimDir: result.unisimDir || null, xpmDirs: result.xpmDirs };
}

module.exports = { probe, rootOf, libDirs };
