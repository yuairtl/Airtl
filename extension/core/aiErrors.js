'use strict';

// Pure Layer `core` AI/DSH error classification and localized user-facing formatting.
// Classifies primarily via structured daemon/host `err.code` values, with safe
// fallback pattern matching for raw upstream DSH messages.

function extractErrorFields(errOrMessage) {
  const obj = (errOrMessage && typeof errOrMessage === 'object') ? errOrMessage : null;
  const code = String(obj?.code || obj?.errorCode || '').trim().toUpperCase();
  const status = String(obj?.status || '').trim().toLowerCase();
  const raw = typeof errOrMessage === 'string'
    ? errOrMessage.trim()
    : String(obj?.message || obj?.error || '').trim();
  return { obj, code, status, raw };
}

function isSessionBusyError(errOrMessage) {
  const { obj, code, status, raw } = extractErrorFields(errOrMessage);
  if (obj?.busy === true) return true;
  if (
    code === 'AIRTL_ERR_SESSION_BUSY' ||
    code === 'SESSION_BUSY' ||
    code === 'DSH_SESSION_BUSY' ||
    status === 'busy'
  ) {
    return true;
  }
  return /visible main dsh session is busy|session is busy|failed to settle idle before turn/i.test(raw);
}

function isCancelledError(errOrMessage) {
  const { obj, code, status, raw } = extractErrorFields(errOrMessage);
  if (obj?.cancelled === true) return true;
  if (
    code === 'AIRTL_ERR_CANCELLED' ||
    code === 'ERR_CANCELLED' ||
    code === 'CANCELLED' ||
    code === 'ABORT_ERR' ||
    code === 'DSH_USER_DISCONNECTED'
  ) {
    return true;
  }
  if (status === 'cancelled' || status === 'canceled' || status === 'aborted') {
    return true;
  }
  if (!raw) return false;
  if (/^cancel(?:led|ed)\b/i.test(raw)) return true;
  return /\bcancel(?:led|ed)?\b/i.test(raw) &&
    /\b(?:rtl|analysis|capability|turn|task|operation|session|request|user)\b/i.test(raw);
}

const AIRTL_TOOLCHAIN_DOWNLOAD_URL = 'https://github.com/yuairtl/Airtl/releases';

function isToolchainMissingError(errOrMessage, options = {}) {
  if (!errOrMessage) return false;
  const { obj, code, raw } = extractErrorFields(errOrMessage);
  const runtimeMode = String(options?.runtimeMode || obj?.runtimeMode || '').trim().toLowerCase();
  if (runtimeMode === 'external') return false;
  if (obj?.toolchainMissing === true) return true;
  const combined = `${code} ${raw}`;
  if (
    code === 'AIRTL_TOOLCHAIN_MISSING' ||
    code === 'AIRTL_ERR_TOOLCHAIN_MISSING' ||
    /\bAIRTL_TOOLCHAIN_MISSING\b/i.test(combined)
  ) {
    return true;
  }
  if (
    code === 'DSH_NOT_FOUND' ||
    code === 'AIRTL_DSH_NOT_FOUND' ||
    /\bDSH_NOT_FOUND\b/i.test(combined)
  ) {
    return true;
  }
  if (!raw) return false;
  return /could not locate an installed @deepseek-ai\/dsh|airtl ai runtime toolchain is not installed|未安装\s*Airtl\s*AI\s*运行环境包/i.test(raw);
}

function buildToolchainMissingGuide(locale = 'en', options = {}) {
  const zh = /^zh(?:-|_|$)/i.test(String(locale || '').trim());
  const platform = options?.platform || (typeof process !== 'undefined' && process?.platform) || 'win32';
  const arch = options?.arch || (typeof process !== 'undefined' && process?.arch) || 'x64';
  const isWin = platform === 'win32';
  const customToolchainDir = typeof options?.toolchainDir === 'string' && options.toolchainDir.trim()
    ? options.toolchainDir.trim()
    : '';

  const actions = {
    openDownload: zh ? '打开下载页面' : 'Open Download Page',
    copyAiPrompt: zh ? '复制话术给 AI 代装' : 'Copy Prompt for AI',
    retryConnect: zh ? '重新检测并连接' : 'Retry Connect',
    panelHeader: zh ? 'Airtl DSH 尚未就绪：需安装运行环境包' : 'Airtl DSH Not Ready: Runtime Toolchain Required',
    panelUrlLabel: zh ? '下载地址:' : 'Download:',
    copyUrl: zh ? '复制链接' : 'Copy URL',
    openBrowser: zh ? '浏览器打开' : 'Open in Browser',
    panelConnect: zh ? '我已安装，立即连接' : 'Installed — Connect Now',
    copiedFeedback: zh ? '✓ 已复制' : '✓ Copied',
  };

  const copiedToast = zh
    ? '已复制代装指令，可直接粘贴给支持本地执行的 AI 工具帮你完成安装。'
    : 'Copied install prompt — paste it into any local AI assistant to install for you.';

  if (isWin) {
    const installerName = 'AirtlToolchainSetup.exe';
    const defaultPath = customToolchainDir || '%LOCALAPPDATA%\\Airtl\\toolchain';
    const title = zh
      ? '未安装 Airtl AI 运行环境包'
      : 'Airtl AI Runtime Toolchain Not Installed';
    const detail = zh
      ? [
        '启用 AI 代码解析、对话与自动化流程前，需先安装一次独立的 AI 运行环境包（与本机自有 Node / DSH 完全隔离）：',
        '',
        '【下载地址】',
        `${AIRTL_TOOLCHAIN_DOWNLOAD_URL} （下载 ${installerName}）`,
        '',
        '【Windows 安装方法】',
        `1. 双击运行 ${installerName} 一键完成安装（免管理员权限，默认路径：${defaultPath}）。`,
        '2. 安装完成后无需重启 VS Code，点击下方「重新检测并连接」即可立即启用。',
        '',
        '💡 提示：如果不清楚怎么安装，可直接截图本弹窗或将安装包交给支持本地执行的 AI 工具（如 豆包工作 / Trae / WorkBuddy / CodeBuddy / 通义灵码 / 文心快码 / Cursor / Claude Code / Codex 等），让 AI 帮你完成安装。',
      ].join('\n')
      : [
        'Before using AI RTL analysis, chat, or automated flows, install the standalone Airtl AI runtime toolchain once (fully isolated from your personal Node / DSH):',
        '',
        '[Download URL]',
        `${AIRTL_TOOLCHAIN_DOWNLOAD_URL} (download ${installerName})`,
        '',
        '[Windows Installation]',
        `1. Double-click ${installerName} for one-click installation (no administrator privileges required; default path: ${defaultPath}).`,
        '2. No VS Code restart is needed after installation — click "Retry Connect" below to start immediately.',
        '',
        '💡 Tip: Not sure how to install? Take a screenshot of this dialog or hand the installer to any local AI agent / coding assistant (such as Doubao Work / Trae / WorkBuddy / CodeBuddy / Tongyi Lingma / Comate / Cursor / Claude Code / Codex) and let AI install it for you.',
      ].join('\n');
    const steps = zh
      ? [
        `1. 下载 ${installerName} 并双击一键安装（免管理员权限，默认路径：${defaultPath}）。`,
        '2. 安装完成后无需重启 VS Code，直接点击下方「我已安装，立即连接」。',
      ]
      : [
        `1. Download ${installerName} and double-click to install (no admin required; default path: ${defaultPath}).`,
        '2. No VS Code restart is needed — click "Installed — Connect Now" below once finished.',
      ];
    const aiTip = zh
      ? '💡 不清楚怎么装？可一键复制说明发给支持本地执行的 AI 工具（如 豆包工作 / Trae / WorkBuddy / CodeBuddy / 通义灵码 / 文心快码 等）帮你自动安装。'
      : '💡 Not sure how to install? Copy the prompt below and ask any local AI agent or coding assistant (e.g. Doubao Work / Trae / WorkBuddy / CodeBuddy / Tongyi Lingma / Comate / Cursor / Claude Code / Codex) to install it automatically.';
    const silentCmd = customToolchainDir
      ? `${installerName} --silent --target "${defaultPath}"`
      : `${installerName} --silent`;
    const aiInstallPrompt = zh
      ? `请帮我安装 Airtl AI 运行环境包：从 ${AIRTL_TOOLCHAIN_DOWNLOAD_URL} 下载 ${installerName}，并执行 ${silentCmd} 安装到 ${defaultPath}（免管理员权限），完成后告诉我。`
      : `Please install the Airtl AI runtime toolchain on this Windows machine: download ${installerName} from ${AIRTL_TOOLCHAIN_DOWNLOAD_URL} and run ${silentCmd} (installs to ${defaultPath} without admin privileges), then let me know when finished.`;

    return {
      locale: zh ? 'zh' : 'en',
      zh,
      platform: 'win32',
      arch,
      platformBadge: `Windows ${arch}`,
      errorCode: 'AIRTL_TOOLCHAIN_MISSING',
      downloadUrl: AIRTL_TOOLCHAIN_DOWNLOAD_URL,
      installerName,
      defaultPath,
      title,
      detail,
      steps,
      aiTip,
      aiInstallPrompt,
      copiedToast,
      actions,
    };
  }

  const installerName = arch === 'arm64'
    ? 'airtl-toolchain-linux-arm64.run'
    : 'airtl-toolchain-linux-x64.run';
  const defaultPath = customToolchainDir || '~/.local/share/airtl/toolchain';
  const title = zh
    ? '未安装 Airtl AI 运行环境包'
    : 'Airtl AI Runtime Toolchain Not Installed';
  const detail = zh
    ? [
      '启用 AI 代码解析、对话与自动化流程前，需先安装一次独立的 AI 运行环境包（与本机自有 Node / DSH 完全隔离）：',
      '',
      '【下载地址】',
      `${AIRTL_TOOLCHAIN_DOWNLOAD_URL} （下载 ${installerName}）`,
      '',
      '【Linux 安装方法】',
      `1. 终端执行：chmod +x ${installerName} && ./${installerName}`,
      `   （免 root 权限，默认路径：${defaultPath}）`,
      '2. 安装完成后无需重启 VS Code，点击下方「重新检测并连接」即可立即启用。',
      '',
      '💡 提示：如果不熟悉 Linux 命令行安装，可直接将本弹窗内容或下载好的文件交给支持本地执行的 AI 工具（如 豆包工作 / Trae / WorkBuddy / CodeBuddy / 通义灵码 / 文心快码 / Cursor / Claude Code / Codex 等），让 AI 帮你执行安装即可。',
    ].join('\n')
    : [
      'Before using AI RTL analysis, chat, or automated flows, install the standalone Airtl AI runtime toolchain once (fully isolated from your personal Node / DSH):',
      '',
      '[Download URL]',
      `${AIRTL_TOOLCHAIN_DOWNLOAD_URL} (download ${installerName})`,
      '',
      '[Linux Installation]',
      `1. Run in terminal: chmod +x ${installerName} && ./${installerName}`,
      `   (no root privileges required; default path: ${defaultPath})`,
      '2. No VS Code restart is needed after installation — click "Retry Connect" below to start immediately.',
      '',
      '💡 Tip: Unfamiliar with Linux terminal commands? Share this dialog or the downloaded file with any local AI agent / coding assistant (such as Doubao Work / Trae / WorkBuddy / CodeBuddy / Tongyi Lingma / Comate / Cursor / Claude Code / Codex) and let AI run the install command for you.',
    ].join('\n');
  const steps = zh
    ? [
      `1. 下载 ${installerName}，在终端执行：chmod +x ${installerName} && ./${installerName}（默认装入 ${defaultPath}）。`,
      '2. 安装完成后无需重启 VS Code，直接点击下方「我已安装，立即连接」。',
    ]
    : [
      `1. Download ${installerName} and run in terminal: chmod +x ${installerName} && ./${installerName} (default path: ${defaultPath}).`,
      '2. No VS Code restart is needed — click "Installed — Connect Now" below once finished.',
    ];
  const aiTip = zh
    ? '💡 不熟悉命令行？一键复制说明发给支持本地执行的 AI 工具（如 豆包工作 / Trae / WorkBuddy / CodeBuddy / 通义灵码 / 文心快码 等），让 AI 替你跑命令装好。'
    : '💡 Unfamiliar with terminal commands? Copy the prompt below and ask any local AI agent or coding assistant (e.g. Doubao Work / Trae / WorkBuddy / CodeBuddy / Tongyi Lingma / Comate / Cursor / Claude Code / Codex) to run the install for you.';
  const silentLinuxArgs = customToolchainDir
    ? `--silent --target "${defaultPath}"`
    : '--silent';
  const aiInstallPrompt = zh
    ? `请帮我在当前 Linux 机器安装 Airtl AI 运行环境包：从 ${AIRTL_TOOLCHAIN_DOWNLOAD_URL} 下载 ${installerName}，并执行 chmod +x ${installerName} && ./${installerName} ${silentLinuxArgs}（默认安装至 ${defaultPath}），完成后告诉我。`
    : `Please install the Airtl AI runtime toolchain on this Linux machine: download ${installerName} from ${AIRTL_TOOLCHAIN_DOWNLOAD_URL} and run chmod +x ${installerName} && ./${installerName} ${silentLinuxArgs} (default path ${defaultPath}), then let me know when finished.`;

  return {
    locale: zh ? 'zh' : 'en',
    zh,
    platform: 'linux',
    arch,
    platformBadge: `Linux ${arch}`,
    errorCode: 'AIRTL_TOOLCHAIN_MISSING',
    downloadUrl: AIRTL_TOOLCHAIN_DOWNLOAD_URL,
    installerName,
    defaultPath,
    title,
    detail,
    steps,
    aiTip,
    aiInstallPrompt,
    copiedToast,
    actions,
  };
}

function formatFriendlyAiError(errOrMessage, locale = 'en', options = {}) {
  const { code, raw } = extractErrorFields(errOrMessage);
  const combined = `${code} ${raw}`;
  const zh = /^zh(?:-|_|$)/i.test(String(locale || '').trim());

  if (isToolchainMissingError(errOrMessage, options)) {
    const guide = buildToolchainMissingGuide(locale, options);
    if (guide.platform === 'win32') {
      return zh
        ? `未安装 Airtl AI 运行环境包（AIRTL_TOOLCHAIN_MISSING）：请从 ${guide.downloadUrl} 下载并双击运行 ${guide.installerName}（免管理员权限，默认路径 ${guide.defaultPath}）；安装后无需重启 VS Code，点击重新检测并连接即可立即启用，也可交给支持本地执行的 AI 工具代为安装。`
        : `Airtl AI runtime toolchain is not installed (AIRTL_TOOLCHAIN_MISSING): download ${guide.installerName} from ${guide.downloadUrl} and run it (no admin required, default path ${guide.defaultPath}). No VS Code restart is needed — click Retry Connect to start immediately, or ask any local AI assistant to install it for you.`;
    }
    return zh
      ? `未安装 Airtl AI 运行环境包（AIRTL_TOOLCHAIN_MISSING）：请从 ${guide.downloadUrl} 下载 ${guide.installerName} 并执行 chmod +x ${guide.installerName} && ./${guide.installerName}（免 root 权限，默认路径 ${guide.defaultPath}）；安装后无需重启 VS Code，点击重新检测并连接即可立即启用，也可交给支持本地执行的 AI 工具代为安装。`
      : `Airtl AI runtime toolchain is not installed (AIRTL_TOOLCHAIN_MISSING): download ${guide.installerName} from ${guide.downloadUrl} and run chmod +x ${guide.installerName} && ./${guide.installerName} (no root required, default path ${guide.defaultPath}). No VS Code restart is needed — click Retry Connect to start immediately, or ask any local AI assistant to run the install for you.`;
  }

  if (code === 'MISSING_CREDENTIAL' || /\bMISSING_CREDENTIAL\b/i.test(combined)) {
    return zh
      ? '未配置 AI 模型凭证（MISSING_CREDENTIAL）：请先打开 DSH 面板完成模型提供商与 API Key 配置后再试。'
      : 'AI model credential is missing (MISSING_CREDENTIAL): open the DSH panel and configure your model provider and API key first.';
  }
  if (code === 'INVALID_CREDENTIAL' || /\bINVALID_CREDENTIAL\b/i.test(combined)) {
    return zh
      ? 'AI 模型凭证无效或已过期（INVALID_CREDENTIAL）：请在 DSH 面板检查并更新 API Key 配置。'
      : 'AI model credential is invalid or expired (INVALID_CREDENTIAL): check and update your API key in the DSH panel.';
  }
  if (
    code === 'AUTH_REQUIRED' ||
    code === 'AIRTL_ERR_AUTH_REQUIRED' ||
    /\bAUTH_REQUIRED\b/i.test(combined)
  ) {
    return zh
      ? '需要完成 AI 认证配置（AUTH_REQUIRED）：请先在 DSH 面板检查模型提供商与登录或 API Key 状态后再试。'
      : 'AI authentication is required (AUTH_REQUIRED): open the DSH panel and verify your provider authentication or API key first.';
  }
  if (
    code === 'MODEL_NOT_FOUND' ||
    code === 'AIRTL_ERR_MODEL_NOT_FOUND' ||
    /\bMODEL_NOT_FOUND\b/i.test(combined)
  ) {
    return zh
      ? '未找到所选 AI 模型（MODEL_NOT_FOUND）：请在 DSH 面板检查当前模型名称与提供商路由配置。'
      : 'Configured AI model was not found (MODEL_NOT_FOUND): check the selected model name and provider route in the DSH panel.';
  }
  if (isSessionBusyError(errOrMessage)) {
    return zh
      ? '当前 DSH 主对话正在执行任务，请等待当前轮次完成后再试，或在面板中停止当前轮次。'
      : 'The main DSH session is currently busy with another turn. Wait for it to finish or cancel the active turn first.';
  }
  if (code === 'AIRTL_AI_TASK_TIMEOUT' || /\bAIRTL_AI_TASK_TIMEOUT\b/i.test(combined)) {
    return zh
      ? 'AI 任务长时间无响应已超时（AIRTL_AI_TASK_TIMEOUT）：请检查模型连接状态后重试。'
      : 'AI task timed out after prolonged inactivity (AIRTL_AI_TASK_TIMEOUT): check the model connection and retry.';
  }
  if (isCancelledError(errOrMessage) && !raw) {
    return zh ? '操作已取消' : 'Operation cancelled';
  }
  return raw || (zh ? 'DSH 操作失败' : 'DSH operation failed');
}

module.exports = {
  AIRTL_TOOLCHAIN_DOWNLOAD_URL,
  buildToolchainMissingGuide,
  isToolchainMissingError,
  isSessionBusyError,
  isCancelledError,
  formatFriendlyAiError,
  // Backward-compatible aliases for callers migrating from sessionTrackCoordinator
  isVisibleMainBusyError: isSessionBusyError,
  formatFriendlyDshError: formatFriendlyAiError,
};
