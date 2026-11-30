// Author: Airtl yu

// Contact: yuairtl@outlook.com
// iconRules.js — 模块图标规则（薄转发层）
//
// 【这个文件是干什么的】顶替原来的实现。规则本体已搬进 C++
// （Airtl 绑定 moduleIconId / moduleKindTag / isGeneratedHdlPath），
// 本文件只做 require 转发，不含任何规则逻辑。
// Vivado Hierarchy 树（extension.js）与 BD 设计树（webviewProvider.js）
// 共用它，保证同一个模块在两棵树里图标一致。
//
// 图标语义（VSCode codicon id，规则在 C++ 侧，此处仅备忘）：
//   verified      顶层（isRoot 且是该树的 TopModule）
//   lock          原语 / 加密IP / VHDL黑盒（无可读定义）
//   package       IP 生成的可读模块（路径含 /ip/，或 bd 的 synth|sim 生成物）
//   file-code     用户源码 · 有子模块
//   symbol-class  用户源码 · 叶子模块
'use strict';

const path = require('path');
const airtl = require(path.join(__dirname, '..', '..', 'core', 'native-bridge', 'index.js'));

const KIND_TAG_EN = Object.freeze({
  '[源文件]': '[Source]',
  '[IP生成]': '[IP Generated]',
  '[原语]': '[Primitive]',
  '[声明边界]': '[Boundary]',
  '[加密IP]': '[Encrypted IP]',
  '[加密IP/黑盒]': '[Encrypted IP / Black Box]',
  '[黑盒]': '[Black Box]',
  '[未解析]': '[Unresolved]',
});

function isEnglishUiActive() {
  try {
    const l10n = require('../../core/l10n');
    return typeof l10n.isChinese === 'function' && !l10n.isChinese();
  } catch (_) {
    return false;
  }
}

function localizeModuleKindTag(rawTag) {
  if (typeof rawTag !== 'string' || !rawTag) return '';
  if (!isEnglishUiActive()) return rawTag;
  return rawTag.replace(/\[[^\]]+\]/g, token => KIND_TAG_EN[token] || token);
}

function moduleKindTag(kind, file) {
  return localizeModuleKindTag(airtl.moduleKindTag(kind, file));
}

module.exports = {
  moduleIconId: airtl.moduleIconId,
  isGeneratedHdlPath: airtl.isGeneratedHdlPath,
  moduleKindTag,
  localizeModuleKindTag,
  // 诊断用：确认跑的是原生而不是 JS 回退
  isNative: () => airtl.isNative(),
  nativeError: () => airtl.nativeError(),
};
