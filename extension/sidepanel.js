// 侧边栏逻辑：常驻界面，不靠「每次打开都重算」。
//
// 刷新来源全部是事件驱动：
//   - chrome.storage.onChanged：background 写入的拦截状态 / 下载项原值、设置页保存的 options
//   - chrome.tabs.onActivated / onUpdated：当前文档变化
//   - chrome.downloads.onCreated / onChanged：最近下载列表
//   - 页面重新可见时再补一次全量刷新
//
// 落盘由 background.js 派发：fileSystem 走 writer.html，browserDownload 走 chrome.downloads。
// 目录授权（File System Access）的 showDirectoryPicker 必须在按钮点击里调用，
// 侧边栏属于扩展页面，正常可用；不可用时给可读提示并指向「完整设置页」。

const kOptionsKeys = [
  'saveMode', 'fileName', 'pipeline', 'downloadUrlTemplate', 'expectedDir',
  'downloadDir', 'docId', 'silent', 'autoPipeline', 'interceptDownloads',
  'interceptPolicy', 'cancelTiming', 'repeatFetchCheck'
];

let currentTab = null;
let currentInfo = null;
let currentOptions = null;
let optionsDirty = false;
let lastLoggedInterceptTime = 0;
// 已经展示过的 writer 日志条目（time|source|step|detail），避免 storage 全量回放时重复刷屏
const seenWriterLog = new Set();

document.addEventListener('DOMContentLoaded', init);

async function init() {
  chrome.action.setBadgeText({ text: '' });
  bind('btnRefreshDoc', onRefreshDoc);
  bind('btnReloadPipelines', () => loadPipelinesForDoc());
  const pipelineSelect = document.getElementById('pipelineSelect');
  if (pipelineSelect) { pipelineSelect.addEventListener('change', onPipelineChange); }
  bind('btnDownload', onDownload);
  bind('btnHighlight', onHighlight);
  bind('btnProbeDir', onProbe);
  bind('btnCopyDir', onCopyDir);
  bind('btnSaveOptions', onSaveOptions);
  bind('btnOptions', openOptionsPage);
  bind('btnWriter', openWriterPage);
  bind('btnRetryWriter', onRetryWriter);
  bind('btnPickDir', onPickDir);
  bind('btnGrantDir', onGrantDir);
  bind('btnTestWrite', onTestWrite);
  bind('btnClearDir', onClearDir);
  bind('btnCopyItem', onCopyItem);
  bind('btnEraseDownload', onEraseDownload);
  bind('btnCopyNextCommand', onCopyNextCommand);
  bind('btnProbeBridge', () => onProbeBridge());
  bind('btnDiagnose', () => onDiagnose());
  bind('btnCopyDiagnose', onCopyDiagnose);
  bind('btnRefreshPipeline', onRefreshPipeline);
  bind('btnCopyInstall', onCopyInstall);
  bind('btnCopyFallback', onCopyFallback);
  bind('btnClearLog', () => {
    document.getElementById('status').textContent = '';
  });

  const inputs = ['docId', 'fileName', 'interceptDownloads', 'interceptPolicy', 'cancelTiming', 'repeatFetchCheck'];
  for (const id of inputs) {
    const node = document.getElementById(id);
    if (node) {
      node.addEventListener('input', () => {
        optionsDirty = true;
      });
      node.addEventListener('change', () => {
        optionsDirty = true;
      });
    }
  }
  for (const radio of document.querySelectorAll('input[name="saveMode"]')) {
    radio.addEventListener('change', () => {
      optionsDirty = true;
    });
  }

  watchDebugOutlets();

  await checkSidePanelSupport();
  await loadAndRenderOptions();
  await refreshDir();
  await refreshDoc();
  await loadPipelinesForDoc();
  await renderInterceptStatus();
  await renderDownloadItem();
  await renderDownloadEvent();
  await renderWriterLog(null, true);
  await refreshDownloads();
  await onProbeBridge({ quiet: true });

  chrome.storage.onChanged.addListener(onStorageChanged);
  chrome.tabs.onActivated.addListener(() => scheduleDocRefresh());
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status === 'complete' || changeInfo.url) {
      scheduleDocRefresh();
    }
  });
  if (chrome.downloads && chrome.downloads.onCreated) {
    chrome.downloads.onCreated.addListener(() => refreshDownloads());
    chrome.downloads.onChanged.addListener(() => refreshDownloads());
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refreshDir();
      refreshDoc();
      renderInterceptStatus();
      renderDownloadItem();
      refreshDownloads();
    }
  });

  log('侧边栏已就绪（常驻，切换标签页不会关闭）');
}

function bind(id, handler) {
  const node = document.getElementById(id);
  if (node) {
    node.addEventListener('click', () => {
      Promise.resolve(handler()).catch((error) => log('出错：' + describeError(error)));
    });
  }
}

function describeError(error) {
  return error && error.name && error.message ? error.name + ': ' + error.message : (error && error.message) || String(error);
}

async function checkSidePanelSupport() {
  const response = await sendToBackground({ type: 'getSidePanelStatus' });
  if (!response || !response.supported) {
    const info = response && response.info;
    showNotice((info && info.message) || '当前 Chrome 没有 sidePanel API（需要 Chrome 114+）；工具栏点击会改为打开普通标签页');
  }
}

function showNotice(text) {
  const node = document.getElementById('panelNotice');
  node.textContent = text;
  node.hidden = false;
}

let docRefreshTimer = null;
function scheduleDocRefresh() {
  clearTimeout(docRefreshTimer);
  docRefreshTimer = setTimeout(() => refreshDoc(), 500);
}

async function onStorageChanged(changes, areaName) {
  if (areaName !== 'local') {
    return;
  }
  if (changes['doc.lastIntercept']) {
    await renderInterceptStatus();
  }
  if (changes['doc.lastDownloadItem']) {
    await renderDownloadItem();
  }
  if (changes['doc.downloadEvents'] || changes['doc.lastMoveDetected']) {
    await renderDownloadEvent();
    await refreshDownloads();
  }
  if (changes['doc.writerLog']) {
    await renderWriterLog(changes['doc.writerLog'].newValue || []);
  }
  if (changes['doc.pipelineStatus'] || changes['doc.pipelineTriggers']) {
    await renderBridge();
  }
  if (changes['doc.docPipelines']) {
    // 另一个文档页改了自己的管线时，当前文档的选择不变，但列表/说明要刷新
    await loadPipelinesForDoc();
  }
  if (changes['doc.sidePanel'] && changes['doc.sidePanel'].newValue) {
    const info = changes['doc.sidePanel'].newValue;
    if (info && info.supported === false) {
      showNotice(info.message || '侧边栏不可用');
    }
  }
  const optionsChanged = kOptionsKeys.some((key) => changes[key]);
  if (optionsChanged && !optionsDirty) {
    await loadAndRenderOptions();
    await refreshDir();
  }
}

async function loadAndRenderOptions() {
  const response = await sendToBackground({ type: 'getOptions' });
  currentOptions = (response && response.options) || {};
  renderOptions(currentOptions);
  optionsDirty = false;
}

function renderOptions(options) {
  document.getElementById('fileName').value = options.fileName || '';
  document.getElementById('docId').value = options.docId || '';
  document.getElementById('interceptDownloads').checked = options.interceptDownloads !== false;
  document.getElementById('interceptPolicy').value =
    options.interceptPolicy === 'intercept-first' ? 'intercept-first' : 'downloads-fallback';
  document.getElementById('cancelTiming').value = options.cancelTiming === 'after' ? 'after' : 'before';
  document.getElementById('repeatFetchCheck').checked = options.repeatFetchCheck === true;
  document.getElementById('downloadDir').value = options.downloadDir || '';
  document.getElementById('downloadDirInfo').textContent = options.downloadDir || '未探测';

  const mode = options.saveMode === 'browserDownload' ? 'browserDownload' : 'fileSystem';
  for (const radio of document.querySelectorAll('input[name="saveMode"]')) {
    radio.checked = radio.value === mode;
  }
}

function currentSaveMode() {
  const checked = document.querySelector('input[name="saveMode"]:checked');
  return checked ? checked.value : 'fileSystem';
}

async function onSaveOptions() {
  const fileName = document.getElementById('fileName').value.trim();
  if (fileName.indexOf('/') >= 0 || fileName.indexOf('\\') >= 0 || fileName.indexOf('..') >= 0) {
    log('文件名只能是纯文件名：会写到所选目录的 .incoming\\ 下，不能带子目录或 ..');
    return;
  }

  const options = Object.assign({}, currentOptions, {
    saveMode: currentSaveMode(),
    fileName,
    docId: document.getElementById('docId').value.trim(),
    interceptDownloads: document.getElementById('interceptDownloads').checked,
    interceptPolicy: document.getElementById('interceptPolicy').value === 'intercept-first'
      ? 'intercept-first'
      : 'downloads-fallback',
    cancelTiming: document.getElementById('cancelTiming').value === 'after' ? 'after' : 'before',
    repeatFetchCheck: document.getElementById('repeatFetchCheck').checked,
    downloadDir: document.getElementById('downloadDir').value
  });

  const response = await sendToBackground({ type: 'saveOptions', options });
  if (!response || !response.ok) {
    log('保存失败：' + ((response && response.error) || '未知错误'));
    return;
  }
  currentOptions = response.options;
  renderOptions(currentOptions);
  optionsDirty = false;
  log(`已保存：${currentOptions.saveMode === 'browserDownload' ? '默认下载目录' : '直接写入本地目录'}，文件名 ${currentOptions.fileName}`);
  log(currentOptions.interceptPolicy === 'intercept-first'
    ? `取字节策略：A 路径（拦截后重新取字节，cancelTiming=${currentOptions.cancelTiming}）`
    : '取字节策略：B 路径（放行原始下载，下载完成由本机桥接自动导表）');
  await refreshDir();
}

async function refreshDir() {
  const node = document.getElementById('dirInfo');
  try {
    const handle = await FsStore.getHandle();
    if (!handle) {
      node.textContent = `未授权任何目录（${FsStore.browserVersion()}）`;
      return;
    }
    const status = await FsStore.ensureWritable(handle, { probe: false });
    node.textContent = status.ok
      ? `已授权目录：${handle.name}（权限：granted）`
      : `已记录目录：${handle.name}（${status.message}）`;
  } catch (error) {
    node.textContent = '读取目录状态失败：' + describeError(error);
  }
}

async function refreshDoc() {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  currentTab = tabs && tabs[0] ? tabs[0] : null;
  if (!currentTab) {
    setDoc('无法读取当前标签页', '');
    return;
  }

  // 平台识别统一走 platforms.js：金山文档 / 腾讯文档都在表里
  const platforms = globalThis.DocPlatforms;
  const platform = platforms ? platforms.detect(currentTab.url) : null;
  if (!platform) {
    const names = platforms ? platforms.supportedNames().join(' / ') : '支持的在线文档';
    setDoc(`当前标签页不是 ${names}`, currentTab.url || '');
    return;
  }

  try {
    const response = await sendToTab({ type: 'getDocInfo' });
    if (response && response.ok) {
      currentInfo = response.info;
    const platformName = (currentInfo && currentInfo.platformName) || (platform && platform.name) || '';
    const key = docKeyOf(currentInfo);
    setDoc(currentInfo.title || '(无标题)', [platformName, key, currentInfo.url].filter(Boolean).join(' · '));
    await loadPipelinesForDoc();
    } else {
      setDoc('识别失败', (response && response.error) || '');
    }
  } catch (error) {
    setDoc('无法与页面通信', describeError(error));
    log('页面可能还没加载完（或扩展刚重载），刷新文档页后再试');
  }
}

// ---------------------------------------------------------------------------
// 管线选择：按文档独立，存在 doc.docPipelines；全局那份只是默认值
// ---------------------------------------------------------------------------

let pipelineList = [];

function docKeyOf(info) {
  if (!info || !info.url) { return ''; }
  const platforms = globalThis.DocPlatforms;
  const platform = platforms ? platforms.detect(info.url) : null;
  if (!platform) { return ''; }
  const id = info.docId || (platforms.docId(info.url, platform));
  let suffix = id;
  if (!suffix) {
    try { suffix = new URL(info.url).pathname; } catch (error) { suffix = info.url; }
  }
  return platform.id + ':' + suffix;
}

function renderPipelineInfoForDoc() {
  const select = document.getElementById('pipelineSelect');
  const info = document.getElementById('pipelineInfo');
  if (!select || !info) { return; }
  const pipeline = pipelineList.find((item) => item.id === select.value);
  if (!pipeline) {
    info.textContent = '读不到管线详情，点「刷新列表」';
    return;
  }
  const key = docKeyOf(currentInfo);
  const scope = key ? `仅对当前文档生效（${key}）` : '无法识别当前文档，先按全局默认生效';
  const accept = (pipeline.accept && pipeline.accept.length) ? pipeline.accept.join(' / ') : '任意文件';
  const lines = [scope, pipeline.description || pipeline.name, `接受：${accept}`, `入口：${pipeline.entry}`];
  if (pipeline.valid === false) { lines.push('⚠ 不可用：' + pipeline.error); }
  info.textContent = lines.join('\n');
}

async function loadPipelinesForDoc() {
  const select = document.getElementById('pipelineSelect');
  const info = document.getElementById('pipelineInfo');
  if (!select || !info) { return; }
  info.textContent = '正在读取管线列表…';

  let response = null;
  try {
    response = await sendToBackground({ type: 'listPipelines' });
  } catch (error) {
    response = null;
  }
  pipelineList = (response && Array.isArray(response.pipelines)) ? response.pipelines : [];
  select.innerHTML = '';
  if (pipelineList.length === 0) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = '（没有可用管线，先装本机桥接）';
    select.appendChild(option);
    info.textContent = '读不到 pipelines 列表。先双击 local\\Install-NativeHost.cmd 装好本机桥接。';
    return;
  }
  for (const item of pipelineList) {
    const option = document.createElement('option');
    option.value = item.id;
    option.textContent = item.valid === false ? `${item.name}（不可用）` : item.name;
    select.appendChild(option);
  }

  const key = docKeyOf(currentInfo);
  let saved = null;
  if (key) {
    saved = await sendToBackground({ type: 'getDocPipeline', docKey: key });
  }
  const picked = (saved && saved.pipelineId) || currentOptions.pipeline || 'texttable';
  if (pipelineList.some((item) => item.id === picked)) { select.value = picked; }
  renderPipelineInfoForDoc();
}

async function onPipelineChange() {
  const select = document.getElementById('pipelineSelect');
  const id = select.value;
  const key = docKeyOf(currentInfo);
  if (!key) {
    log('无法识别当前文档，管线「' + id + '」不会按文档单独保存');
    renderPipelineInfoForDoc();
    return;
  }
  await sendToBackground({ type: 'setDocPipeline', docKey: key, pipelineId: id });
  log('已为当前文档单独选择管线：' + id + '（' + key + '）');
  renderPipelineInfoForDoc();
}

// 把原先分散的调试详情统一镜像到唯一的 #status 日志区。
// 这些节点仍留在 DOM 里（JS 其它地方要读），但界面上不显示。
function watchDebugOutlets() {
  const outletIds = ['diagnoseDetail', 'itemFields', 'downloadEventDetail',
    'downloadNextCommand', 'bridgeInstallCommand', 'bridgeDetail'];
  const lastText = {};
  const labels = {
    diagnoseDetail: '体检报告',
    itemFields: '下载项字段',
    downloadEventDetail: '下载事件',
    downloadNextCommand: '手动兜底命令',
    bridgeInstallCommand: '桥接安装命令',
    bridgeDetail: '本机管线详情'
  };
  let timer = null;
  const observer = new MutationObserver(() => {
    if (timer) { clearTimeout(timer); }
    timer = setTimeout(() => {
      for (const id of outletIds) {
        const node = document.getElementById(id);
        if (!node) { continue; }
        const text = String(node.textContent || '').trim();
        if (!text || text === lastText[id]) { continue; }
        lastText[id] = text;
        log('[' + labels[id] + '] ' + text);
      }
    }, 200);
  });
  for (const id of outletIds) {
    const node = document.getElementById(id);
    if (node) { observer.observe(node, { childList: true, subtree: true, characterData: true }); }
  }
}

async function onRefreshDoc() {
  await refreshDoc();
  log('已刷新当前文档');
}

function setDoc(title, meta) {
  document.getElementById('docTitle').textContent = title;
  document.getElementById('docMeta').textContent = meta || '';
}

async function sendToTab(message) {
  if (!currentTab || !currentTab.id) {
    throw new Error('没有当前标签页');
  }
  return await chrome.tabs.sendMessage(currentTab.id, message);
}

async function sendToBackground(message) {
  return await chrome.runtime.sendMessage(message);
}

async function renderInterceptStatus() {
  const response = await sendToBackground({ type: 'getInterceptStatus' });
  const last = response && response.last;
  if (!last || last.time === lastLoggedInterceptTime) {
    return;
  }
  lastLoggedInterceptTime = last.time;
  const time = new Date(last.time).toLocaleTimeString();
  const label = last.step === 'fetch'
    ? 'A 路径（拦截重新下载）'
    : last.step === 'page'
      ? '页面上下文取字节'
      : last.step === 'fallback'
        ? '退回默认下载目录'
        : last.step === 'dispatch'
          ? '写入派发'
          : 'A 路径判定';
  log(`[${time}] ${label}：${last.message || ''}${last.httpStatus ? `（HTTP ${last.httpStatus}）` : ''}`);
}

async function renderDownloadItem() {
  const response = await sendToBackground({ type: 'getLastDownloadItem' });
  const record = response && response.item;
  const summary = document.getElementById('itemSummary');
  const fieldsNode = document.getElementById('itemFields');

  if (!record) {
    summary.textContent = '还没有捕获到下载项（在文档页点一次「文件 → 下载 → 导出为 Excel」）';
    fieldsNode.textContent = '';
    return;
  }

  const decision = record.decision;
  const time = new Date(record.time).toLocaleTimeString();
  summary.textContent = decision
    ? `[${time}] ${decision.ok ? '已拦截' : '已放行'}（${decision.reason}）：${decision.message}`
    : `[${time}] 已记录下载项，判据计算中…`;

  const lines = (record.fields || []).map((field) => `${field[0]}: ${field[1]}`);
  if (decision && decision.layers && decision.layers.length > 0) {
    lines.push('');
    for (const layer of decision.layers) {
      lines.push(`判据${layer.id}（${layer.name}）${layer.hit ? '命中' : '未命中'}：${layer.detail}`);
    }
  }
  fieldsNode.textContent = lines.join('\n');
}

async function onCopyItem() {
  const text = document.getElementById('itemFields').textContent;
  if (!text) {
    log('还没有可复制的下载项字段');
    return;
  }
  try {
    await navigator.clipboard.writeText(document.getElementById('itemSummary').textContent + '\n' + text);
    log('已复制下载项字段与判据结果（注意：可能含一次性签名 URL，别贴到公开渠道）');
  } catch (error) {
    log('复制失败（' + describeError(error) + '），请手动选中文本');
  }
}

/** 最近一次「下载完成 / 中断」事件 + 60 秒复查结论（B 路径可观测性） */
let lastDownloadEvent = null;

async function renderDownloadEvent() {
  const response = await sendToBackground({ type: 'getDownloadEvents' });
  const events = (response && Array.isArray(response.events)) ? response.events : [];
  const lastMove = response && response.lastMove;
  const latest = events.slice().sort((a, b) => (b.time || 0) - (a.time || 0))[0] || null;
  lastDownloadEvent = latest;

  const summary = document.getElementById('downloadEventSummary');
  const detail = document.getElementById('downloadEventDetail');
  const nextBox = document.getElementById('downloadNextBox');
  const nextCommand = document.getElementById('downloadNextCommand');
  const hint = document.getElementById('downloadMoveHint');

  if (!latest) {
    summary.textContent = '还没有下载完成事件（默认目录里出现表格后，这里会显示完成时间/大小/耗时）';
    detail.textContent = '';
    nextBox.hidden = true;
    hint.textContent = '下载完成会由本机桥接自动接管；1 分钟后还会复查文件是否已离开下载目录。';
    return;
  }

  const timeText = new Date(latest.time).toLocaleString();
  if (latest.state === 'interrupted') {
    summary.textContent = `[${timeText}] 下载中断 · error=${latest.error || '(无)'} · 已接收 ${formatBytes(latest.bytesReceived)}/${formatBytes(latest.totalBytes)}`;
  } else if (latest.pathReuse) {
    summary.textContent = `[${timeText}] 下载完成但同名路径被重复使用 · ${latest.fileName || '(未知文件)'} · ${formatBytes(latest.size)}（前一次可能还没被搬运，Chrome 也可能把它改成了带 (n) 后缀的文件）`;
  } else if (latest.nameCollision) {
    summary.textContent = `[${timeText}] 下载完成但有同名碰撞 · ${latest.fileName || '(未知文件)'} · ${formatBytes(latest.size)}（Chrome 已改名，不是正常完成）`;
  } else {
    summary.textContent = `[${timeText}] 下载完成 · ${latest.fileName || '(未知文件)'} · ${formatBytes(latest.size)} · 耗时 ${formatDuration(latest.elapsedMs)}`;
  }

  const lines = [
    `下载 id: ${latest.downloadId}`,
    `文件: ${latest.absolutePath || '(未知)'}`,
    `目录: ${latest.directory || '(未知)'}`,
    `大小: ${formatBytes(latest.size)}（fileSize / bytesReceived）`,
    `耗时: ${formatDuration(latest.elapsedMs)}`,
    `最终 URL: ${latest.finalUrl || '(无)'}`,
    `原始 URL: ${latest.url || '(无)'}`,
    latest.referrer ? `referrer: ${latest.referrer}` : '',
    latest.error ? `error: ${latest.error}` : '',
    latest.nameCollision ? `同名碰撞: ${latest.collisionHint || ''}` : '',
    latest.pathReuse ? `同名路径复用: ${latest.pathReuseHint || ''}` : '',
    latest.supersededBy ? `已被后一次下载覆盖: id=${latest.supersededBy}` : '',
    latest.checkRaw ? `复查原始字段: ${latest.checkRaw}` : '',
    latest.samePathInfo ? `同名路径项: ${latest.samePathInfo}` : '',
    latest.ambiguityReason ? `复查结论: ${latest.ambiguityReason}` : '',
    latest.movedReason ? `复查结论: ${latest.movedReason}` : ''
  ].filter(Boolean);
  if (lastMove && lastMove.time) {
    lines.push(`上次检测到文件离开下载目录: ${new Date(lastMove.time).toLocaleString()}（${lastMove.fileName || ''}，只是 exists 推断）`);
  }
  detail.textContent = lines.join('\n');

  const canRunCommand = latest.state === 'complete' && !latest.movedAt;
  nextBox.hidden = !canRunCommand;
  nextCommand.textContent = canRunCommand ? (latest.nextCommand || '') : '';

  if (latest.pathReuse && !latest.movedAt) {
    hint.textContent = (latest.pathReuseHint || '同一路径在短时间内被重复下载。') +
      ' 扩展不能判断文件到底被搬走还是被覆盖，请用「本机自动管线」卡片里的导表结果确认。';
  } else if (latest.nameCollision && !latest.movedAt) {
    hint.textContent = latest.collisionHint ||
      `下载目录已有同名文件，Chrome 已改名为 ${latest.fileName}；请清理或确认脚本能识别带后缀的文件`;
  } else if (latest.existsUnknown) {
    hint.textContent = `1 分钟复查无法判断：${latest.ambiguityReason || latest.movedReason || '记录已被清理'}。` +
      `真正的导表结果请看「本机自动管线」卡片（扩展直接读 state.json），或 logs\\native-runs.jsonl / doc-pipeline-*.log。`;
  } else if (latest.movedAt) {
    hint.textContent = `1 分钟复查：exists=false 且同名路径没有其它下载项（${new Date(latest.movedAt).toLocaleString()}）。` +
      '能说的只有「已被宿主搬走」，是否真的导表成功请看「本机自动管线」卡片里的 state.json 结果。';
  } else if (latest.checkedAt && latest.state === 'complete') {
    const lastMoveText = lastMove && lastMove.time
      ? `上次检测到文件离开下载目录：${new Date(lastMove.time).toLocaleString()}（${Math.floor((Date.now() - lastMove.time) / 60000)} 分钟前）。`
      : '还没有检测到过文件离开下载目录。';
    hint.textContent = '1 分钟复查：文件仍在下载目录 → 本机桥接可能没安装/没触发（或 Unity 占用导致退出码 3，worker 会自动补跑）。' +
      '请点「检测本机桥接」确认，或复制手动兜底命令跑一次 -Once。' + lastMoveText;
  } else if (latest.state === 'interrupted') {
    hint.textContent = '下载中断了：请重新导出一次；如果反复中断，把上面的 error 记下来排查。';
  } else if (lastMove && lastMove.time) {
    hint.textContent = `上次检测到文件离开下载目录：${new Date(lastMove.time).toLocaleString()}（${lastMove.fileName || ''}）。` +
      '这次完成后 1 分钟会自动复查。';
  } else {
    hint.textContent = '下载完成会由本机桥接自动接管；1 分钟后还会复查文件是否已离开下载目录。';
  }
}

async function onCopyNextCommand() {
  const text = document.getElementById('downloadNextCommand').textContent;
  if (!text) {
    log('没有可复制的命令（下载还没完成，或文件已被搬运）');
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
    log('已复制搬运命令：' + text);
  } catch (error) {
    log('复制失败（' + describeError(error) + '），请手动选中文本');
  }
}

async function eraseDownloadWithGuard(downloadId) {
  let response = await sendToBackground({ type: 'eraseDownload', downloadId });
  if (response && response.needsConfirm) {
    const agreed = window.confirm(
      `这条下载还没做 1 分钟复查。\n\n${response.reason}。\n\n清理后无法再推断文件是否被搬运，确定要清理吗？`
    );
    if (!agreed) {
      log('已取消清理（保留记录，60 秒后仍会自动复查）');
      return false;
    }
    response = await sendToBackground({ type: 'eraseDownload', downloadId, force: true });
  }
  if (!response || !response.ok) {
    log('清理失败：' + ((response && response.error) || '未知错误'));
    return false;
  }
  if (response.existsUnknown) {
    log(`已清理下载记录 id=${downloadId}，并标记 exists-unknown：后面的复查不会再把它当成「已搬运」`);
  } else {
    log(`已清理下载记录 id=${downloadId}（已复查过；只删浏览器的下载记录，不删磁盘文件）`);
  }
  return true;
}

async function onEraseDownload() {
  if (!lastDownloadEvent || lastDownloadEvent.downloadId === undefined) {
    log('没有可清理的下载记录');
    return;
  }
  if (await eraseDownloadWithGuard(lastDownloadEvent.downloadId)) {
    await refreshDownloads();
  }
}

// 本机桥接：扩展通过 Native Messaging 直接读 state.json / native-runs.jsonl。
// 旧版「探测监听进程是否常驻」的间接判据已经不需要了。
let bridgeInfo = null;

async function loadBridgeInfo() {
  const response = await sendToBackground({ type: 'getBridgeInfo' });
  bridgeInfo = (response && response.ok) ? response : null;
  const command = document.getElementById('bridgeInstallCommand');
  if (command && bridgeInfo) {
    command.textContent = bridgeInfo.installCommand + '\n\n或者直接双击：' + bridgeInfo.installerCmd;
  }
  return bridgeInfo;
}

async function onProbeBridge(options) {
  const quiet = !!(options && options.quiet);
  await loadBridgeInfo();
  const response = await sendToBackground({ type: 'probeBridge' });
  if (!quiet) {
    if (response && response.ok) {
      const ping = response.reply || {};
      const origins = Array.isArray(ping.allowedOrigins) ? ping.allowedOrigins : [];
      log(`本机桥接可用：protocol=${ping.protocol || '?'} · 宿主=${ping.host || ''} · ` +
        `worker=${ping.worker && ping.worker.alive ? '在跑' : '空闲'} · allowed_origins=${origins.join(', ') || '(空)'}`);
    } else {
      log('本机桥接不可用：' + ((response && response.hint) || '未知错误'));
      log('执行一次上面的安装命令，然后完全退出并重启浏览器（还要在扩展页刷新本扩展）');
    }
  }
  await renderBridge();
  return response;
}

async function onRefreshPipeline() {
  log('正在向本机桥接查询最近一次导表结果…');
  const response = await sendToBackground({ type: 'refreshPipelineStatus' });
  if (!response || !response.status) {
    log('查询失败：' + ((response && response.error) || '未知错误'));
  } else if (response.status.error) {
    log('桥接不可用：' + response.status.error);
  } else {
    const state = response.status.state;
    log(state
      ? `最近一次导表：${state.time || ''} · 阶段=${state.stage || '?'} · 结果=${state.result || '?'} · ${state.message || ''}${state.rollback ? '（已回滚）' : ''}`
      : '本机还没有导表记录（state.json 不存在）');
  }
  await renderBridge();
}

function manualFallbackCommand() {
  const fromDownload = document.getElementById('downloadNextCommand').textContent;
  if (fromDownload && fromDownload.trim()) {
    return fromDownload.trim();
  }
  // 根目录与管线都由运行时提供，不写死业务脚本
  const root = String((bridgeInfo && bridgeInfo.root) || '').replace(/\\+$/, '');
  const pipelineId = String((currentOptions && currentOptions.pipeline) || '').trim();
  if (!root || !pipelineId) {
    return '（本机管线目录或管线未知：先装好桥接并在侧边栏选管线）';
  }
  return 'powershell -NoProfile -ExecutionPolicy Bypass -File ' +
    `"${root}\\local\\Run-Pipeline.ps1" -PipelineId ${pipelineId} -File "<下载文件路径>"`;
}

async function onCopyInstall() {
  await loadBridgeInfo();
  const text = document.getElementById('bridgeInstallCommand').textContent;
  try {
    await navigator.clipboard.writeText(text);
    log('已复制一次性安装命令（只在首次装扩展时执行，之后不用再敲）');
  } catch (error) {
    log('复制失败（' + describeError(error) + '），请手动选中文本');
  }
}

async function onCopyFallback() {
  try {
    await navigator.clipboard.writeText(manualFallbackCommand());
    log('已复制手动兜底命令（正常流程不需要执行）');
  } catch (error) {
    log('复制失败（' + describeError(error) + '），请手动选中文本');
  }
}

async function renderBridge() {
  if (!bridgeInfo) { await loadBridgeInfo(); }
  const response = await sendToBackground({ type: 'getPipelineStatus' });
  const status = (response && response.status) || null;
  const triggers = (response && response.triggers) || [];
  const summary = document.getElementById('bridgeSummary');
  const detail = document.getElementById('bridgeDetail');
  const hint = document.getElementById('bridgeModel');
  if (!summary || !detail) { return; }

  const ping = status && status.ping;
  // bridgeOk 由最近一次 status 查询或 ping 写入，始终以它为准（ping 只用来补充 allowed_origins / protocol）
  const bridgeOk = !!(status && status.bridgeOk);
  if (status && status.error) {
    summary.textContent = '本机桥接不可用：' + status.error;
  } else if (bridgeOk) {
    summary.textContent = '本机桥接已连通 · 下载完成会自动导表（无需监听命令）';
  } else if (!status) {
    summary.textContent = '还没检测过本机桥接；若未安装，请双击一次 Install-NativeHost.cmd';
  } else {
    summary.textContent = '桥接状态未知，点「检测本机桥接」确认';
  }

  const lines = [];
  if (bridgeInfo) {
    lines.push(`扩展 ID: ${bridgeInfo.extensionId}`);
    lines.push(`宿主名: ${bridgeInfo.hostName}`);
    lines.push(`ID 与 allowed_origins 匹配: ${bridgeInfo.extensionIdMatches ? '是' : '否（请在扩展页刷新扩展，或重跑安装脚本）'}`);
    lines.push(`自动触发本机管线: ${bridgeInfo.autoPipeline ? '开' : '关（设置页可改）'}`);
  }
  if (ping) {
    lines.push(`桥接自检: protocol=${ping.protocol || '?'} · root=${ping.root || ''}`);
    const origins = Array.isArray(ping.allowedOrigins) ? ping.allowedOrigins : [];
    lines.push(`allowed_origins: ${origins.join(', ') || '(读不到宿主清单)'}`);
  }
  if (status) {
    const worker = status.worker || {};
    lines.push(`队列 worker: ${worker.alive ? '在跑' : '空闲'} · pid=${worker.pid || 0} · 排队=${status.queueCount || 0} · 查询时间=${new Date(status.time).toLocaleString()}`);
    const state = status.state;
    lines.push(state
      ? `最近一次导表: ${state.time || ''} · 阶段=${state.stage || '?'} · 结果=${state.result || '?'} · ${state.message || ''}${state.rollback ? ' · 已回滚' : ''}`
      : '最近一次导表: 还没有 state.json（脚本一次都没跑过）');
  }
  const latest = triggers.slice().sort((a, b) => (b.time || 0) - (a.time || 0))[0];
  if (latest) {
    lines.push(`最近一次自动触发: ${new Date(latest.time).toLocaleString()} · requestId=${latest.requestId} · 模式=${latest.mode} · 状态=${latest.status}`);
    if (latest.result) {
      lines.push(`  退出码=${latest.result.exitCode} · 阶段=${latest.result.phase} · ${latest.result.note || ''}`);
    }
  }
  detail.textContent = lines.join('\n');
  if (hint && status && status.error) {
    hint.textContent = '桥接未连通：执行下面的一次性安装命令，然后完全重启浏览器并在扩展页刷新本扩展。' +
      '兜底方案是复制「手动兜底命令」跑一次 -Once。';
  }
}

// ---------------------------------------------------------------------------
// 一键体检
// 扩展侧能看到的 4 个环节（扩展 ID / 自动触发开关 / 下载目录 / 文件名门禁）
// 与本机报告的 16 项合并成一份结论，指出「第一个断点」，避免逐项猜。
// ---------------------------------------------------------------------------

const DIAGNOSE_LABELS = { pass: '通过', warn: '警告', fail: '失败', skip: '跳过' };
let lastDiagnoseReport = '';

function diagnoseRow(id, name, status, detail, fix) {
  return { id, name, status, detail: detail || '', fix: fix || '' };
}

async function collectExtensionChecks() {
  const rows = [];
  const options = currentOptions || {};
  if (!bridgeInfo) {
    await loadBridgeInfo();
  }

  rows.push(diagnoseRow(
    'ext-id',
    '扩展 ID 与宿主白名单',
    bridgeInfo && bridgeInfo.extensionIdMatches ? 'pass' : 'fail',
    bridgeInfo
      ? `扩展 ID=${bridgeInfo.extensionId}；宿主期望=${bridgeInfo.expectedExtensionId}`
      : '读不到扩展信息（background 未响应）',
    '在扩展页点「刷新」（manifest 改过必须刷新），或重跑 Install-NativeHost.cmd'
  ));

  const autoOn = options.autoPipeline !== false;
  rows.push(diagnoseRow(
    'ext-auto',
    '自动触发本机管线',
    autoOn ? 'pass' : 'fail',
    autoOn ? '开，下载完成会通知本机' : '关 —— 下载完成后不会通知本机，管线永远不会自己跑',
    '设置里把「自动触发本机管线」打开'
  ));

  const dir = String(options.downloadDir || '');
  rows.push(diagnoseRow(
    'ext-dir',
    '默认下载目录',
    dir ? 'pass' : 'warn',
    dir || '未填写。B 路径靠它定位文件；宿主的兜底逻辑会用下载项的上级目录代替',
    '设置页点「探测默认下载目录」→ 保存设置'
  ));

  const fileName = String(options.fileName || '');
  // 门禁要看「真正进过管线的那一次」：优先用最近一次 bridge 触发的 fileName，
  // 没有触发记录才退回「最近捕获的下载项」。
  // （下载项里可能是一条探针/无关下载，filename 为空，据此判失败会误报。）
  const statusResponse = await sendToBackground({ type: 'getPipelineStatus' });
  const triggers = (statusResponse && statusResponse.triggers) || [];
  const latestTrigger = triggers.slice().sort((a, b) => (b.time || 0) - (a.time || 0))[0];

  let gateName = '';
  let gateSource = '';
  if (latestTrigger && latestTrigger.fileName) {
    gateName = String(latestTrigger.fileName);
    gateSource = `最近一次触发（${new Date(latestTrigger.time).toLocaleString()}）`;
  } else {
    const itemResponse = await sendToBackground({ type: 'getLastDownloadItem' });
    const item = itemResponse && itemResponse.item;
    const field = item ? (item.fields || []).find((entry) => entry[0] === 'filename') : null;
    gateName = String(field ? field[1] || '' : '').replace(/^.*[\\/]/, '');
    gateSource = '最近捕获的下载项';
  }

  // 管线：下载后到底跑哪个脚本，以及它接受哪些文件名
  const pipelineId = String(options.pipeline || 'texttable');
  const pipelineResponse = await sendToBackground({ type: 'listPipelines' });
  const pipelines = (pipelineResponse && Array.isArray(pipelineResponse.pipelines)) ? pipelineResponse.pipelines : null;
  const pipeline = pipelines ? pipelines.find((item) => item.id === pipelineId) : null;

  if (!pipelines) {
    rows.push(diagnoseRow('ext-pipeline', '所选管线', 'warn',
      '读不到 pipelines 列表（本机桥接未连通），此时不会自动触发本机管线'));
  } else if (!pipeline) {
    rows.push(diagnoseRow('ext-pipeline', '所选管线', 'fail',
      `设置里选的管线「${pipelineId}」不在 pipelines 目录里`,
      '打开设置页 → 刷新列表 → 重新选一个管线并保存'));
  } else if (pipeline.valid === false) {
    rows.push(diagnoseRow('ext-pipeline', '所选管线', 'fail',
      `管线「${pipeline.name}」不可用：${pipeline.error}`,
      '按提示修好 pipeline.json 或入口脚本，然后在设置页刷新列表'));
  } else {
    const acceptText = (pipeline.accept && pipeline.accept.length) ? pipeline.accept.join(' / ') : '任意文件';
    rows.push(diagnoseRow('ext-pipeline', '所选管线', 'pass',
      `${pipeline.name} · 接受 ${acceptText} · 入口 ${pipeline.entry}`));
  }

  const normalized = gateName.replace(/ \(\d+\)(\.[^.]+)$/, '$1');
  if (!gateName) {
    rows.push(diagnoseRow(
      'ext-name',
      '文件名门禁',
      'skip',
      `${gateSource}里没有有效文件名（${gateName || '(空)'}），无法判断；导出一份再来体检`,
      ''
    ));
  } else {
    let accepted = false;
    let ruleText = '';
    if (pipeline) {
      const patterns = Array.isArray(pipeline.accept) ? pipeline.accept : [];
      accepted = patterns.length === 0 || patterns.some((pattern) => {
        const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
        return new RegExp('^' + escaped + '$', 'i').test(normalized);
      });
      ruleText = patterns.length ? `管线「${pipeline.name}」接受：${patterns.join(' / ')}` : `管线「${pipeline.name}」不限文件名`;
    } else {
      accepted = false;
      ruleText = '没取到管线，不触发本机管线（不猜文件名规则）';
    }
    rows.push(diagnoseRow(
      'ext-name',
      '文件名门禁',
      accepted ? 'pass' : 'fail',
      `${gateSource}的文件名：${normalized}；${ruleText}`,
      accepted ? '' : '把文档标题改成管线接受的名字，或在管线 pipeline.json 的 accept 里加一条通配符'
    ));
  }

  return rows;
}

async function onDiagnose() {
  const summaryNode = document.getElementById('diagnoseSummary');
  const detailNode = document.getElementById('diagnoseDetail');
  if (!summaryNode || !detailNode) {
    return;
  }
  summaryNode.textContent = '体检中…（本机检查约 2 到 4 秒）';
  detailNode.textContent = '';
  lastDiagnoseReport = '';

  const rows = [];
  try {
    rows.push(...(await collectExtensionChecks()));
  } catch (error) {
    rows.push(diagnoseRow('ext-error', '扩展侧检查', 'warn', '扩展侧检查出错：' + describeError(error)));
  }

  const response = await sendToBackground({ type: 'diagnosePipeline' });
  let report = null;
  if (response && response.ok && response.report) {
    report = response.report;
    for (const check of report.checks || []) {
      rows.push(diagnoseRow(check.id, check.name, check.status, check.detail, check.fix));
    }
  } else {
    rows.push(diagnoseRow(
      'local-error',
      '本机体检',
      'fail',
      '没拿到本机报告：' + ((response && response.error) || '未知原因'),
      '先点「检测本机桥接」；不通就双击 Install-NativeHost.cmd，然后完全退出并重启浏览器'
    ));
  }

  renderDiagnose(rows, report);
}

function renderDiagnose(rows, report) {
  const summaryNode = document.getElementById('diagnoseSummary');
  const detailNode = document.getElementById('diagnoseDetail');
  const counts = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const row of rows) {
    counts[row.status] = (counts[row.status] || 0) + 1;
  }
  const firstFail = rows.find((row) => row.status === 'fail');

  if (firstFail) {
    summaryNode.textContent = `体检不通过 · 第一个断点：${firstFail.name} —— ${firstFail.detail}`;
  } else if (counts.warn > 0) {
    summaryNode.textContent = `链路可通，有 ${counts.warn} 项警告；不影响触发，但建议按修法处理`;
  } else {
    summaryNode.textContent = '全链路正常，可以直接点「文件 → 下载 → 导出为 Excel」';
  }

  const lines = [`结果：${counts.pass} 通过 / ${counts.warn} 警告 / ${counts.fail} 失败 / ${counts.skip} 跳过`];
  if (report && report.reportFile) {
    lines.push(`本机报告：${report.reportFile}`);
  }
  lines.push('');
  for (const row of rows) {
    lines.push(`[${DIAGNOSE_LABELS[row.status] || row.status}] ${row.name}：${row.detail}`);
    if (row.fix && row.status !== 'pass') {
      lines.push(`        修法：${row.fix}`);
    }
  }
  detailNode.textContent = lines.join('\n');
  lastDiagnoseReport = lines.join('\n');
  log(`一键体检：${counts.pass} 通过 / ${counts.warn} 警告 / ${counts.fail} 失败` +
    (firstFail ? `；第一个断点：${firstFail.name}` : '；无阻断项'));
}

async function onCopyDiagnose() {
  if (!lastDiagnoseReport) {
    log('还没有体检结果，先点「开始体检」');
    return;
  }
  try {
    await navigator.clipboard.writeText(lastDiagnoseReport);
    log('已复制体检报告');
  } catch (error) {
    log('复制失败（' + describeError(error) + '），请手动选中文本');
  }
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) {
    return `${value} 字节`;
  }
  if (value < 1024 * 1024) {
    return `${(value / 1024).toFixed(1)} KB（${value.toLocaleString('zh-CN')} 字节）`;
  }
  return `${(value / 1024 / 1024).toFixed(2)} MB（${value.toLocaleString('zh-CN')} 字节）`;
}

function formatDuration(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < 1000) {
    return `${value}ms`;
  }
  if (value < 60000) {
    return `${(value / 1000).toFixed(1)} 秒`;
  }
  return `${Math.floor(value / 60000)} 分 ${Math.round((value % 60000) / 1000)} 秒`;
}

/** 写入链路日志：background 与 writer 都写 doc.writerLog，这里按事件增量展示 */
async function renderWriterLog(entries, initial) {
  let list = entries;
  if (!Array.isArray(list)) {
    const response = await sendToBackground({ type: 'getWriterLog' });
    list = (response && response.entries) || [];
  }
  const slice = initial ? list.slice(-10) : list;
  for (const entry of slice) {
    const key = `${entry.time}|${entry.source}|${entry.step}|${entry.detail}`;
    if (seenWriterLog.has(key)) {
      continue;
    }
    seenWriterLog.add(key);
    const source = entry.source === 'writer' ? '写入页' : '后台';
    const statusText = entry.status === 'fail' ? '失败' : entry.status === 'ok' ? '成功' : entry.status === 'warn' ? '警告' : '进度';
    const errText = entry.errName ? `（${entry.errName}：${entry.errMessage || ''}）` : '';
    log(`${source} · ${entry.step} · ${statusText}：${entry.detail}${errText}`, entry.time);
  }
  if (initial && list.length > 10) {
    log(`（更早的写入日志已省略 ${list.length - 10} 条）`);
  }
}

async function onRetryWriter() {
  const response = await sendToBackground({ type: 'retryWriterJob' });
  if (!response || !response.ok) {
    log('重试失败：' + ((response && response.error) || '未知错误'));
    log('若提示「没有待写入任务」，说明上一次可能已经写成功，或已超过 5 分钟；请重新导出一次');
    return;
  }
  const delivered = response.delivered && response.delivered.ok
    ? `第 ${response.delivered.attempts} 次投递成功`
    : `投递未确认（${(response.delivered && response.delivered.error) || '未知'}），writer 加载后仍会读 session`;
  log(`已把任务重新投递给写入页：jobId=${response.jobId} ${response.fileName || ''}；${delivered}`);
  log('写入页已切到前台；如果停在等待授权，去那一页点「点击授权并写入」');
  await renderWriterLog(null, false);
}

async function refreshDownloads() {
  const response = await sendToBackground({ type: 'listDownloads' });
  const node = document.getElementById('downloads');
  const items = (response && response.items) || [];
  if (items.length === 0) {
    node.textContent = '暂无记录';
    return;
  }

  node.innerHTML = '';
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'list-row';
    const name = document.createElement('span');
    name.textContent = item.fileName || '(未知文件)';
    if (item.moved) {
      name.textContent += '（不在下载目录）';
    }
    const state = document.createElement('span');
    state.className = 'state ' + (item.state === 'complete' ? 'ok' : item.state === 'interrupted' ? 'bad' : '');
    state.textContent = item.moved
      ? '不在下载目录'
      : item.existsUnknown
        ? '无法判断'
        : item.state === 'complete'
          ? '完成'
          : item.state === 'interrupted'
            ? `中断${item.error ? '（' + item.error + '）' : ''}`
            : '进行中';

    const erase = document.createElement('button');
    erase.className = 'mini';
    erase.textContent = '清理';
    erase.title = '只清理 Chrome 下载记录，不删除磁盘文件';
    erase.addEventListener('click', async () => {
      if (await eraseDownloadWithGuard(item.id)) {
        await refreshDownloads();
      }
    });

    row.appendChild(name);
    row.appendChild(state);
    row.appendChild(erase);
    node.appendChild(row);
  }
}

async function onDownload() {
  await loadAndRenderOptions();
  log(`目标文件名：${currentOptions.fileName}`);

  if (!currentOptions.downloadUrlTemplate) {
    log('没有配置导出直链：走页面自己的下载入口（默认 B 路径：放行原始下载，下载完成自动导表）');
    await onHighlight();
    log('请在页面里按高亮的入口操作：左上角「文件」→「下载」→「导出为 Excel」');
    log('点完导出后就不用管了：本机桥接会自动搬运、备份、覆盖、导表，失败自动回滚');
    return;
  }

  log('按配置的直链抓取文件（同源 fetch，带 cookie）…');
  let fetched;
  try {
    fetched = await sendToTab({
      type: 'fetchDownload',
      template: currentOptions.downloadUrlTemplate,
      docId: currentInfo ? currentInfo.docId : ''
    });
  } catch (error) {
    log('直链抓取失败：' + describeError(error));
    await onHighlight();
    return;
  }

  if (!fetched || !fetched.ok) {
    log('直链抓取失败：' + ((fetched && fetched.error) || '未知错误'));
    log('已退化为页面下载入口，请手动点一下');
    await onHighlight();
    return;
  }

  log(`已取到 ${(fetched.size / 1024).toFixed(0)}KB，交给落盘流程…`);
  const saved = await sendToBackground({
    type: 'downloadData',
    base64: fetched.base64,
    mime: fetched.mime,
    fileName: currentOptions.fileName
  });

  if (!saved || !saved.ok) {
    log('落盘失败：' + ((saved && saved.error) || '未知错误'));
    return;
  }

  if (saved.mode === 'fileSystem') {
    log('已派发给写入页，正在写本地目录…');
    const result = await waitWriteResult(15000);
    if (!result) {
      log('写入页还没回报结果（超时 15 秒）：点「打开写入页并重试」可重新投递，并在这里看到它卡在哪一步');
    } else if (result.ok) {
      log(`✔ 已写入 ${result.dirName}/${result.relPath || result.fileName}（${result.size} 字节）`);
      log('已自动触发本机管线：备份旧表 → 覆盖 → 导表（Unity 失败会自动回滚），无需任何命令');
    } else {
      log('需要处理：' + (result.message || '未知'));
      log('已打开写入页处理入口');
    }
    await refreshDownloads();
    return;
  }

  log(`已下载：${saved.absolutePath || saved.fileName}（${saved.state}）`);
  await refreshDownloads();
}

async function waitWriteResult(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await sendToBackground({ type: 'getWriteResult' });
    if (response && response.result) {
      return response.result;
    }
    await sleep(600);
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function onHighlight() {
  let response;
  try {
    response = await sendToTab({ type: 'highlightDownloadEntries' });
  } catch (error) {
    log('高亮失败：' + describeError(error));
    log('请先打开目标文档页（金山文档 / 腾讯文档）');
    return;
  }
  if (!response || !response.ok) {
    log('高亮失败：' + ((response && response.error) || '未知错误'));
    if (response && response.guide) {
      log(response.guide);
    }
    return;
  }
  if (response.mode === 'file-menu') {
    log('已高亮左上角「文件」按钮：点它 → 下载 → 导出为 Excel');
    return;
  }
  log(`已高亮 ${response.count} 个入口`);
}

async function onProbe() {
  log('正在写一个探针文件，用来读默认下载目录…');
  const response = await sendToBackground({ type: 'probeDir' });
  if (response && response.probes) {
    for (const line of response.probes) {
      log('  ' + line);
    }
  }
  if (response && response.notes) {
    for (const line of response.notes) {
      log('  ' + line);
    }
  }
  if (!response || !response.ok) {
    log('探测失败：' + ((response && response.error) || '未知错误'));
    return;
  }

  document.getElementById('downloadDirInfo').textContent = response.dir;
  document.getElementById('downloadDir').value = response.dir;
  currentOptions = Object.assign({}, currentOptions, { downloadDir: response.dir });
  optionsDirty = false;
  log('浏览器默认下载目录：' + response.dir);
  log('已自动写进设置（downloadDir），无需再点「保存设置」');
  log('已记录默认下载目录；正常流程由本机桥接自动搬运，无需手动跑 -FromDownloads');
  log('默认下载目录已记录；手动兜底请用侧边栏的「复制手动兜底命令」');
}

async function onCopyDir() {
  const dir = document.getElementById('downloadDir').value
    || document.getElementById('downloadDirInfo').textContent;
  if (!dir || dir === '未探测') {
    log('还没有探测到路径，先点「探测默认下载目录」');
    return;
  }
  try {
    await navigator.clipboard.writeText(dir);
    log('已复制：' + dir);
  } catch (error) {
    log('复制失败（' + describeError(error) + '），请手动选中上面的路径');
  }
}

async function onPickDir() {
  if (!FsStore.canPick()) {
    log('当前环境没有 showDirectoryPicker，无法直接写绝对路径；请用旧方式（默认下载目录）');
    return;
  }
  try {
    log('打开目录选择器…');
    const currentHandle = await FsStore.getHandle();
    const picked = await FsStore.requestDirectory(currentHandle);
    if (!picked.ok) {
      log(picked.message);
      if (picked.reason === 'picker-error') {
        log('侧边栏里调不起目录选择器时，请点「完整设置页」在普通标签页里选目录，再回到侧边栏');
      }
      return;
    }
    log(picked.message);
    const status = await FsStore.ensureWritable(picked.handle);
    log(status.ok ? `写入权限：可用（${status.via || status.reason}）` : `目录不可写：${status.message}`);
    await refreshDir();
  } catch (error) {
    log(`选择目录失败（步骤：showDirectoryPicker）：${describeError(error)}`);
    log('如果报 SecurityError / NotAllowedError，说明侧边栏不允许弹目录选择器，请改用「完整设置页」操作');
  }
}

async function onGrantDir() {
  if (!FsStore.canPick()) {
    log('当前环境没有 showDirectoryPicker，无法重新授权；请用旧方式（默认下载目录）');
    return;
  }
  const currentHandle = await FsStore.getHandle();
  log(currentHandle ? `重新选择目录以恢复权限（上次：${currentHandle.name}）…` : '还没有选过目录，直接打开选择器…');
  const picked = await FsStore.requestDirectory(currentHandle);
  if (!picked.ok) {
    log(picked.message);
    if (picked.reason === 'picker-error') {
      log('侧边栏里调不起目录选择器时，请点「完整设置页」在普通标签页里重新授权');
    }
    return;
  }
  log(picked.message);
  const status = await FsStore.ensureWritable(picked.handle);
  log(status.ok ? `授权完成，写入权限可用（${status.via || status.reason}）` : `授权后仍不可写：${status.message}`);
  await refreshDir();
}

async function onClearDir() {
  await FsStore.clearHandle();
  log('已清除目录授权（不会删除磁盘上的文件）');
  await refreshDir();
}

async function onTestWrite() {
  try {
    let handle = await FsStore.getHandle();
    let status = handle
      ? await FsStore.ensureWritable(handle)
      : { ok: false, reason: 'no-handle', message: `还没有选择保存目录（${FsStore.browserVersion()}）` };

    if (!status.ok) {
      log(status.message);
      if (!FsStore.canPick()) {
        log('当前环境没有 showDirectoryPicker，无法重新授权；请用旧方式（默认下载目录）');
        return;
      }
      log('打开目录选择器重新授权…');
      const picked = await FsStore.requestDirectory(handle);
      if (!picked.ok) {
        log(picked.message);
        return;
      }
      handle = picked.handle;
      log(picked.message);
      status = await FsStore.ensureWritable(handle);
      if (!status.ok) {
        log(`授权后仍不可写：${status.message}`);
        return;
      }
    }

    const blob = new Blob([`HG4 doc downloader test ${new Date().toISOString()}\n`], { type: 'text/plain' });
    const name = await FsStore.writeFile(handle, 'doc-write-test.txt', blob);
    log(`✔ 测试写入成功：${handle.name}/${name}（${blob.size} 字节，${FsStore.browserVersion()}）`);
  } catch (error) {
    if (error && error.name === 'NotAllowedError') {
      log(`写测试文件失败（${FsStore.browserVersion()}，步骤：createWritable）：需要重新选择目录授权`);
    } else {
      log(`写测试文件失败（步骤：createWritable）：${describeError(error)}`);
    }
  } finally {
    await refreshDir();
  }
}

function openOptionsPage() {
  chrome.tabs.create({ url: chrome.runtime.getURL('options.html') });
}

function openWriterPage() {
  chrome.tabs.create({ url: chrome.runtime.getURL('writer.html') });
}

function log(text, atTime) {
  const node = document.getElementById('status');
  const time = new Date(atTime || Date.now()).toLocaleTimeString();
  const lines = String(text).split('\n');
  for (const line of lines) {
    node.textContent += `[${time}] ${line}\n`;
  }
  const all = node.textContent.split('\n');
  if (all.length > 300) {
    node.textContent = all.slice(all.length - 300).join('\n');
  }
  node.scrollTop = node.scrollHeight;
}
