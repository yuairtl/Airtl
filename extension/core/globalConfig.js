'use strict';
// Author: Airtl yu
// Contact: yuairtl@outlook.com
// globalConfig.js — 全局本机配置（config.json 中的 Vivado 路径及全局设置）

const fs = require('fs');
const path = require('path');
const os = require('os');
const vivadoLocator = require('./vivadoLocator');

const CONFIG_DIR = process.env.AIRTL_CONFIG_DIR || (process.platform === 'win32'
  ? 'C:/userconfig/rtlassistant' : path.join(os.homedir(), 'rtlassistant'));
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

// 探测本机 Vivado 安装路径（优先使用调用方传入的 setting）
function probeVivado(setting) {
  const e = vivadoLocator.probe(setting);
  return e ? { exe: e, dir: path.dirname(path.dirname(e)) } : null;
}

// 读取/初始化本机全局配置（设置项 > config.json > 探测）
function getConfig(setting) {
  try {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    if (!fs.existsSync(CONFIG_PATH)) {
      const v = probeVivado(setting);
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(
        { vivado: v ? v.exe : '', vivadoDir: v ? v.dir : '' }, null, 2), 'utf8');
    }
    if (setting && String(setting).trim()) {
      const v = probeVivado(setting);
      if (v) return Object.assign({}, JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')), { vivado: v.exe, vivadoDir: v.dir });
    }
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) { return {}; }
}

function getVivado(setting) { return getConfig(setting).vivado || ''; }

module.exports = {
  CONFIG_DIR,
  getConfig,
  getVivado,
  probeVivado,
};
