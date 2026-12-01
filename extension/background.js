// HG4 在线文档生产线 —— 后台服务（Manifest V3 service worker）
//
// 全自动链路（用户只需在页面上点一次「文件 → 下载 → 导出为 Excel」）：
//   downloads.onChanged(complete) 或 writer-result(ok)
//     → triggerPipeline() 通过 Native Messaging 通知本机宿主
//     → 宿主把文件排进队列并拉起一次性 worker
//     → Watch-DocPipeline.ps1 -Once 完成备份 / 覆盖 / Unity 导表 / 失败回滚
//     → 扩展每分钟用 status 消息回读真实的 state.json，显示导表结果。
//   不需要常驻监听进程，也不需要登录自启计划任务。
//
// 两条落盘路径（决定文件先到哪）：
//   A. 拦截下载（实验，默认关闭）：onCreated 命中后 cancel 并重新取字节，
//      IndexedDB Blob → writer.html 用 FSA 写进 table\localization\.incoming；
//      writer 回报成功后由 triggerPipeline({mode:'apply'}) 触发本机管线。
//   B. 放行原始下载（默认）：文件落进浏览器默认下载目录；
//      onChanged(complete) 后由 triggerPipeline({mode:'downloads'}) 把绝对路径交给本机宿主。
//   C. 直链（可选，旧方式）：content.js 同源 fetch 回 base64，直接派发写入。

importScripts('platforms.js', 'intercept.js', 'job-store.js');

// 探针文件名必须是「相对默认下载目录」的纯文件名：
// 不能是绝对路径、不能以点开头（旧实现的 .doc-downloader-probe.txt 就是被 Chrome 拒的原因）。
const kProbeFileNames = ['doc-downloader-probe.txt', 'hg4docprobe.txt'];
const kProbeContent = 'doc-downloader probe';
const kJobKey = 'doc.writeJob';
const kResultKey = 'doc.writeResult';
const kInterceptKey = 'doc.lastIntercept';
// 最近一次「页面自己发起」的下载项原值 + 四层判据结果，供侧边栏展示/复制
const kDownloadItemKey = 'doc.lastDownloadItem';
// writer 页逐步日志（background 与 writer.js 共同追加）与 writer 当前状态
const kWriterLogKey = 'doc.writerLog';
const kWriterStatusKey = 'doc.writerStatus';
// 最近一次派发的指纹（session，按浏览器会话失效）：用于忽略同一导出的重复投递
const kLastDispatchKey = 'doc.lastDispatch';
// 在途派发：同一 jobId 在投递中/已收到结果时，拒绝重复投递（避免 13:35:00 那种二投）
let activeDispatch = null;
// 扩展自己重新发起的下载 id（session）：onCreated 命中就跳过，不再进入拦截流程，彻底断掉「拦截 → 重新下载 → 再拦截」的环
const kSelfDownloadIdsKey = 'doc.selfDownloadIds';
// 同一 object URL 的拦截次数（session）：超过上限就放行默认目录，不允许无限重试
const kUrlAttemptsKey = 'doc.urlAttempts';
const kUrlAttemptWindowMs = 10 * 60 * 1000;
const kUrlAttemptCap = 3;

// B 路径可观测性：下载完成/中断事件、60 秒搬运复查、上次检测到「文件已离开下载目录」
const kDownloadEventsKey = 'doc.downloadEvents';
const kDownloadEventLimit = 20;
const kLastMoveKey = 'doc.lastMoveDetected';
const kDownloadCheckPrefix = 'doc-dlcheck-';
// 下载完成后多久复查文件是否还在下载目录（秒级精度用 alarms，最短 1 分钟）
const kDownloadCheckDelayMinutes = 1;
// A 路径主动 cancel 掉的下载 id（session）：避免把 USER_CANCELED 记成「下载中断」
const kCancelledIdsKey = 'doc.cancelledDownloadIds';

// ---------------------------------------------------------------------------
// 本机桥接（Native Messaging）：下载完成 / FSA 写盘成功 → 直接唤起本机一次性管线。
// 不再需要 Watch-DocPipeline.ps1 常驻监听，也不需要登录自启计划任务。
// 宿主只回一条 ack（Unity 跑在独立 worker 里），扩展用 1 分钟轮询拿最终导表结果。
// ---------------------------------------------------------------------------
const kNativeHostName = 'com.ryh.online_doc_pipeline';
const kExpectedExtensionId = 'jnfcbiapoinbmdlmpnamlbbnjpgpbaec';
// 本机管线目录不写死：由宿主 ping/status 的 root 返回，并缓存到 storage.local，
// 这样换机器、改目录名都不用改代码。
let pipelineRoot = '';
const kPipelineTriggersKey = 'doc.pipelineTriggers';
const kPipelineStatusKey = 'doc.pipelineStatus';
const kPipelineTriggerLimit = 12;
const kPipelineDedupeKey = 'doc.lastPipelineTrigger';
const kPipelineDedupeWindowMs = 30 * 1000;
const kPipelinePollAlarm = 'doc-pipeline-poll';
const kPipelinePollMaxChecks = 40; // Unity 超时 20 分钟，这里留到 40 分钟
const kPipelinesKey = 'doc.pipelines';
// 每个文档各自选的管线：{ "<platform>:<docId>": "<pipelineId>" }
const kDocPipelinesKey = 'doc.docPipelines';
const kPipelinesCacheMs = 5 * 60 * 1000;
const kPipelineTerminalPhases = [
  'done', 'pending-retry', 'expired', 'spawn-failed',
  'pending-retry-failed', 'waiting-editor-timeout'
];
// 同一条通知只保留一个，避免连续导出刷出一屏
const kNotifyResultId = 'doc-pipeline-result';
const kSelfProbeNames = [
  'doc-downloader-probe.txt', 'hg4docprobe.txt', 'doc-write-test.txt'
];

// base64 降级路径仍走 chrome.storage.session（上限 10MB），这里留余量
const kMaxBytes = 6 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 网络层证据：fetch 抛 TypeError 时浏览器不会把真实 net 错误码给 JS，
// 只能靠 webRequest 观察（需要 manifest 里的 "webRequest" 权限）。
// 有了它才能区分「请求没离开浏览器（非法 referrer / 被浏览器拒绝）」和
// 「真的发出去但连接被重置 / 边缘节点 5xx」，也能补上 JS 读不到的 set-cookie。
// ---------------------------------------------------------------------------
const kNetEvents = [];
const kNetEventLimit = 60;

function initNetWatch() {
  const api = chrome.webRequest;
  if (!api || !api.onErrorOccurred || typeof api.onErrorOccurred.addListener !== 'function') {
    return;
  }
  const filter = { urls: ['https://*.kdocs.cn/*', 'https://docs.qq.com/*'] };
  try {
    api.onErrorOccurred.addListener((details) => {
      pushNetEvent({
        kind: 'error',
        url: details.url,
        error: details.error || '(空)',
        method: details.method || '',
        tabId: details.tabId,
        initiator: details.initiator || ''
      });
    }, filter);
    api.onHeadersReceived.addListener((details) => {
      const headers = details.responseHeaders || [];
      const find = (name) => {
        const hit = headers.find((header) => String(header.name || '').toLowerCase() === name);
        return hit ? String(hit.value || '') : '(无)';
      };
      pushNetEvent({
        kind: 'headers',
        url: details.url,
        statusCode: details.statusCode,
        tabId: details.tabId,
        initiator: details.initiator || '',
        headers: {
          contentType: find('content-type'),
          contentLength: find('content-length'),
          contentDisposition: find('content-disposition'),
          setCookieCount: headers.filter((header) => String(header.name || '').toLowerCase() === 'set-cookie').length
        }
      });
    }, filter, ['responseHeaders']);
  } catch (error) {
    console.warn('[doc] webRequest 监听注册失败', error);
  }
}

function pushNetEvent(event) {
  kNetEvents.push(Object.assign({ time: Date.now() }, event));
  if (kNetEvents.length > kNetEventLimit) {
    kNetEvents.splice(0, kNetEvents.length - kNetEventLimit);
  }
}

/** 某次尝试时间窗内的 webRequest 事件（只取最后 3 条，日志别炸） */
function netEventsFor(url, fromMs, toMs) {
  return kNetEvents
    .filter((event) => event.url === url && event.time >= fromMs && event.time <= toMs)
    .slice(-3)
    .map((event) => {
      const who = `initiator=${event.initiator || '(空)'} tabId=${event.tabId}`;
      if (event.kind === 'error') {
        return `error:${event.error}（${who}）`;
      }
      return `HTTP ${event.statusCode}：content-type=${event.headers.contentType}，` +
        `content-length=${event.headers.contentLength}，content-disposition=${event.headers.contentDisposition}，` +
        `set-cookie 条数=${event.headers.setCookieCount}（${who}）`;
    });
}

initNetWatch();

const kDefaultOptions = {
  saveMode: 'fileSystem',
  fileName: '',
  // 下载后执行哪个管线（pipelines\<id>\pipeline.json）
  pipeline: 'texttable',
  downloadUrlTemplate: '',
  expectedDir: '',
  downloadDir: '',
  docId: '',
  silent: true,
  // 下载完成 / 写盘成功后自动通过 Native Messaging 唤起本机管线（关掉就退回手动 -Once）
  autoPipeline: true,
  interceptDownloads: true,
  // 取字节策略：
  //   downloads-fallback（默认，B 路径）：不 cancel 页面自己的下载，让它落进默认下载目录，
  //     下载完成事件直接通过本机桥接触发一次性导表。实测该导出端点对重复取字节不友好
  //     （ERR_CONNECTION_CLOSED），B 路径是当前唯一稳定可用的路径。
  //   intercept-first（A 路径，实验）：先取消再重取字节，直接写盘。只在手动切换到它时启用。
  interceptPolicy: 'downloads-fallback',
  // 取消时机（仅 A 路径生效）：
  //   before：先 cancel 再 fetch（旧行为）
  //   after ：先 fetch，成功后才 cancel —— 用来验证「cancel 是否毁掉了一次性对象」
  cancelTiming: 'before',
  // 页面路径取成功后，对同一 URL 再取一次，用来判定该链接是否一次性（默认关，诊断用）
  repeatFetchCheck: false
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message)
    .then((result) => sendResponse(result))
    .catch((error) => sendResponse({ ok: false, error: errorText(error) }));
  return true; // 异步 sendResponse 必须返回 true
});

chrome.downloads.onChanged.addListener((delta) => {
  const state = delta.state && delta.state.current;
  if (state !== 'complete' && state !== 'interrupted') {
    return;
  }
  handleDownloadStateChange(delta.id, state).catch((error) => {
    console.warn('[doc] 记录下载完成/中断失败', error);
  });
});

/**
 * B 路径的可观测性核心：onChanged 只负责「设置角标」是旧版的问题。
 * 现在把 complete / interrupted 都落成结构化事件 + 一行可读日志：
 *   成功：文件完整路径、大小、耗时、最终 URL
 *   失败：error、已接收/总量、路径、最终 URL
 * 并在完成后 1 分钟复查文件是否还在下载目录（判断 -FromDownloads 有没有搬走）。
 */
async function handleDownloadStateChange(downloadId, state) {
  const options = await getOptions();
  let item = null;
  try {
    const found = await chrome.downloads.search({ id: downloadId });
    item = found && found[0];
  } catch (error) {
    console.warn('[doc] downloads.search 失败', error);
  }
  if (!item) {
    await appendWriterLog({
      step: state === 'complete' ? 'download-complete' : 'download-interrupted',
      status: 'fail',
      detail: `下载 id=${downloadId} 状态=${state}，但 downloads.search 查不到该记录（可能已被手动清理）`
    });
    return;
  }
  if (!isPipelineDownload(item, options)) {
    return; // 与导表无关的下载（图片/普通附件）不刷屏
  }

  const event = buildDownloadEvent(item, state, options);

  // A 路径主动 cancel 会产生 state=interrupted + error=USER_CANCELED，这不是异常中断
  if (state === 'interrupted' && item.error === 'USER_CANCELED' && await isRememberedCancelled(downloadId)) {
    await appendWriterLog({
      step: 'download-cancelled',
      status: 'skip',
      detail: `下载 id=${downloadId} 已由扩展主动取消（A 路径拦截），不记为异常中断`
    });
    return;
  }

  // 同一路径在短时间内被重复使用：前一次还没被搬运，后一次又落到同一个文件名。
  // 这时 Chrome 可能把后一次改名成「文本表 (n).xlsx」，也可能直接覆盖前一次，
  // 前一次的 exists 会被 Chrome 判成 false —— 这正是「文件还在却推断已搬运」的根因。
  const reuse = state === 'complete'
    ? await findRecentPathReuse(event.absolutePath, event.time, event.downloadId)
    : null;
  if (reuse) {
    const dot = event.fileName.lastIndexOf('.');
    const renamedHint = dot > 0
      ? `${event.fileName.slice(0, dot)} (n)${event.fileName.slice(dot)}`
      : `${event.fileName} (n)`;
    event.pathReuse = true;
    event.pathReuseHint =
      `同名前一次下载（id=${reuse.downloadId}，${new Date(reuse.time).toLocaleString()}，` +
      `${Number(reuse.size).toLocaleString('zh-CN')} 字节）尚未被搬运/处理；` +
      `Chrome 可能把它改名为「${renamedHint}」，也可能直接用后一次覆盖了前一次。` +
      '请先确认下载目录里到底有几个同名文件，再决定清理哪一个。';
    await updateDownloadEvent(reuse.downloadId, {
      pathReuse: true,
      supersededBy: event.downloadId,
      ambiguityReason: `exists-ambiguous · 同名路径被后一次下载（id=${event.downloadId}）覆盖，无法判断是否被搬运`
    });
  }

  await appendDownloadEvent(event);

  await appendWriterLog({
    step: state === 'complete' ? 'download-complete' : 'download-interrupted',
    status: state === 'complete' ? 'ok' : 'fail',
    detail: describeDownloadEvent(event)
  });

  if (state === 'complete') {
    // 撞名不是正常完成：必须单独一条警告，避免被「下载完成」的正常日志淹没
    if (event.nameCollision) {
      await appendWriterLog({
        step: 'download-name-collision',
        status: 'warn',
        detail: event.collisionHint
      });
    }
    if (event.pathReuse) {
      await appendWriterLog({
        step: 'download-path-reuse',
        status: 'warn',
        detail: event.pathReuseHint
      });
    }
    if (chrome.alarms) {
      chrome.alarms.create(kDownloadCheckPrefix + item.id, { delayInMinutes: kDownloadCheckDelayMinutes });
    }
    // 这一步取代了「必须常驻跑 -FromDownloads 监听」：下载完成就由扩展直接唤起本机管线。
    const triggered = await triggerPipeline({
      mode: 'downloads',
      file: event.absolutePath,
      dir: event.directory || String(options.downloadDir || ''),
      fileName: event.fileName,
      downloadId: item.id,
      referrer: String(item.referrer || ''),
      url: String(item.url || ''),
      finalUrl: String(item.finalUrl || ''),
      source: 'download-complete',
      fallbackCommand: event.nextCommand
    });
    await appendWriterLog({
      step: 'download-next',
      status: triggered.ok ? 'ok' : 'warn',
      detail: triggered.ok
        ? `下载完成已交给本机桥接自动处理（无需监听命令）；手动兜底命令：${event.nextCommand}`
        : `本机桥接未接管（${triggered.hint || triggered.reason || '未知'}）；请手动执行：${event.nextCommand}`
    });
    if (triggered.skipped) {
      chrome.action.setBadgeText({ text: '✓' });
      chrome.action.setBadgeBackgroundColor({ color: '#2e7d32' });
    } else if (!triggered.ok) {
      chrome.action.setBadgeText({ text: '!' });
      chrome.action.setBadgeBackgroundColor({ color: '#c62828' });
    }
  } else {
    chrome.action.setBadgeText({ text: '!' });
    chrome.action.setBadgeBackgroundColor({ color: '#c62828' });
  }
}

/** 只有和导表有关的下载才记录：Excel 文件名 / 文档站域 / 配置的文件名 */
function isPipelineDownload(item, options) {
  const fileName = String(item.filename || '');
  if (/\.(xlsx|xlsm|xls)$/i.test(fileName)) {
    return true;
  }
  const urlText = `${item.url || ''} ${item.finalUrl || ''} ${item.referrer || ''}`;
  if (/doc\.cn/i.test(urlText)) {
    return true;
  }
  // 扩展自己重新发起的下载（B 路径兜底）也算：它的 url 可能已被 Chrome 改写成 blob/file
  if (item.byExtensionId && item.byExtensionId === chrome.runtime.id) {
    return true;
  }
  const expected = String((options && options.fileName) || '').toLowerCase();
  return !!expected && fileName.toLowerCase().endsWith(expected);
}

/** 下载项 → 结构化事件（字段都在侧边栏「下载完成」卡片里展示） */
function buildDownloadEvent(item, state, options) {
  const absolutePath = String(item.filename || '');
  const fileName = baseName(absolutePath);
  const directory = dirName(absolutePath) || String((options && options.downloadDir) || '');
  const pipelineIdForEvent = String((options && options.pipeline) || '').trim();
  const started = timeValue(item.startTime);
  const ended = timeValue(item.endTime) || Date.now();
  const elapsedMs = started ? Math.max(0, ended - started) : 0;
  const size = Number(item.fileSize) || Number(item.bytesReceived) || 0;
  const finalUrl = String(item.finalUrl || item.url || '');
  const targetDir = directory || '<默认下载目录>';
  // Chrome 撞名会自动改名成「文本表 (1).xlsx」，这不是正常完成，要在日志和侧边栏显式提示
  const nameCollision = / \(\d+\)\.[^.]+$/.test(fileName);
  return {
    time: Date.now(),
    state,
    downloadId: item.id,
    fileName,
    absolutePath,
    directory,
    size,
    bytesReceived: Number(item.bytesReceived) || 0,
    totalBytes: Number(item.totalBytes) || 0,
    elapsedMs,
    finalUrl,
    url: String(item.url || ''),
    referrer: String(item.referrer || ''),
    error: String(item.error || ''),
    exists: item.exists,
    nameCollision,
    collisionHint: nameCollision
      ? `下载目录已有同名文件，Chrome 已改名为 ${fileName}；请清理或确认脚本能识别带后缀的文件（当前匹配规则：文本表*.xlsx）`
      : '',
    // 手动兜底命令（本机桥接没装/没触发时才用；正常流程不需要敲任何命令）
    nextCommand: pipelineRoot && pipelineIdForEvent
      ? `powershell -NoProfile -ExecutionPolicy Bypass -File "${pipelineRoot}\\local\\Run-Pipeline.ps1" -PipelineId ${pipelineIdForEvent} -File "${absolutePath}"`
      : '（本机管线目录或管线未知，先装好桥接并在侧边栏选管线）',
    checkedAt: 0,
    movedAt: 0,
    movedReason: '',
    existsUnknown: false,
    pathReuse: false,
    pathReuseHint: '',
    supersededBy: 0,
    ambiguityReason: '',
    checkRaw: ''
  };
}

function describeDownloadEvent(event) {
  const sizeText = event.size ? `${Number(event.size).toLocaleString('zh-CN')} 字节` : '未知';
  if (event.state === 'interrupted') {
    return `下载中断 · error=${event.error || '(无)'} · 已接收=${Number(event.bytesReceived).toLocaleString('zh-CN')}/` +
      `${Number(event.totalBytes).toLocaleString('zh-CN')} · 路径=${event.absolutePath || '(未知)'} · 最终 URL=${event.finalUrl || '(无)'}`;
  }
  const base = `下载完成 · 文件=${event.absolutePath || event.fileName || '(未知)'} · 大小=${sizeText} · ` +
    `耗时=${formatDuration(event.elapsedMs)} · 最终 URL=${event.finalUrl || '(无)'}`;
  if (event.nameCollision) {
    return base + ' · ' + event.collisionHint;
  }
  return base;
}

/** DownloadItem 的 startTime/endTime 是 ISO 字符串，这里两种形态都兼容 */
function timeValue(value) {
  if (!value) {
    return 0;
  }
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function formatDuration(ms) {
  const value = Number(ms) || 0;
  if (value < 1000) {
    return `${value}ms`;
  }
  if (value < 60000) {
    return `${(value / 1000).toFixed(1)}s`;
  }
  return `${Math.floor(value / 60000)}m${Math.round((value % 60000) / 1000)}s`;
}

function baseName(path) {
  return String(path || '').replace(/^.*[\\/]/, '');
}

/** 只取目录，保留盘符：C:\Users\x\Downloads\a.xlsx → C:\Users\x\Downloads */
function dirName(path) {
  const text = String(path || '');
  const index = Math.max(text.lastIndexOf('\\'), text.lastIndexOf('/'));
  return index > 0 ? text.slice(0, index).replace(/[\\/]+$/, '') : '';
}

async function appendDownloadEvent(event) {
  const stored = await chrome.storage.local.get(kDownloadEventsKey);
  const list = (Array.isArray(stored[kDownloadEventsKey]) ? stored[kDownloadEventsKey] : [])
    .filter((entry) => entry && entry.downloadId !== event.downloadId)
    .concat([event])
    .slice(-kDownloadEventLimit);
  await chrome.storage.local.set({ [kDownloadEventsKey]: list });
  return list;
}

async function updateDownloadEvent(downloadId, patch) {
  const stored = await chrome.storage.local.get(kDownloadEventsKey);
  const list = (Array.isArray(stored[kDownloadEventsKey]) ? stored[kDownloadEventsKey] : [])
    .map((entry) => (entry && entry.downloadId === downloadId ? Object.assign({}, entry, patch) : entry));
  await chrome.storage.local.set({ [kDownloadEventsKey]: list });
  return list.find((entry) => entry && entry.downloadId === downloadId) || null;
}

// 下载完成 1 分钟后复查：文件还在 → 本机桥接可能没接管；文件已不在 → 推断已被宿主搬进 staging。
// 这条只是 exists 推断，真正的导表结果以 pipeline-status 卡片从 state.json 读到的为准。
if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    const name = String((alarm && alarm.name) || '');
    if (name === kPipelinePollAlarm) {
      refreshPipelineStatus().catch((error) => {
        console.warn('[doc] 本机管线状态轮询失败', error);
      });
      return;
    }
    if (!name.startsWith(kDownloadCheckPrefix)) {
      return;
    }
    const downloadId = Number(name.slice(kDownloadCheckPrefix.length));
    runDownloadCheck(downloadId).catch((error) => {
      console.warn('[doc] 下载复查失败', error);
    });
  });
}

const kPathReuseWindowMs = 15 * 60 * 1000;

/** 找出「同一落盘路径、短时间内、更早的那条完成事件」。找不到返回 null。 */
async function findRecentPathReuse(absolutePath, time, downloadId) {
  if (!absolutePath) {
    return null;
  }
  const stored = await chrome.storage.local.get(kDownloadEventsKey);
  const list = stored[kDownloadEventsKey] || [];
  const previous = list
    .filter((entry) => entry && entry.state === 'complete' &&
      entry.downloadId !== downloadId &&
      // 已经确凿搬运过的前一条不用再提示：同名路径复用只对「前一条还没被处理」有意义
      Number(entry.movedAt) === 0 &&
      String(entry.absolutePath || '') === String(absolutePath) &&
      Math.abs(Number(entry.time) - Number(time)) <= kPathReuseWindowMs)
    .sort((a, b) => Number(a.time) - Number(b.time));
  return previous.length ? previous[previous.length - 1] : null;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 按「落盘绝对路径」精确查同名下载项；filename 查询不可用时退化为全量过滤。 */
async function searchSamePathItems(absolutePath) {
  if (!absolutePath) {
    return { items: [], mode: '路径为空，未查询' };
  }
  try {
    const found = await chrome.downloads.search({
      filename: new RegExp('^' + escapeRegExp(absolutePath) + '$')
    });
    return { items: found || [], mode: 'filename 精确匹配' };
  } catch (error) {
    const all = await chrome.downloads.search({});
    return {
      items: (all || []).filter((entry) => String(entry.filename || '') === String(absolutePath)),
      mode: `filename 查询不可用，退化为全量过滤（${errorText(error)}）`
    };
  }
}

/** search 返回的字段原样写日志，避免再下「结论先行」的误判。 */
function describeSearchItem(item) {
  if (!item) { return 'search 未返回条目'; }
  const endText = Number(item.endTime) ? new Date(Number(item.endTime)).toLocaleString() : '(无)';
  return `search(id=${item.id}) → filename=${item.filename || '(无)'} · finalUrl=${item.finalUrl || '(无)'} · ` +
    `exists=${String(item.exists)} · state=${item.state || '(无)'} · bytesReceived=${item.bytesReceived} · ` +
    `totalBytes=${item.totalBytes} · fileSize=${item.fileSize} · endTime=${endText} · ` +
    `error=${item.error || '(无)'} · url=${item.url || '(无)'}`;
}

function describeSamePathItems(items, selfId) {
  if (!items.length) { return '同名路径没有其它下载项'; }
  return '同名路径其它下载项：' + items.map((entry) =>
    `id=${entry.id}(exists=${String(entry.exists)},endTime=${Number(entry.endTime) ? new Date(Number(entry.endTime)).toLocaleString() : '(无)'})`
  ).join('；');
}

async function runDownloadCheck(downloadId) {
  const stored = await chrome.storage.local.get(kDownloadEventsKey);
  const event = (stored[kDownloadEventsKey] || []).find((entry) => entry && entry.downloadId === downloadId);
  if (!event || event.state !== 'complete') {
    return;
  }
  // 已经复查过（或用户手动清理过记录）就不再判断：erase 之后 search 必然查不到，
  // 不能把「查不到」当成「已被搬运」。
  if (event.checkedAt) {
    return;
  }

  // 同名路径已经被后一次下载用过：任何 exists 结论都不可信，直接判「无法判断」，也不 erase
  if (event.supersededBy) {
    const reason = event.ambiguityReason ||
      `exists-ambiguous · 同名路径被后一次下载（id=${event.supersededBy}）覆盖，无法判断是否被搬运`;
    await updateDownloadEvent(downloadId, {
      checkedAt: Date.now(),
      movedAt: 0,
      existsUnknown: true,
      ambiguityReason: reason
    });
    await appendWriterLog({
      step: 'download-moved',
      status: 'warn',
      detail: `下载完成 1 分钟后复查：id=${downloadId} ${reason}。保留下载记录，不做 erase`
    });
    return;
  }

  let item = null;
  let searchError = '';
  try {
    const found = await chrome.downloads.search({ id: downloadId });
    item = found && found[0];
  } catch (error) {
    searchError = errorText(error);
    console.warn('[doc] 复查 search 失败', error);
  }

  if (!item) {
    // 记录不在了 ≠ 文件被搬走：这是「无法判断」，必须显式写出来，不能静默成功
    const reason = searchError
      ? `exists-unknown · 复查 search 失败（${searchError}）`
      : 'exists-unknown · 下载记录已被清理，无法再判断文件是否被搬运';
    await updateDownloadEvent(downloadId, {
      checkedAt: Date.now(),
      existsUnknown: true,
      movedAt: 0,
      movedReason: reason
    });
    await appendWriterLog({
      step: 'download-moved',
      status: 'warn',
      detail: `下载完成 1 分钟后复查：id=${downloadId} ${reason}。保留下载记录，不做 erase`
    });
    return;
  }

  // 先把 search 的原始字段和同名路径情况写进日志，结论随后给出
  const rawText = describeSearchItem(item);
  const samePath = await searchSamePathItems(event.absolutePath);
  const others = samePath.items.filter((entry) => entry.id !== downloadId);
  await appendWriterLog({
    step: 'download-check-raw',
    status: 'skip',
    detail: `${rawText}；查询方式：${samePath.mode}；${describeSamePathItems(others, downloadId)}`
  });

  const thisEnd = Number(item.endTime) || Number(item.startTime) || 0;
  const laterSamePath = others.filter((entry) =>
    (Number(entry.endTime) || Number(entry.startTime) || 0) > thisEnd);
  const earlierAliveSamePath = others.filter((entry) =>
    entry.exists !== false && (Number(entry.endTime) || Number(entry.startTime) || 0) <= thisEnd);
  const bytesIncomplete = Number(item.bytesReceived) > 0 &&
    Number(item.totalBytes) > 0 && Number(item.bytesReceived) !== Number(item.totalBytes);
  const sizeMismatch = Number(item.fileSize) > 0 && Number(event.size) > 0 &&
    Number(item.fileSize) !== Number(event.size);

  const ambiguityReasons = [];
  if (item.state !== 'complete') {
    ambiguityReasons.push(`下载状态=${item.state || '(无)'}，不是 complete`);
  }
  if (laterSamePath.length > 0) {
    ambiguityReasons.push(`同名路径有 ${laterSamePath.length} 个更晚的下载项（` +
      laterSamePath.map((entry) => `id=${entry.id}`).join('、') + '），文件可能被后一次覆盖');
  }
  if (earlierAliveSamePath.length > 0) {
    ambiguityReasons.push(`同名路径还有更早的下载项仍存在（` +
      earlierAliveSamePath.map((entry) => `id=${entry.id}`).join('、') + '），磁盘上可能存在两个同名文件');
  }
  if (bytesIncomplete) {
    ambiguityReasons.push(`bytesReceived(${item.bytesReceived}) ≠ totalBytes(${item.totalBytes})，记录不完整`);
  }
  if (sizeMismatch) {
    ambiguityReasons.push(`fileSize(${item.fileSize}) ≠ 事件记录体积(${event.size})，记录与下载项不一致`);
  }

  const ambiguous = async (reasonText, extraPatch) => {
    await updateDownloadEvent(downloadId, Object.assign({
      checkedAt: Date.now(),
      movedAt: 0,
      existsUnknown: true,
      ambiguityReason: reasonText,
      checkRaw: rawText,
      samePathInfo: describeSamePathItems(others, downloadId)
    }, extraPatch || {}));
    await appendWriterLog({
      step: 'download-moved',
      status: 'warn',
      detail: `下载完成 1 分钟后复查：${reasonText}。文件是否被搬运请以 heartbeat.json / 日志 / .incoming 为准；` +
        '保留下载记录，不做 erase'
    });
  };

  if (item.exists === true) {
    await updateDownloadEvent(downloadId, {
      checkedAt: Date.now(),
      exists: true,
      movedAt: 0,
      checkRaw: rawText,
      samePathInfo: describeSamePathItems(others, downloadId)
    });
    await appendWriterLog({
      step: 'download-moved',
      status: 'fail',
      detail: `下载完成 1 分钟后复查：${event.fileName} 仍在下载目录（${event.absolutePath}）→ ` +
        `本机桥接可能没安装/没触发，或 Unity 占用导致排队（退出码 3 会自动补跑）。手动兜底：${event.nextCommand}`
    });
    return;
  }

  if (item.exists !== false) {
    await ambiguous(`exists-ambiguous · search 返回的 exists=${String(item.exists)}（不是布尔值），无法判断`);
    return;
  }

  // exists === false：只有「没有任何同名路径的更晚/更早存活项」才允许推断已搬运
  if (ambiguityReasons.length > 0) {
    await ambiguous('exists-ambiguous · ' + ambiguityReasons.join('；'));
    return;
  }

  const movedAt = Date.now();
  await updateDownloadEvent(downloadId, {
    checkedAt: movedAt,
    movedAt,
    exists: false,
    checkRaw: rawText,
    samePathInfo: describeSamePathItems(others, downloadId)
  });
  await chrome.storage.local.set({
    [kLastMoveKey]: { time: movedAt, fileName: event.fileName, downloadId, absolutePath: event.absolutePath }
  });
  await appendWriterLog({
    step: 'download-moved',
    status: 'ok',
    detail: `下载完成 1 分钟后复查：${event.fileName} 已不在下载目录（exists=false，且同名路径没有其它下载项）→ ` +
      '推断已被本机宿主搬进 staging（这是 exists 推断；导表是否成功请看「本机自动管线」卡片里的 state.json 结果）。复查完成，现在清理该条下载记录'
  });
  // 只有「exists===false + 无同名覆盖」这条确凿分支才允许 erase
  try {
    await chrome.downloads.erase({ id: downloadId }); // 只清记录，不删磁盘文件
    await appendWriterLog({
      step: 'download-erase',
      status: 'ok',
      detail: `确凿搬运（exists=false，无同名覆盖），已清理下载记录 id=${downloadId}（只删记录，不删磁盘文件）`
    });
  } catch (error) {
    await appendWriterLog({
      step: 'download-erase',
      status: 'skip',
      detail: `复查通过，但清理下载记录 id=${downloadId} 失败：${errorText(error)}（不影响搬运）`
    });
  }
}


chrome.downloads.onCreated.addListener((item) => {
  // 扩展自己重新发起的下载（reissueDownload）不进拦截流程：这就是「重复拦截」的根源
  isRememberedSelfDownload(item)
    .then((self) => {
      if (self) {
        appendWriterLog({
          step: 'intercept-self',
          status: 'skip',
          detail: `下载 id=${item.id} 是本扩展重新发起的（session 记录命中），不进入 A 路径判据，避免拦截循环`
        });
        return null;
      }
      // 先把页面自己发起的下载项原值落盘：用户再点一次导出，侧边栏就能看到真实字段
      return recordDownloadItem(item).then(() => interceptDownload(item));
    })
    .catch((error) => {
      recordIntercept({
        step: 'intercept',
        status: 'error',
        message: '拦截流程异常：' + errorText(error)
      });
    });
});

/** 侧边栏打开时点工具栏图标直接展开；API 不可用时退回普通标签页，不静默 */
function setupSidePanel() {
  const api = chrome.sidePanel;
  if (!api || typeof api.setPanelBehavior !== 'function') {
    chrome.storage.local.set({
      'doc.sidePanel': {
        supported: false,
        message: '当前 Chrome 没有 sidePanel API（需要 Chrome 114+）：点工具栏图标会打开普通标签页'
      }
    });
    return;
  }
  api.setPanelBehavior({ openPanelOnActionClick: true }).catch((error) => {
    chrome.storage.local.set({
      'doc.sidePanel': { supported: false, message: '设置侧边栏行为失败：' + errorText(error) }
    });
  });
}
setupSidePanel();

// 浏览器重启后如果有还没拿到结果的触发记录，把 1 分钟轮询重新挂上（alarm 本身会保留，
// 这里主要兜住 service worker 被回收后没有再 create 的情况）。
if (chrome.runtime.onStartup && chrome.alarms) {
  chrome.runtime.onStartup.addListener(async () => {
    try {
      const stored = await chrome.storage.local.get(kPipelineTriggersKey);
      const pending = (stored[kPipelineTriggersKey] || []).some((entry) => entry && entry.status === 'queued');
      if (pending) {
        chrome.alarms.create(kPipelinePollAlarm, { delayInMinutes: 1, periodInMinutes: 1 });
      }
    } catch (error) {
      console.warn('[doc] 恢复管线轮询失败', error);
    }
  });
}

// sidePanel 可用时，openPanelOnActionClick 会吃掉点击，这里不会触发；
// 只有 API 不可用（上面的分支）时才会走到这里，用标签页打开同一个界面。
chrome.action.onClicked.addListener(() => {
  if (!chrome.sidePanel || typeof chrome.sidePanel.setPanelBehavior !== 'function') {
    chrome.tabs.create({ url: chrome.runtime.getURL('sidepanel.html') });
  }
});

/** 把下载项原值 + 后续判据结果写进 local storage；扩展自己发起的下载不覆盖真实值 */
async function recordDownloadItem(item, decision) {
  const self = DocIntercept.detectSelfDownload(item, chrome.runtime.id);
  if (!item || self.hit) {
    return;
  }
  const payload = {
    time: Date.now(),
    fields: DocIntercept.describeItem(item),
    decision: decision || null
  };
  // DevTools（service worker）里也留一份完整原值，方便对着看
  console.info('[doc] downloads.onCreated', item);
  await chrome.storage.local.set({ [kDownloadItemKey]: payload });
}

/** 判据结果补写进刚才那条下载项记录（判据是在拿到 options 后才算的） */
async function attachDecision(item, decision) {
  const stored = await chrome.storage.local.get(kDownloadItemKey);
  const current = stored[kDownloadItemKey];
  if (!current || !current.fields) {
    return;
  }
  const idField = current.fields.find((field) => field[0] === 'id');
  if (!idField || idField[1] !== String(item.id)) {
    return; // 期间又来了新的下载项，不要覆盖
  }
  await chrome.storage.local.set({
    [kDownloadItemKey]: Object.assign({}, current, { decision })
  });
}

/** 逐层判据的可读文本，命中/未命中都带实际值 */
function describeLayers(decision) {
  if (!decision || !decision.layers || decision.layers.length === 0) {
    return '';
  }
  return decision.layers
    .map((layer) => `判据${layer.id}（${layer.name}）${layer.hit ? '命中' : '未命中'}：${layer.detail}`)
    .join('\n');
}

async function handleMessage(message) {
  switch (message && message.type) {
    case 'getOptions':
      return { ok: true, options: await getOptions() };
    case 'saveOptions': {
      const saved = await saveOptions(message.options || {});
      return { ok: true, options: saved };
    }
    case 'probeDir':
      return await probeDownloadDir();
    case 'downloadData':
      return await downloadFromBase64(message);
    case 'listDownloads':
      return await listDownloads();
    case 'getDownloadEvents': {
      const stored = await chrome.storage.local.get([kDownloadEventsKey, kLastMoveKey]);
      return {
        ok: true,
        events: stored[kDownloadEventsKey] || [],
        lastMove: stored[kLastMoveKey] || null
      };
    }
    case 'eraseDownload': {
      const downloadId = Number(message.downloadId);
      if (!Number.isFinite(downloadId)) {
        return { ok: false, error: 'downloadId 无效' };
      }

      const stored = await chrome.storage.local.get(kDownloadEventsKey);
      const event = (stored[kDownloadEventsKey] || []).find((entry) => entry && entry.downloadId === downloadId);
      if (!event) {
        return { ok: false, error: `下载记录 id=${downloadId} 在扩展事件列表里已不存在` };
      }

      // 手动清理会抹掉 60 秒复查的唯一依据：没复查过就先要用户确认，不能默默让后面的复查变成 exists-unknown
      if (!event.checkedAt && !message.force) {
        return {
          ok: false,
          needsConfirm: true,
          reason: '这条下载还没做 1 分钟复查，清理后无法再推断文件是否已被搬运'
        };
      }

      try {
        await chrome.downloads.erase({ id: downloadId });
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
      try {
        await chrome.alarms.clear(kDownloadCheckPrefix + downloadId);
      } catch (error) {
        console.warn('[doc] 清理复查 alarm 失败', error);
      }
      const alreadyChecked = !!event.checkedAt;
      const confirmedMoved = Number(event.movedAt) > 0;
      // 只有已确凿判定搬运的条目保留结论；其余记录一旦删掉，就再也无法复查 → 一律 unknown
      const wasUnknown = !confirmedMoved;
      await updateDownloadEvent(downloadId, {
        checkedAt: Date.now(),
        existsUnknown: wasUnknown,
        movedAt: Number(event.movedAt) || 0,
        movedReason: confirmedMoved
          ? event.movedReason
          : (alreadyChecked
            ? 'exists-unknown · 用户手动清理了下载记录（复查未得确凿结论，之后无法再判断是否被搬运）'
            : 'exists-unknown · 用户手动清理了下载记录，未做 1 分钟复查')
      });
      await appendWriterLog({
        step: 'download-erase',
        status: 'warn',
        detail: `用户手动清理下载记录 id=${downloadId}（只删记录，不删磁盘文件）；` +
          (confirmedMoved
            ? '该条已确凿复查过，结论保留'
            : (alreadyChecked
              ? '该条复查未得确凿结论 → 标记 exists-unknown'
              : '未做 1 分钟复查 → 标记 exists-unknown，无法再推断是否搬运'))
      });
      return { ok: true, existsUnknown: wasUnknown };
    }
    case 'getWriteResult': {
      const stored = await chrome.storage.session.get(kResultKey);
      return { ok: true, result: stored[kResultKey] || null };
    }
    case 'retryWriterJob':
      return await retryWriterJob();
    case 'getWriterLog': {
      const stored = await chrome.storage.local.get(kWriterLogKey);
      return { ok: true, entries: stored[kWriterLogKey] || [] };
    }
    case 'clearWriteResult':
      await chrome.storage.session.remove(kResultKey);
      return { ok: true };
    case 'getInterceptStatus': {
      const stored = await chrome.storage.local.get(kInterceptKey);
      return { ok: true, last: stored[kInterceptKey] || null };
    }
    case 'getLastDownloadItem': {
      const stored = await chrome.storage.local.get(kDownloadItemKey);
      return { ok: true, item: stored[kDownloadItemKey] || null };
    }
    case 'getSidePanelStatus': {
      const stored = await chrome.storage.local.get('doc.sidePanel');
      const supported = !!(chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === 'function');
      return { ok: true, supported, info: stored['doc.sidePanel'] || null };
    }
    case 'getBridgeInfo':
      return await getBridgeInfo();
    case 'listPipelines': {
      const pipelines = await getPipelineListCached({ force: true });
      return { ok: Array.isArray(pipelines), pipelines: pipelines || [] };
    }
    case 'setDocPipeline': {
      const docKey = String(message.docKey || '');
      const pipelineId = String(message.pipelineId || '');
      if (!docKey || !pipelineId) {
        return { ok: false, error: '缺少 docKey 或 pipelineId' };
      }
      const stored = await chrome.storage.local.get(kDocPipelinesKey);
      const map = Object.assign({}, stored[kDocPipelinesKey] || {});
      map[docKey] = pipelineId;
      await chrome.storage.local.set({ [kDocPipelinesKey]: map });
      return { ok: true, docKey, pipelineId };
    }
    case 'getDocPipeline': {
      const docKey = String(message.docKey || '');
      const stored = await chrome.storage.local.get(kDocPipelinesKey);
      const map = stored[kDocPipelinesKey] || {};
      return { ok: true, pipelineId: docKey ? (map[docKey] || '') : '' };
    }
    case 'diagnosePipeline': {
      // 一键体检：本机报告由宿主跑 Test-DocPipeline.ps1 产出；扩展侧那几环在 sidepanel 里合并
      const options = await getOptions();
      const dir = String((message.payload && message.payload.dir) || options.downloadDir || '');
      const reply = await sendNative({ type: 'diagnose', dir });
      if (!reply || !reply.report) {
        const hint = nativeErrorMessage((reply && reply.error) || '本机宿主没有返回体检报告');
        await appendWriterLog({ step: 'diagnose', status: 'fail', detail: `本机体检没跑起来：${hint}` });
        return { ok: false, error: hint, reply: reply || null };
      }
      const report = reply.report;
      const summary = report.summary || { pass: 0, warn: 0, fail: 0, skip: 0 };
      await appendWriterLog({
        step: 'diagnose',
        status: summary.fail > 0 ? 'fail' : (summary.warn > 0 ? 'warn' : 'ok'),
        detail: `本机体检完成 · ${summary.pass} 通过 / ${summary.warn} 警告 / ${summary.fail} 失败` +
          (report.firstFailure ? `；第一个断点：${report.firstFailure.name}` : '；无阻断项')
      });
      return { ok: true, report, reportFile: reply.reportFile || '' };
    }
    case 'probeBridge': {
      const reply = await sendNative({ type: 'ping' });
      const stored = await chrome.storage.local.get(kPipelineStatusKey);
      await chrome.storage.local.set({
        [kPipelineStatusKey]: Object.assign({}, stored[kPipelineStatusKey] || {}, {
          time: Date.now(),
          bridgeOk: !!reply.ok,
          error: reply.ok ? '' : nativeErrorMessage(reply.error),
          ping: reply
        })
      });
      await appendWriterLog({
        step: 'bridge-ping',
        status: reply.ok ? 'ok' : 'fail',
        detail: reply.ok
          ? `本机桥接可用 · protocol=${reply.protocol || '?'} · worker=${reply.worker && reply.worker.alive ? '在跑' : '空闲'} · ` +
            `allowed_origins=${(Array.isArray(reply.allowedOrigins) ? reply.allowedOrigins : []).join(',')}`
          : `本机桥接不可用：${nativeErrorMessage(reply.error)}`
      });
      return { ok: !!reply.ok, reply, hint: reply.ok ? '' : nativeErrorMessage(reply.error) };
    }
    case 'getPipelineStatus': {
      const stored = await chrome.storage.local.get([kPipelineTriggersKey, kPipelineStatusKey]);
      return {
        ok: true,
        triggers: stored[kPipelineTriggersKey] || [],
        status: stored[kPipelineStatusKey] || null
      };
    }
    case 'refreshPipelineStatus':
      return await refreshPipelineStatus();
    case 'triggerPipelineNow':
      return await triggerPipeline(message.payload || { mode: 'apply', source: 'manual' });
    default:
      return { ok: false, error: `未知消息类型：${message && message.type}` };
  }
}

function errorText(error) {
  return String(error && error.message ? error.message : error);
}

async function getOptions() {
  const stored = await chrome.storage.local.get(kDefaultOptions);
  return Object.assign({}, kDefaultOptions, stored);
}

async function saveOptions(patch) {
  const next = Object.assign({}, await getOptions(), patch);
  await chrome.storage.local.set(next);
  return next;
}

// ---------------------------------------------------------------------------
// 本机桥接：sendNativeMessage 只取宿主的第一条消息作为响应，所以宿主必须立刻回 ack，
// Unity 批处理由宿主拉起的独立 worker 跑。这里再用 1 分钟轮询拿真实导表结果。
// ---------------------------------------------------------------------------

function sendNative(message) {
  return new Promise((resolve) => {
    if (!chrome.runtime.sendNativeMessage) {
      resolve({ ok: false, error: '当前浏览器没有 runtime.sendNativeMessage（扩展未声明 nativeMessaging 权限？）' });
      return;
    }
    try {
      chrome.runtime.sendNativeMessage(kNativeHostName, message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) {
          resolve({ ok: false, error: error.message || String(error) });
          return;
        }
        resolve(response || { ok: false, error: '本机宿主返回了空响应' });
      });
    } catch (error) {
      resolve({ ok: false, error: errorText(error) });
    }
  });
}

/** 从本机宿主拿管线根目录；拿不到就保持空字符串，绝不猜一个绝对路径 */
async function ensurePipelineRoot(options) {
  const force = !!(options && options.force);
  if (pipelineRoot && !force) { return pipelineRoot; }

  // 根目录必须以宿主当前的回答为准。缓存只用于「宿主的回答暂时拿不到」时减少等待，
  // 绝不能反过来用旧缓存去覆盖宿主 —— 之前目录改名后提示仍然是老路径就是这个原因。
  let reply = null;
  try {
    reply = await sendNative({ type: 'ping' });
  } catch (error) {
    // 桥接没装 / 浏览器还没重启读到新注册表，都会走到这里
  }

  if (reply && reply.ok && reply.root) {
    pipelineRoot = String(reply.root);
    await chrome.storage.local.set({ 'doc.pipelineRoot': pipelineRoot });
    return pipelineRoot;
  }

  // 宿主明确不可用：清掉旧缓存，避免下次继续显示已经不存在的目录
  pipelineRoot = '';
  await chrome.storage.local.remove('doc.pipelineRoot');
  return '';
}

// service worker 可能因为一次下载事件被直接唤醒，启动时先把根目录取回来
ensurePipelineRoot().catch(() => {});

function nativeErrorMessage(error) {
  const text = String(error || '');
  if (/not found|not registered|找不到|未注册/i.test(text)) {
    // 注意：浏览器只在启动时读注册表。改过宿主名或重装后必须完全退出浏览器再打开，
    // 否则即使注册表已经写对了，这里仍然报 not found。
    const install = pipelineRoot
      ? `${pipelineRoot}\\local\\Install-NativeHost.cmd`
      : '生产线的 local\\Install-NativeHost.cmd（装好后会显示完整路径）';
    return `${text}；浏览器没找到宿主「${kNativeHostName}」。顺序：①双击 ${install}；` +
      '②完全退出并重启浏览器（不是只关窗口）；③重载扩展。注册表只在浏览器启动时读取。';
  }
  if (/forbidden|access|禁止|不匹配/i.test(text)) {
    return `${text}；宿主 allowed_origins 与扩展 ID 不匹配。请确认 chrome://extensions 里的 ID 是 ${kExpectedExtensionId}，再重跑一次安装脚本`;
  }
  return text;
}

function bridgeInstallCommand() {
  if (!pipelineRoot) { return '（装好本机桥接后自动显示）'; }
  return `powershell -NoProfile -ExecutionPolicy Bypass -File "${pipelineRoot}\\local\\Install-NativeHost.ps1"`;
}

function newRequestId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function appendPipelineTrigger(record) {
  const stored = await chrome.storage.local.get(kPipelineTriggersKey);
  const list = (Array.isArray(stored[kPipelineTriggersKey]) ? stored[kPipelineTriggersKey] : [])
    .concat([record])
    .slice(-kPipelineTriggerLimit);
  await chrome.storage.local.set({ [kPipelineTriggersKey]: list });
}

/** 一次性安装/排查桥接的静态信息（侧边栏和设置页共用） */
async function getBridgeInfo() {
  const options = await getOptions();
  // 侧边栏每次「检测本机桥接 / 刷新」都重新问一次宿主，马上纠正旧缓存
  await ensurePipelineRoot({ force: true });
  return {
    ok: true,
    extensionId: chrome.runtime.id,
    expectedExtensionId: kExpectedExtensionId,
    extensionIdMatches: chrome.runtime.id === kExpectedExtensionId,
    hostName: kNativeHostName,
    root: pipelineRoot,
    installCommand: bridgeInstallCommand(),
    installerCmd: pipelineRoot
      ? `${pipelineRoot}\\local\\Install-NativeHost.cmd`
      : '（装好本机桥接后自动显示）',
    autoPipeline: options.autoPipeline !== false
  };
}

/**
 * 下载完成（B 路径）或 FSA 写盘成功（A 路径）后，通知本机宿主跑一次管线。
 * 这是「点一次导出 → 导表全自动」的触发器，替代原来的常驻监听进程。
 */
async function triggerPipeline(payload) {
  const options = await getOptions();
  if (options.autoPipeline === false) {
    await appendWriterLog({
      step: 'pipeline-trigger',
      status: 'skip',
      detail: '设置里关闭了「自动触发本机管线」；文件已落盘，需要手动跑 -Once'
    });
    return { ok: false, skipped: true, reason: 'disabled' };
  }

  const mode = payload.mode === 'apply' ? 'apply' : 'downloads';
  const file = String(payload.file || '');
  // 管线优先级：调用方显式指定 > 该文档单独选的 > 全局默认（设置页里的那份）
  let docPipeline = '';
  let docKey = '';
  if (!payload.pipeline) {
    const storedDocPipelines = await chrome.storage.local.get(kDocPipelinesKey);
    const map = storedDocPipelines[kDocPipelinesKey] || {};
    for (const candidate of [payload.referrer, payload.url, payload.finalUrl]) {
      docKey = docKeyFromUrl(candidate);
      if (docKey && map[docKey]) {
        docPipeline = String(map[docKey]);
        break;
      }
    }
  }
  const pipelineId = String(payload.pipeline || docPipeline || options.pipeline || kDefaultOptions.pipeline);
  if (docPipeline) {
    await appendWriterLog({
      step: 'pipeline-trigger',
      status: 'ok',
      detail: `按文档「${docKey}」单独选的管线执行：${docPipeline}`
    });
  }
  if (mode === 'downloads') {
    const name = baseName(file);
    const lower = name.toLowerCase();
    const expectedName = String(options.fileName || kDefaultOptions.fileName).toLowerCase();

    // 安全门禁：isPipelineDownload 为了可观测性会记录「任何表格下载」，但自动触发不能这么宽
    // —— 随便下个表格就被管线处理掉了。这里按「所选管线声明的 accept」过滤；
    // 取不到管线列表（桥接没装、旧宿主）时不触发，也不猜任何业务文件名。
    const pipelines = await getPipelineListCached();
    const pipeline = Array.isArray(pipelines) ? pipelines.find((item) => item.id === pipelineId) : null;

    let accepted = false;
    let gateText = '';
    if (pipeline) {
      accepted = pipelineAccepts(pipeline, name);
      gateText = (pipeline.accept && pipeline.accept.length)
        ? `管线「${pipeline.name}」接受：${pipeline.accept.join(' / ')}`
        : `管线「${pipeline.name}」没有限制文件名（接受任意文件）`;
    } else {
      accepted = false;
      gateText = '没取到管线列表，不触发本机管线（不猜文件名规则）';
    }

    const isProbe = kSelfProbeNames.indexOf(lower) >= 0 || lower.indexOf('~$') === 0;
    if (!file || !accepted || isProbe) {
      await appendWriterLog({
        step: 'pipeline-trigger',
        status: 'skip',
        detail: `下载项不被管线接受（${name || '(空路径)'}），不触发本机管线；${gateText}`
      });
      return { ok: false, skipped: true, reason: 'not-accepted-by-pipeline' };
    }
  }

  // 同一个导出可能在 onChanged / writer-result 两处都触发，或 Chrome 连发两次 complete。
  const dedupeKey = `${mode}|${file || payload.jobId || payload.downloadId || ''}`;
  const storedDedupe = await chrome.storage.session.get(kPipelineDedupeKey);
  const last = storedDedupe[kPipelineDedupeKey];
  if (last && last.key === dedupeKey && Date.now() - Number(last.time || 0) < kPipelineDedupeWindowMs) {
    await appendWriterLog({
      step: 'pipeline-duplicate',
      status: 'skip',
      detail: `同一次导出在 ${kPipelineDedupeWindowMs / 1000} 秒内已触发过本机管线（${dedupeKey}），忽略重复触发`
    });
    return { ok: true, duplicate: true, reason: 'duplicate' };
  }
  await chrome.storage.session.set({ [kPipelineDedupeKey]: { key: dedupeKey, time: Date.now() } });

  const requestId = newRequestId();
  const message = {
    type: 'run',
    requestId,
    mode,
    pipeline: pipelineId,
    file: mode === 'downloads' ? file : '',
    dir: String(payload.dir || ''),
    fileName: String(payload.fileName || ''),
    downloadId: Number(payload.downloadId) || 0
  };
  const reply = await sendNative(message);
  const trigger = {
    requestId,
    time: Date.now(),
    mode,
    file: message.file,
    dir: message.dir,
    fileName: message.fileName,
    downloadId: message.downloadId,
    source: String(payload.source || ''),
    status: reply.ok ? 'queued' : 'failed',
    reply,
    pollCount: 0
  };
  await appendPipelineTrigger(trigger);

  if (reply.ok) {
    await appendWriterLog({
      step: 'pipeline-trigger',
      status: 'ok',
      detail: `已自动触发本机管线 · requestId=${requestId} · 模式=${mode} · ` +
        `文件=${message.file || '.incoming'} · workerPid=${reply.workerPid || '?'} · ` +
        '后续备份/覆盖/导表/回滚由本机自动完成，无需任何命令'
    });
    chrome.action.setBadgeText({ text: '↻' });
    chrome.action.setBadgeBackgroundColor({ color: '#1565c0' });
    try { chrome.action.setTitle({ title: '正在导表…' }); } catch (error) { }
    // 新一轮开始，把上一次的结果通知收掉，避免旧结论误导
    if (chrome.notifications) {
      try { chrome.notifications.clear(kNotifyResultId); } catch (error) { }
    }
    if (chrome.alarms) {
      chrome.alarms.create(kPipelinePollAlarm, { delayInMinutes: 1, periodInMinutes: 1 });
    }
  } else {
    const hint = nativeErrorMessage(reply.error);
    await appendWriterLog({
      step: 'pipeline-trigger',
      status: 'fail',
      detail: `自动触发本机管线失败：${hint}。手动兜底命令：${payload.fallbackCommand || bridgeInstallCommand()}`
    });
    chrome.action.setBadgeText({ text: '!' });
    chrome.action.setBadgeBackgroundColor({ color: '#c62828' });
    // 这一条最容易变成"点了导出啥也没发生"：必须立刻让用户看到
    notifyPipelineResult('fail', '自动导表没启动', hint.slice(0, 180) + '（点此打开侧边栏排查）');
    await chrome.storage.local.set({
      [kPipelineStatusKey]: {
        time: Date.now(),
        bridgeOk: false,
        error: hint,
        state: null,
        lastRun: null,
        runs: [],
        worker: null,
        queueCount: 0
      }
    });
  }
  return { ok: !!reply.ok, requestId, reply, hint: reply.ok ? '' : nativeErrorMessage(reply.error) };
}

// ---------------------------------------------------------------------------
// 管线（pipeline）：下载后执行哪个脚本，由宿主扫描 pipelines\ 目录得到。
// 扩展只认 pipeline.json 里的 accept 通配符，其它一律不猜。
// ---------------------------------------------------------------------------

/** 用平台 + 文档 id 作为"哪个文档"的键；取不到 id 时用路径兜底 */
function docKeyFromUrl(url) {
  const text = String(url || '');
  if (!text) { return ''; }
  const platforms = globalThis.DocPlatforms;
  if (!platforms) { return ''; }
  const platform = platforms.detect(text);
  if (!platform) { return ''; }
  const id = platforms.docId(text, platform);
  let suffix = id;
  if (!suffix) {
    try { suffix = new URL(text).pathname; } catch (error) { suffix = text; }
  }
  return platform.id + ':' + suffix;
}

function globToRegExp(pattern) {
  const escaped = String(pattern || '')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$', 'i');
}

function pipelineAccepts(pipeline, fileName) {
  const name = String(fileName || '');
  if (!name) {
    return false;
  }
  const patterns = (pipeline && Array.isArray(pipeline.accept)) ? pipeline.accept : [];
  if (patterns.length === 0) {
    return true; // 管线没声明 accept = 接受任意文件（宿主侧同样规则）
  }
  return patterns.some((pattern) => globToRegExp(pattern).test(name));
}

/** 管线列表带缓存；force=true 强制回源（设置页/体检用） */
async function getPipelineListCached(options) {
  const force = !!(options && options.force);
  if (!force) {
    const stored = await chrome.storage.local.get(kPipelinesKey);
    const cache = stored[kPipelinesKey];
    if (cache && Array.isArray(cache.pipelines) && Date.now() - Number(cache.time || 0) < kPipelinesCacheMs) {
      return cache.pipelines;
    }
  }
  const reply = await sendNative({ type: 'list-pipelines' });
  if (!reply || !reply.ok || !Array.isArray(reply.pipelines)) {
    return null;
  }
  await chrome.storage.local.set({
    [kPipelinesKey]: { time: Date.now(), pipelines: reply.pipelines, dir: reply.pipelinesDir || '' }
  });
  return reply.pipelines;
}

// ---------------------------------------------------------------------------
// 结果强提示：导表结束后必须"吵"到人 —— 侧边栏那个小勾没人会注意到，
// 用户就不会知道"可以提交了"。用 chrome.notifications + requireInteraction，
// 通知会一直停在屏幕上直到用户点掉，点它直接打开侧边栏看详情。
// ---------------------------------------------------------------------------

function notifyPipelineResult(kind, title, message) {
  if (!chrome.notifications || typeof chrome.notifications.create !== 'function') {
    return;
  }
  const iconPath = kind === 'ok' ? 'icons/success.png' : 'icons/fail.png';
  try {
    chrome.notifications.create(kNotifyResultId, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL(iconPath),
      title,
      message,
      contextMessage: 'HG4 文本表',
      priority: 2,
      requireInteraction: true,
      silent: false,
      buttons: [{ title: kind === 'ok' ? '查看详情' : '打开侧边栏排查' }]
    }, () => {
      void chrome.runtime.lastError;
    });
  } catch (error) {
    console.warn('[doc] 通知创建失败', error);
  }
}

/** 打开侧边栏；sidePanel 需要用户手势，通知点击算手势，失败时退回独立标签页 */
function openSidePanelForResult() {
  const fallback = () => chrome.tabs.create({ url: chrome.runtime.getURL('sidepanel.html') });
  if (!chrome.sidePanel || typeof chrome.sidePanel.open !== 'function') {
    fallback();
    return;
  }
  try {
    chrome.windows.getLastFocused((win) => {
      const options = win && win.id ? { windowId: win.id } : {};
      Promise.resolve(chrome.sidePanel.open(options)).catch(fallback);
    });
  } catch (error) {
    fallback();
  }
}

if (chrome.notifications) {
  chrome.notifications.onClicked.addListener((notificationId) => {
    if (notificationId !== kNotifyResultId) {
      return;
    }
    chrome.notifications.clear(kNotifyResultId);
    openSidePanelForResult();
  });
  chrome.notifications.onButtonClicked.addListener((notificationId) => {
    if (notificationId !== kNotifyResultId) {
      return;
    }
    chrome.notifications.clear(kNotifyResultId);
    openSidePanelForResult();
  });
}

/** 轮询本机宿主：把 state.json / native-runs.jsonl 的真实结果回显到侧边栏 */
async function refreshPipelineStatus() {  const reply = await sendNative({ type: 'status' });
  const previous = await chrome.storage.local.get(kPipelineStatusKey);
  // PS 5.1 的 ConvertTo-Json 会把空数组写成 {}、把单元素数组压成对象，这里统一成干净数组
  const rawRuns = Array.isArray(reply.runs) ? reply.runs : (reply.runs ? [reply.runs] : []);
  const normalizedRuns = rawRuns.filter((entry) => entry && entry.requestId);
  const status = Object.assign({}, previous[kPipelineStatusKey] || {}, {
    time: Date.now(),
    bridgeOk: !!reply.ok,
    error: reply.ok ? '' : nativeErrorMessage(reply.error),
    host: reply.host || kNativeHostName,
    root: reply.root || '',
    state: reply.state || null,
    lastRun: reply.lastRun || null,
    runs: normalizedRuns,
    worker: reply.worker || null,
    queueCount: Number(reply.queueCount) || 0
  });

  const stored = await chrome.storage.local.get(kPipelineTriggersKey);
  const triggers = Array.isArray(stored[kPipelineTriggersKey]) ? stored[kPipelineTriggersKey] : [];
  const runs = status.runs.concat(status.lastRun ? [status.lastRun] : []);

  for (const trigger of triggers) {
    if (trigger.status !== 'queued') {
      continue;
    }
    trigger.pollCount = Number(trigger.pollCount || 0) + 1;
    const run = runs.find((entry) =>
      String(entry.requestId || '') === String(trigger.requestId) &&
      kPipelineTerminalPhases.indexOf(String(entry.phase || '')) >= 0);
    if (run) {
      const exitCode = Number(run.exitCode);
      trigger.status = exitCode === 0 ? 'done' : exitCode === 2 ? 'skipped' : 'failed';
      trigger.result = {
        exitCode,
        phase: run.phase,
        finishedAt: run.finishedAt,
        note: run.note || '',
        state: run.state || null
      };
      const stage = run.state ? run.state.stage : '(无 state.json)';
      const text = run.state ? run.state.message : '';
      const rollback = run.state && run.state.rollback ? '（已回滚）' : '';
      await appendWriterLog({
        step: 'pipeline-result',
        status: trigger.status === 'done' ? 'ok' : trigger.status === 'skipped' ? 'skip' : 'fail',
        detail: `本机管线结束 · requestId=${trigger.requestId} · 退出码=${exitCode} · ` +
          `阶段=${stage} · ${text || run.note || ''}${rollback}`
      });
      chrome.action.setBadgeText({ text: trigger.status === 'done' ? '✓' : '!' });
      chrome.action.setBadgeBackgroundColor({ color: trigger.status === 'done' ? '#2e7d32' : '#c62828' });

      // 强提示：成功/失败都要明确告知。管线可以在 state.json 里写 notificationHandled=true，
      // 表示结果已经在自己的界面里提示过了，扩展不重复弹通知。
      const state = run.state || {};
      const handledByPipeline = state.notificationHandled === true;
      if (handledByPipeline) {
        await appendWriterLog({
          step: 'pipeline-result',
          status: trigger.status === 'done' ? 'ok' : 'fail',
          detail: '管线已自行提示结果，跳过桌面通知'
        });
        try {
          chrome.action.setTitle({
            title: trigger.status === 'done' ? '管线执行完成（管线内已提示）' : ('管线执行失败：' + (state.message || ''))
          });
        } catch (error) { }
      } else if (trigger.status === 'done') {
        const detail = state.message || run.note || '';
        notifyPipelineResult(
          'ok',
          '管线执行完成',
          `管线已成功处理下载文件${detail ? '：' + detail : ''}。点此打开侧边栏查看详情。`
        );
        try { chrome.action.setTitle({ title: '管线执行完成' }); } catch (error) { }
      } else if (trigger.status === 'failed') {
        const detail = state.message || run.note || `退出码 ${exitCode}`;
        notifyPipelineResult(
          'fail',
          state.rollback ? '导表失败，已回滚' : '导表失败',
          `${detail}。点此打开侧边栏查看完整日志路径。`
        );
        try { chrome.action.setTitle({ title: '导表失败：' + detail }); } catch (error) { }
      }
    } else if ((!reply.ok && trigger.pollCount >= 3) || trigger.pollCount >= kPipelinePollMaxChecks) {
      trigger.status = 'failed';
      trigger.result = {
        exitCode: -1,
        phase: 'poll-timeout',
        note: reply.ok ? '超过轮询上限仍没有结果记录' : ('桥接不可用：' + status.error),
        state: null
      };
      await appendWriterLog({
        step: 'pipeline-result',
        status: 'fail',
        detail: `本机管线结果未知 · requestId=${trigger.requestId} · ${trigger.result.note}` +
          '；请查 logs\\native-runs.jsonl 与 logs\\doc-pipeline-*.log'
      });
      chrome.action.setBadgeText({ text: '!' });
      chrome.action.setBadgeBackgroundColor({ color: '#c62828' });
      notifyPipelineResult('fail', '导表结果未知', `${trigger.result.note}。点此打开侧边栏查看。`);
    }
  }

  const pending = triggers.some((entry) => entry.status === 'queued');
  if (!pending && chrome.alarms) {
    try { await chrome.alarms.clear(kPipelinePollAlarm); } catch (error) {
      console.warn('[doc] 清理轮询 alarm 失败', error);
    }
  }
  await chrome.storage.local.set({
    [kPipelineTriggersKey]: triggers.slice(-kPipelineTriggerLimit),
    [kPipelineStatusKey]: status
  });
  return { ok: true, status, triggers };
}

/** 把一条拦截/下载状态记到 local storage，侧边栏/设置页打开时能直接看到 */
async function recordIntercept(entry) {
  const payload = Object.assign({ time: Date.now() }, entry || {});
  await chrome.storage.local.set({ [kInterceptKey]: payload });
  if (payload.status === 'ok') {
    chrome.action.setBadgeText({ text: '↓' });
    chrome.action.setBadgeBackgroundColor({ color: '#1565c0' });
  } else if (payload.status && payload.status !== 'skip') {
    chrome.action.setBadgeText({ text: '!' });
    chrome.action.setBadgeBackgroundColor({ color: '#c62828' });
  }
}

/** 这些原因表示「下载根本不是用户导出的」，不需要写任何判据/状态日志 */
function isSelfExcludedReason(reason) {
  return reason === 'by-extension' || reason === 'self-download' || reason === 'data-url';
}

/** 记住扩展自己发起的下载 id（5 分钟窗口，最多 20 条） */
async function rememberSelfDownload(downloadId) {
  if (downloadId === undefined || downloadId === null) {
    return;
  }
  try {
    const stored = await chrome.storage.session.get(kSelfDownloadIdsKey);
    const now = Date.now();
    const list = (Array.isArray(stored[kSelfDownloadIdsKey]) ? stored[kSelfDownloadIdsKey] : [])
      .filter((entry) => now - Number(entry.time || 0) <= 5 * 60 * 1000)
      .concat([{ id: downloadId, time: now }])
      .slice(-20);
    await chrome.storage.session.set({ [kSelfDownloadIdsKey]: list });
  } catch (error) {
    console.warn('[doc] 记录自发下载 id 失败', error);
  }
}

async function isRememberedSelfDownload(item) {
  const id = item && item.id;
  if (id === undefined || id === null) {
    return false;
  }
  try {
    const stored = await chrome.storage.session.get(kSelfDownloadIdsKey);
    const list = Array.isArray(stored[kSelfDownloadIdsKey]) ? stored[kSelfDownloadIdsKey] : [];
    return list.some((entry) => entry && entry.id === id);
  } catch (error) {
    return false;
  }
}

/** A 路径主动 cancel 时记下 id（5 分钟窗口），让 onChanged 的 USER_CANCELED 不算异常中断 */
async function rememberCancelledDownload(downloadId) {
  try {
    const stored = await chrome.storage.session.get(kCancelledIdsKey);
    const now = Date.now();
    const list = (Array.isArray(stored[kCancelledIdsKey]) ? stored[kCancelledIdsKey] : [])
      .filter((entry) => now - Number(entry.time || 0) <= 5 * 60 * 1000)
      .concat([{ id: downloadId, time: now }])
      .slice(-10);
    await chrome.storage.session.set({ [kCancelledIdsKey]: list });
  } catch (error) {
    console.warn('[doc] 记录主动取消的下载 id 失败', error);
  }
}

async function isRememberedCancelled(downloadId) {
  try {
    const stored = await chrome.storage.session.get(kCancelledIdsKey);
    const list = Array.isArray(stored[kCancelledIdsKey]) ? stored[kCancelledIdsKey] : [];
    return list.some((entry) => entry && entry.id === downloadId);
  } catch (error) {
    return false;
  }
}

/**
 * 同一 object URL 的拦截次数计数（10 分钟窗口）。
 * 超过上限就不再拦：让页面原始下载直接落进默认下载目录，并显式写日志。
 * 这是「14:21:07 和 14:21:49 同一 URL 被重新判定拦截」的硬上限护栏。
 */
async function bumpUrlAttempt(urlKey) {
  const now = Date.now();
  const entry = { count: 0, firstAt: now, lastAt: now };
  try {
    const stored = await chrome.storage.session.get(kUrlAttemptsKey);
    const map = Object.assign({}, stored[kUrlAttemptsKey] || {});
    const previous = map[urlKey];
    if (previous && now - Number(previous.lastAt || 0) <= kUrlAttemptWindowMs) {
      entry.count = Number(previous.count || 0);
      entry.firstAt = Number(previous.firstAt || now);
    }
    for (const key of Object.keys(map)) {
      if (now - Number(map[key].lastAt || 0) > kUrlAttemptWindowMs) {
        delete map[key];
      }
    }
    entry.count += 1;
    map[urlKey] = entry;
    await chrome.storage.session.set({ [kUrlAttemptsKey]: map });
  } catch (error) {
    console.warn('[doc] 记录 URL 拦截次数失败', error);
  }
  return {
    count: entry.count,
    cap: kUrlAttemptCap,
    overCap: entry.count > kUrlAttemptCap,
    sinceMs: now - entry.firstAt
  };
}


/**
 * A 路径。只处理「页面自己发起的 在线文档导出下载」，扩展自己发起的下载一律跳过。
 * 判据按四层「或」关系计算，无论拦不拦都把每层命中情况和实际值记进日志。
 */
async function interceptDownload(item) {
  // extensionId 用于排除「byExtensionId 为空、但 initiator 是扩展自己」的自发下载
  const options = Object.assign({}, await getOptions(), { extensionId: chrome.runtime.id });
  const decision = DocIntercept.evaluateIntercept(item, options);
  await attachDecision(item, decision);

  // 扩展自身的探针/测试/重新下载：不写判据与状态日志，但留一条链路日志，保证「跳过」不是静默的
  if (!decision.ok && isSelfExcludedReason(decision.reason)) {
    await appendWriterLog({
      step: 'intercept-self',
      status: 'skip',
      detail: `下载 id=${item.id} 是扩展自身发起（${decision.reason}）：${decision.message}`
    });
    return;
  }

  if (options.saveMode !== 'fileSystem') {
    await recordIntercept({
      step: 'intercept',
      status: 'skip',
      reason: 'save-mode',
      message: `保存方式是 ${options.saveMode}：不拦截，文件直接进默认下载目录，下载完成由本机桥接自动导表`
    });
    return;
  }
  if (!decision.ok) {
    await recordIntercept({
      step: 'intercept',
      status: 'skip',
      reason: decision.reason,
      layers: decision.layers,
      message: `A 路径未拦截（${decision.reason}）：${decision.message}\n${describeLayers(decision)}`
    });
    return;
  }

  // 默认策略是 B 路径：不取消页面自己的下载。A 路径只在用户手动切换策略时跑。
  if (options.interceptPolicy !== 'intercept-first') {
    await recordIntercept({
      step: 'intercept',
      status: 'skip',
      reason: 'policy-downloads-first',
      url: DocIntercept.sanitizeUrl(item.url),
      layers: decision.layers,
      message: `当前策略=放行原始下载（B 路径），不取消这次下载；文件会落进浏览器默认下载目录，` +
        `下载完成后由本机桥接自动搬运并导表。\n${describeLayers(decision)}`
    });
    return;
  }

  // 同一 object URL 的硬上限：超过就放行，绝不无限「拦截 → 重新下载 → 再拦截」
  const urlKey = DocIntercept.sanitizeUrl(item.url);
  const attemptBudget = await bumpUrlAttempt(urlKey);
  if (attemptBudget.overCap) {
    await recordIntercept({
      step: 'intercept',
      status: 'skip',
      reason: 'url-retry-cap',
      url: urlKey,
      message: `同一 object URL 在 ${Math.round(kUrlAttemptWindowMs / 60000)} 分钟内已被拦截 ${attemptBudget.count} 次` +
        `（上限 ${attemptBudget.cap} 次），这次放行到默认下载目录，避免拦截循环；下载完成由本机桥接自动导表`
    });
    return;
  }

  const fileName = String(options.fileName || kDefaultOptions.fileName);
  await recordIntercept({
    step: 'intercept',
    status: 'ok',
    url: urlKey,
    layers: decision.layers,
    message: `A 路径拦截：${decision.message}（同一 URL 第 ${attemptBudget.count}/${attemptBudget.cap} 次；` +
      `cancelTiming=${options.cancelTiming === 'after' ? 'after（先取后取消）' : 'before（先取消后取）'}）\n` +
      describeLayers(decision)
  });

  // 取消时机决定实验性质：
  //   before：先 cancel 再 fetch（旧行为）
  //   after ：先 fetch，成功后才 cancel —— 用来验证「cancel 是否毁掉了一次性对象」
  const cancelTiming = options.cancelTiming === 'after' ? 'after' : 'before';
  const cancelInfo = {
    timing: cancelTiming,
    cancelled: false,
    at: 0,
    error: '',
    removeFileError: '',
    eraseError: ''
  };
  if (cancelTiming === 'before') {
    await cancelAndErase(item, cancelInfo);
  }

  const fetched = await fetchBytes(item, cancelInfo, options);
  if (!fetched.ok) {
    await recordIntercept({
      step: 'fetch',
      status: 'failed',
      url: urlKey,
      fetchKind: fetched.kind,
      httpStatus: fetched.status || 0,
      cancelled: cancelInfo.cancelled,
      attempts: fetched.attempts,
      message: fetched.message
    });
    if (cancelTiming === 'after') {
      // 关键：after 模式下失败也不取消原始下载，让它继续落进默认目录（B 路径），
      // 并且不再重新发起下载 —— 否则就是这个循环。
      await appendWriterLog({
        step: 'fallback',
        status: 'skip',
        detail: 'cancelTiming=after：取字节失败后没有取消原始下载，让它继续落进默认下载目录；' +
          '也不重新发起下载，避免「重新下载 → 再拦截」的循环。下载完成由本机桥接自动导表'
      });
      return;
    }
    await reissueDownload(item, `${DocIntercept.kindLabel(fetched.kind)}：${fetched.errMessage || fetched.statusText || ''}`.slice(0, 160));
    return;
  }

  // after 模式：取字节成功后再取消，顺便把可能已落盘的文件删掉，避免 B 路径重复搬运
  if (cancelTiming === 'after') {
    await cancelAndErase(item, cancelInfo);
  }

  await recordIntercept({
    step: 'fetch',
    status: 'ok',
    url: urlKey,
    fetchPath: fetched.path,
    cancelTiming,
    cancelled: cancelInfo.cancelled,
    size: fetched.size,
    attempts: fetched.attempts,
    message: `取字节成功（路径=${fetched.path === 'page' ? '原文档页 content script' : '后台 service worker'}，` +
      `${fetched.attempts.length} 次尝试，${fetched.elapsedMs}ms，${(fetched.size / 1024).toFixed(0)}KB；` +
      `cancelTiming=${cancelTiming}，已取消原下载=${cancelInfo.cancelled ? '是' : '否'}` +
      `${cancelInfo.removeFileError ? '，removeFile 失败：' + cancelInfo.removeFileError : ''}）\n` +
      DocIntercept.describeAttempts(fetched.attempts)
  });

  // 兜底校验：只看 URL 命中就先拦下来，再用文件头确认真的是 Excel；
  // 不是就恢复成普通下载（cost：多一次请求 + 一条下载记录，换来不依赖 referrer）。
  const isExcel = await DocIntercept.isExcelBytes(fetched.blob);
  if (!isExcel) {
    await recordIntercept({
      step: 'fetch',
      status: 'skip',
      reason: 'not-excel',
      url: urlKey,
      size: fetched.size,
      message: `已取到 ${(fetched.size / 1024).toFixed(0)}KB，但文件头不是 xlsx/xls（zip/OLE2），` +
        `判定为不是文本表；已恢复为普通下载，文件会落进默认下载目录`
    });
    await reissueDownload(item, '取到的内容不是 Excel 文件头');
    return;
  }

  const dispatched = await dispatchBlobJob(fetched, fileName, item);
  if (!dispatched.ok) {
    await recordIntercept({
      step: 'dispatch',
      status: 'failed',
      url: urlKey,
      message: dispatched.error
    });
    return;
  }
  if (dispatched.duplicate) {
    await recordIntercept({
      step: 'dispatch',
      status: 'skip',
      reason: 'duplicate-dispatch',
      url: urlKey,
      message: dispatched.message || '同样的导出内容已经派发过，忽略这次重复派发（不计为成功）'
    });
    return;
  }

  await recordIntercept({
    step: 'dispatch',
    status: 'ok',
    url: urlKey,
    size: fetched.size,
    message: `已取到 ${(fetched.size / 1024).toFixed(0)}KB（路径=${fetched.path}，${fetched.attempts.length} 次尝试，` +
      `${fetched.elapsedMs}ms；文件头确认是 Excel），交给写入页（IndexedDB Blob）`
  });
}

/** 取消 + 删除已落盘的部分文件 + 擦除下载记录；每一步失败都记下来，不静默 */
async function cancelAndErase(item, cancelInfo) {
  try {
    await chrome.downloads.cancel(item.id);
    cancelInfo.cancelled = true;
    cancelInfo.at = Date.now();
    await rememberCancelledDownload(item.id);
  } catch (error) {
    // 下载可能已经瞬间完成，取消失败不影响后面 fetch；但要把失败原因记下来供诊断
    cancelInfo.error = errorText(error);
  }
  try {
    const items = await chrome.downloads.search({ id: item.id });
    const current = items && items[0];
    if (current && (current.state === 'complete' || current.state === 'in_progress')) {
      await chrome.downloads.removeFile(item.id);
    }
  } catch (error) {
    cancelInfo.removeFileError = errorText(error);
  }
  try {
    await chrome.downloads.erase({ id: item.id });
  } catch (error) {
    cancelInfo.eraseError = errorText(error);
  }
}

/**
 * 找「能代表用户在导出的那个 tab」。
 * 关键事实：chrome.downloads.DownloadItem 没有 tabId 字段 —— 旧代码直接读 item.tabId，
 * Number(undefined) = NaN，比较恒为 false，所以页面路径永远是 0 次，而且当时没有任何日志。
 * 这里按 下载项 → webRequest 事件 → 打开的 doc 标签页 逐级兜底，每级结果都写日志。
 */
async function resolvePageTabId(item, url) {
  const notes = [];
  const rawTabId = item ? item.tabId : undefined;
  notes.push(`下载项 tabId=${rawTabId === undefined
    ? '（未提供：downloads.DownloadItem 没有 tabId 字段）'
    : rawTabId}`);
  if (Number(rawTabId) >= 0) {
    return { tabId: Number(rawTabId), via: 'item.tabId', notes };
  }

  const fromNet = tabIdFromNetEvents(url);
  if (fromNet >= 0) {
    notes.push(`webRequest 事件里命中同一 URL 的 tabId=${fromNet}`);
    return { tabId: fromNet, via: 'webRequest', notes };
  }
  notes.push('webRequest 事件里没有同一 URL 且 tabId>=0 的记录（请求可能不属于任何 tab，或已滚出 60 条上限）');

  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: ['https://www.kdocs.cn/*', 'https://*.kdocs.cn/*', 'https://docs.qq.com/*'] });
  } catch (error) {
    notes.push(`tabs.query 失败：${errorText(error)}`);
  }
  notes.push(`打开的文档标签页 ${tabs.length} 个：${
    tabs.map((tab) => `id=${tab.id}(active=${!!tab.active})`).join(' / ') || '无'}`);
  const active = tabs.find((tab) => tab.active && tab.id !== undefined);
  const pick = active || tabs
    .slice()
    .sort((a, b) => Number(b.lastAccessed || 0) - Number(a.lastAccessed || 0))
    .find((tab) => tab.id !== undefined);
  if (pick && pick.id !== undefined) {
    notes.push(`选用 tabId=${pick.id}（${active ? '前台 doc 标签页' : '最近访问的 doc 标签页'}）`);
    return { tabId: pick.id, via: active ? 'tabs.query-active' : 'tabs.query-lastAccessed', notes };
  }
  return { tabId: -1, via: 'none', notes };
}

function tabIdFromNetEvents(url) {
  for (let index = kNetEvents.length - 1; index >= 0; index--) {
    const event = kNetEvents[index];
    if (event.url === url && Number(event.tabId) >= 0) {
      return Number(event.tabId);
    }
  }
  return -1;
}

/**
 * 取字节编排：页面上下文优先（原文档页的 content script，带页面自己的 origin/referrer/cookie），
 * 失败再退回后台 service worker 的无 referrer fetch（短间隔重试）。
 * service worker 永远无法发送页面 referrer —— 把 init.referrer 设成跨源页面 URL 会被浏览器直接判网络错误，
 * 这正是上一版第一次 TypeError: Failed to fetch 的原因。
 */
async function fetchBytes(item, cancelInfo, options) {
  const attempts = [];
  const startedAll = Date.now();
  let pageAttempt = null;

  const url = String(item.url || '');
  const opts = options || {};
  let pageResult = null;

  if (!/^https:\/\//i.test(url)) {
    await recordIntercept({
      step: 'page',
      status: 'skip',
      reason: 'non-https',
      url: DocIntercept.sanitizeUrl(url),
      message: `页面上下文取字节被跳过：URL 不是 https（${DocIntercept.sanitizeUrl(url)}）`
    });
  } else {
    const target = await resolvePageTabId(item, url);
    await appendWriterLog({
      step: 'page-resolve',
      status: target.tabId >= 0 ? 'ok' : 'fail',
      detail: target.tabId >= 0
        ? `页面路径目标 tabId=${target.tabId}（来源：${target.via}）；排查：${target.notes.join('；')}`
        : `页面路径没有可用 tab（跳过原因必须可见，不能只记「0 次」）；排查：${target.notes.join('；')}`
    });
    if (target.tabId < 0) {
      await recordIntercept({
        step: 'page',
        status: 'skip',
        reason: 'no-tab',
        url: DocIntercept.sanitizeUrl(url),
        message: `页面上下文取字节被跳过：没有可用的 tab。\n排查：${target.notes.join('\n')}`
      });
    } else {
      pageResult = await fetchFromPage(target.tabId, url);
      pageAttempt = pageResult.attempt || null;
      if (pageAttempt) {
        attempts.push(pageAttempt);
      }
      await recordIntercept({
        step: 'page',
        status: pageResult.ok ? 'ok' : 'fail',
        url: DocIntercept.sanitizeUrl(url),
        tabId: target.tabId,
        via: target.via,
        frameId: pageResult.frameId,
        message: pageResult.message
      });

      if (pageResult.ok) {
        // 同 URL 再取一次：用来判定这个 object 链接是不是一次性的。
        // 只有用户显式打开 repeatFetchCheck 才跑（会多下一次同样大小的文件）。
        if (opts.repeatFetchCheck === true) {
          const second = await repeatPageFetch(target.tabId, pageResult.frameId, url);
          await appendWriterLog({
            step: 'page-repeat',
            status: second.ok ? 'ok' : 'fail',
            detail: `同一 URL 第二次取字节：${second.ok
              ? `成功（${second.size} 字节，${second.elapsedMs}ms）→ 链接可重复取`
              : `失败（${DocIntercept.kindLabel(second.layer)}，${second.elapsedMs}ms，` +
                `status=${second.status || 0}，err=${second.errMessage || '(无)'}）→ 该链接是一次性的`}`
          });
        }
        return {
          ok: true,
          kind: 'ok',
          path: 'page',
          blob: blobFromBase64(pageResult.base64, pageResult.mime),
          mime: pageResult.mime || 'application/octet-stream',
          size: pageResult.size,
          attempts,
          elapsedMs: Date.now() - startedAll
        };
      }
    }
  }

  const sw = await DocIntercept.fetchFile(url);
  for (const attempt of sw.attempts) {
    attempt.path = 'service-worker';
    attempt.netEvents = netEventsFor(url, attempt.startedAt, attempt.startedAt + Math.max(attempt.elapsedMs, 50) + 300);
    attempts.push(attempt);
  }
  if (sw.ok) {
    return {
      ok: true,
      kind: 'ok',
      path: 'service-worker',
      blob: sw.blob,
      mime: sw.mime,
      size: sw.size,
      attempts,
      elapsedMs: Date.now() - startedAll
    };
  }

  const elapsedMs = Date.now() - startedAll;
  return {
    ok: false,
    kind: sw.kind,
    attempts,
    elapsedMs,
    status: sw.status || 0,
    statusText: sw.statusText || '',
    headers: sw.headers || null,
    errName: sw.errName || (pageAttempt && pageAttempt.errName) || '',
    errMessage: sw.errMessage || (pageAttempt && pageAttempt.errMessage) || '',
    cancelled: !!(cancelInfo && cancelInfo.cancelled),
    message: buildFetchFailureMessage(sw, pageAttempt, attempts, elapsedMs, cancelInfo, pageResult)
  };
}

/**
 * 页面路径：先确认接收者，再用 executeScript 兜底注入（allFrames），然后逐个 frame 试。
 * 每个 frame 的「无响应 / 无接收者」都写进 note，不再出现「静默跳过后只记 0 次」。
 */
async function fetchFromPage(tabId, url) {
  const notes = [];

  // 1) 顶层 frame 是否有接收者（失败也要记录，这正是旧版被吞掉的信息）
  let ping = null;
  try {
    ping = await chrome.tabs.sendMessage(tabId, { type: 'ping' }, { frameId: 0 });
  } catch (error) {
    notes.push(`顶层 frame ping 失败：${errorText(error)}`);
  }
  if (ping && ping.ok) {
    notes.push('顶层 frame 已有 content script 接收者');
  }

  // 2) 兜底注入：allFrames 覆盖 iframe，同时拿到每个 frame 的 frameId
  let frames = [];
  try {
    const injected = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['content.js']
    });
    frames = (injected || [])
      .map((entry) => entry.frameId)
      .filter((frameId) => frameId !== undefined && frameId !== null);
    notes.push(`executeScript 注入成功，frameId=${frames.join(',') || '(无)'}`);
  } catch (error) {
    notes.push(`executeScript 注入失败：${errorText(error)}`);
  }
  if (frames.length === 0) {
    frames = [0];
    notes.push('executeScript 没有返回 frameId，退回只试顶层 frame');
  }

  // 3) 逐个 frame 试；某个 frame「根本没响应」才换下一个，frame 里 fetch 跑过就停（避免重复消费对象）
  let lastAttempt = null;
  for (const frameId of frames) {
    const startedAt = Date.now();
    let reply = null;
    let sendError = '';
    try {
      reply = await chrome.tabs.sendMessage(tabId, { type: 'fetchDownloadUrl', url }, { frameId });
    } catch (error) {
      sendError = errorText(error);
    }

    if (!reply) {
      lastAttempt = {
        n: 1,
        path: 'page',
        frameId,
        layer: 'network',
        errName: 'SendMessageFailed',
        errMessage: sendError || '该 frame 没有响应',
        elapsedMs: Date.now() - startedAt,
        note: '该 frame 里没有 content script 接收者（未注入 / 页面已关闭 / frame 无 host 权限）'
      };
      notes.push(`frameId=${frameId} 没有响应：${sendError || '无接收者'}`);
      continue;
    }

    const attempt = Object.assign(
      { n: 1, path: 'page', frameId, startedAt },
      pageReplyToAttempt(reply, Date.now() - startedAt)
    );
    attempt.note = [attempt.note, notes.join('；')].filter(Boolean).join('；');
    if (reply.corsProbe) {
      attempt.corsProbe = reply.corsProbe;
    }
    attempt.netEvents = netEventsFor(url, startedAt, Date.now() + 300);

    const detail = reply.ok
      ? `成功（${reply.size || 0} 字节，${attempt.elapsedMs}ms）`
      : `${DocIntercept.kindLabel(reply.layer)}（${attempt.elapsedMs}ms，status=${reply.status || 0}，` +
        `err=${reply.errName || ''}: ${reply.errMessage || ''}）`;
    let message = `页面上下文（frameId=${frameId}，via=${notes.join('；')}）：${detail}`;
    if (reply.corsProbe) {
      message += `\nCORS 判别：${DocIntercept.describeCorsProbe(reply.corsProbe)}`;
    }
    return { ok: !!reply.ok, attempt, frameId, reply, message };
  }

  return {
    ok: false,
    attempt: lastAttempt,
    frameId: null,
    reply: null,
    message: `页面上下文没有任何 frame 响应（这就是「页面上下文 0 次」的真实原因）：\n${notes.join('\n')}`
  };
}

/** 同 URL 第二次取字节（诊断用）：只关心能不能再拿到，不解析内容 */
async function repeatPageFetch(tabId, frameId, url) {
  const startedAt = Date.now();
  try {
    const reply = await chrome.tabs.sendMessage(tabId, { type: 'fetchDownloadUrl', url }, { frameId });
    if (!reply) {
      return { ok: false, layer: 'network', errMessage: 'frame 没有响应', status: 0, elapsedMs: Date.now() - startedAt };
    }
    return {
      ok: !!reply.ok,
      layer: reply.layer || (reply.ok ? 'ok' : 'network'),
      status: reply.status || 0,
      errName: reply.errName || '',
      errMessage: reply.errMessage || '',
      size: reply.size || 0,
      elapsedMs: Date.now() - startedAt
    };
  } catch (error) {
    return { ok: false, layer: 'network', errName: (error && error.name) || 'Error', errMessage: errorText(error), status: 0, elapsedMs: Date.now() - startedAt };
  }
}

/** content script 的返回值 → 统一的 attempt 结构（字段名对齐 intercept.js） */
function pageReplyToAttempt(reply, elapsed) {
  return {
    layer: reply.layer || (reply.ok ? 'ok' : 'network'),
    errName: reply.errName || '',
    errMessage: reply.errMessage || reply.error || '',
    status: reply.status || 0,
    statusText: reply.statusText || '',
    headers: reply.headers || null,
    responseUrl: reply.responseUrl || '',
    redirected: reply.redirected,
    responseType: reply.responseType || '',
    pageUrl: reply.pageUrl || '',
    note: reply.note || '',
    elapsedMs: reply.elapsedMs || elapsed,
    size: reply.size || 0
  };
}

/** 失败日志：先说网络层/HTTP 层，再逐次尝试列字段，最后补一句「有没有 net 事件」的结论 */
function buildFetchFailureMessage(sw, pageAttempt, attempts, elapsedMs, cancelInfo, pageResult) {
  const lines = [
    `A 路径取字节失败：${DocIntercept.kindLabel(sw.kind)}；共 ${attempts.length} 次尝试` +
      `（页面上下文 ${attempts.filter((a) => a.path === 'page').length} 次 + ` +
      `后台 service-worker ${attempts.filter((a) => a.path === 'service-worker').length} 次），` +
      `总耗时 ${elapsedMs}ms；cancelTiming=${(cancelInfo && cancelInfo.timing) || '?'}，` +
      `已 cancel 原下载=${cancelInfo && cancelInfo.cancelled ? '是' : '否'}` +
      (cancelInfo && cancelInfo.error ? `（cancel 失败：${cancelInfo.error}）` : '')
  ];
  if (pageResult && !pageResult.ok) {
    lines.push('页面路径跳过/失败原因：');
    lines.push(pageResult.message);
  }
  lines.push(DocIntercept.describeAttempts(attempts));
  if (!attempts.some((attempt) => attempt.netEvents && attempt.netEvents.length > 0)) {
    lines.push('结论：没有任何 webRequest 网络事件 → 请求没离开浏览器（浏览器层直接拒绝，如非法 referrer / 跨源限制），不是服务端拒绝');
  } else if (sw.kind === 'network') {
    lines.push('结论：有 webRequest 事件但 fetch 仍抛异常 → 走的是网络层失败（连接被重置/协议错误/被拦截），看上面的 net 错误码');
  }
  return lines.join('\n');
}

/** base64 → Blob（content script 只能通过消息传 base64） */
function blobFromBase64(base64, mime) {
  const binary = atob(String(base64 || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime || 'application/octet-stream' });
}

/** fetch 失败时把下载重新发起来，让文件落进默认下载目录，交给 B 路径。
 * 这里故意不传 filename：由 Chrome 按 Content-Disposition 推断纯文件名，天然满足
 * 「相对默认下载目录」的校验，不会踩 Invalid filename；也不手拼路径、不覆盖用户已有文件。
 * 任何需要显式指定文件名的 downloads.download 调用都必须先过 sanitizeDownloadFilename()。 */
async function reissueDownload(item, reason) {
  try {
    const downloadId = await chrome.downloads.download({
      url: item.url,
      conflictAction: 'overwrite',
      saveAs: false
    });
    // 记下新下载 id：onCreated 命中就跳过，避免「重新下载 → 再拦截 → 再重新下载」的循环
    await rememberSelfDownload(downloadId);
    await recordIntercept({
      step: 'fallback',
      status: 'ok',
      url: DocIntercept.sanitizeUrl(item.url),
      selfDownloadId: downloadId,
      message: `已退回默认下载目录（原因：${reason}）；新下载 id=${downloadId}，不会再进入 A 路径；下载完成由本机桥接自动导表`
    });
  } catch (error) {
    await recordIntercept({
      step: 'fallback',
      status: 'failed',
      url: DocIntercept.sanitizeUrl(item.url),
      message: `重新发起下载也失败（${errorText(error)}）：请手动在页面里点 文件 → 下载 → 导出为 Excel，并使用 -FromDownloads`
    });
  }
}

/**
 * 派发去重：同一次导出的 URL（去 query 后）在 15 秒内已经派发过，
 * 或同尺寸同文件名在 5 秒内已经派发过，就视为重复下载，直接忽略。
 * 重复派发只记 skip，不记成功。
 */
async function findDuplicateDispatch(fetched, fileName, sourceUrl) {
  const stored = await chrome.storage.session.get(kLastDispatchKey);
  const last = stored[kLastDispatchKey];
  if (!last) {
    return null;
  }
  const ageMs = Date.now() - Number(last.time || 0);
  const sameUrl = last.key === DocIntercept.sanitizeUrl(sourceUrl);
  if (sameUrl && ageMs < 15000) {
    return { last, ageMs, matchedBy: 'same-url' };
  }
  if (!sameUrl && last.size === fetched.size && last.fileName === fileName && ageMs < 5000) {
    return { last, ageMs, matchedBy: 'same-size-name' };
  }
  return null;
}

async function rememberDispatch(record) {
  await chrome.storage.session.set({ [kLastDispatchKey]: record });
}

/** Blob → IndexedDB → 派发 writer；IDB 不可用时退化为 base64 */
async function dispatchBlobJob(fetched, fileName, source) {
  const sourceUrl = (source && source.url) || '';
  const duplicate = await findDuplicateDispatch(fetched, fileName, sourceUrl);
  if (duplicate) {
    const detail = `同样的导出内容在 ${Math.round(duplicate.ageMs / 1000)} 秒内已派发过` +
      `（jobId=${duplicate.last.jobId || '?'}，匹配依据=${duplicate.matchedBy}），忽略这次重复派发；不计为成功`;
    await appendWriterLog({ step: 'dispatch-duplicate', status: 'skip', jobId: duplicate.last.jobId || '', detail });
    return { ok: true, duplicate: true, jobId: duplicate.last.jobId || '', message: detail };
  }

  const createdAt = Date.now();
  const dispatchKey = DocIntercept.sanitizeUrl(sourceUrl);
  try {
    await JobStore.putJob({
      id: String(createdAt),
      blob: fetched.blob,
      mime: fetched.mime,
      fileName,
      size: fetched.size,
      createdAt
    });
    await appendWriterLog({
      step: 'idb-put',
      status: 'ok',
      jobId: String(createdAt),
      detail: `已写入 ${JobStore.describeTarget()}，Blob ${fetched.size} 字节`
    });
  } catch (error) {
    const base64 = await blobToBase64(fetched.blob);
    const fallback = await downloadFromBase64({ base64, mime: fetched.mime, fileName });
    return fallback.ok ? { ok: true, degraded: true } : { ok: false, error: fallback.error || errorText(error) };
  }

  const job = {
    id: String(createdAt),
    storage: 'idb',
    fileName,
    mime: fetched.mime,
    size: fetched.size,
    createdAt
  };
  let tab;
  try {
    tab = await dispatchJob(job);
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
  await rememberDispatch({
    key: dispatchKey,
    size: fetched.size,
    fileName,
    jobId: String(createdAt),
    time: Date.now(),
    status: 'delivered'
  });
  return {
    ok: true,
    tabId: tab.tabId,
    reusedTab: tab.reused,
    delivered: tab.delivered,
    duplicate: !!tab.duplicate,
    degraded: false
  };
}

async function blobToBase64(blob) {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** C 路径：内容脚本同源 fetch 回来的 base64 */
async function downloadFromBase64(message) {
  const options = await getOptions();
  const fileName = String(message.fileName || options.fileName || kDefaultOptions.fileName);
  const base64 = String(message.base64 || '');
  if (!base64) {
    return { ok: false, error: '没有取到文件内容' };
  }

  const byteLength = Math.floor((base64.length * 3) / 4);
  if (byteLength > kMaxBytes) {
    return {
      ok: false,
      error: `文件约 ${(byteLength / 1048576).toFixed(1)}MB，超过 ${kMaxBytes / 1048576}MB 上限，请改用「文件 → 下载」让 A/B 路径处理`
    };
  }

  if (options.saveMode === 'fileSystem') {
    const job = {
      storage: 'session',
      base64,
      mime: message.mime || 'application/octet-stream',
      fileName,
      size: byteLength,
      createdAt: Date.now()
    };
    const tab = await dispatchJob(job);
    return {
      ok: true,
      mode: 'fileSystem',
      tabId: tab.tabId,
      reusedTab: tab.reused,
      fileName,
      state: 'dispatched'
    };
  }

  const url = `data:${message.mime || 'application/octet-stream'};base64,${base64}`;
  let safeName;
  try {
    safeName = DocIntercept.sanitizeDownloadFilename(fileName);
  } catch (error) {
    return {
      ok: false,
      error: `文件名不合法（${errorText(error)}）：请在设置页把文件名改成纯文件名，例如 文本表.xlsx`
    };
  }
  const downloadId = await chrome.downloads.download({
    url,
    filename: safeName,
    saveAs: options.silent !== true,
    conflictAction: 'overwrite'
  });

  const item = await waitForDownload(downloadId, 120000);
  return {
    ok: true,
    mode: 'browserDownload',
    id: downloadId,
    fileName: safeName,
    absolutePath: item ? item.filename : '',
    state: item ? item.state : 'in_progress'
  };
}

/** 追加一条 writer 链路日志；侧边栏通过 storage 变更实时展示 */
async function appendWriterLog(entry) {
  try {
    const stored = await chrome.storage.local.get(kWriterLogKey);
    const list = Array.isArray(stored[kWriterLogKey]) ? stored[kWriterLogKey] : [];
    const next = list.concat([Object.assign({ time: Date.now(), source: 'background' }, entry)]).slice(-80);
    await chrome.storage.local.set({ [kWriterLogKey]: next });
  } catch (error) {
    console.warn('[doc] 写 writer 日志失败', error);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 等 writer 页加载完再投递，失败自动重试。
 * 解决「页面脚本还没注册监听，消息就发过去了」：最多 8 次、间隔 0.5 秒，
 * 每次都先看 tab.status 是否 complete，再发 runWriterJob。
 */
async function deliverToWriter(tabId, jobId, attempts) {
  const maxAttempts = attempts || 8;
  let lastError = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab && tab.status === 'complete') {
        const response = await chrome.runtime.sendMessage({ type: 'runWriterJob', jobId });
        if (response && response.accepted === false) {
          // writer 明确拒绝（重复投递 / 没有任务）：不能当成功，也不要再重试
          return {
            ok: false,
            rejected: true,
            reason: response.reason || 'rejected',
            error: `writer 拒绝了这次投递：${response.reason || 'rejected'}（不计为成功）`
          };
        }
        if (response && response.ok) {
          return { ok: true, attempts: attempt };
        }
        lastError = (response && response.error) || 'writer 未响应 runWriterJob';
      } else {
        lastError = `writer 页还没加载完（status=${tab ? tab.status : 'unknown'}）`;
      }
    } catch (error) {
      lastError = errorText(error);
    }
    await sleep(500);
  }
  return { ok: false, error: lastError };
}

/** 派发后盯 20 秒：拿到 writer 结果就记成功/失败，超时就打印 tab 与 writer 最后状态 */
async function monitorWriter(tabId, jobId, timeoutMs) {
  const limit = timeoutMs || 20000;
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    const stored = await chrome.storage.session.get(kResultKey);
    const result = stored[kResultKey];
    if (result && (!jobId || String(result.jobId || '') === String(jobId))) {
      let tabState = '';
      try {
        const tab = await chrome.tabs.get(tabId);
        tabState = `tab=${tab.status} active=${tab.active}`;
      } catch (error) {
        tabState = 'writer tab 已关闭';
      }
      await appendWriterLog({
        step: 'writer-result',
        status: result.ok ? 'ok' : 'fail',
        tabId,
        jobId,
        detail: `${tabState}；` + (result.ok
          ? `writer 回报成功：${result.dirName || ''}/${result.relPath || result.fileName || ''}（${result.size || 0} 字节，总耗时 ${result.elapsedMs || '?'}ms）`
          : `writer 回报失败：步骤=${result.step || '?'} err=${result.errName || '?'} ${result.message || ''}`)
      });
      // A 路径（FSA 直写 .incoming）成功后同样自动触发本机管线：
      // 不再依赖 -Apply 常驻监听，扩展写完 .incoming 就直接让本机导表。
      if (result.ok) {
        await triggerPipeline({
          mode: 'apply',
          file: '',
          dir: '',
          fileName: String(result.fileName || result.relPath || ''),
          downloadId: 0,
          jobId,
          source: 'writer-result'
        });
      }
      // 收到 writer-result 就结束这一轮：不再 monitor，也不再重投同一个 jobId
      markDispatchDone(jobId);
      return;
    }
    await sleep(1000);
  }

  let tabInfo = null;
  try {
    tabInfo = await chrome.tabs.get(tabId);
  } catch (error) {
    tabInfo = null;
  }
  const storedStatus = await chrome.storage.local.get(kWriterStatusKey);
  const writerStatus = storedStatus[kWriterStatusKey] || {};
  const tabText = tabInfo
    ? `tab=${tabInfo.status} url=${tabInfo.url} active=${tabInfo.active}`
    : 'writer tab 已关闭或不存在';
  const detail = `writer 未回报（超时 ${Math.round(limit / 1000)} 秒）：${tabText}；` +
    `writer 最后状态=${writerStatus.status || '未知'} 步骤=${writerStatus.step || '未知'} ` +
    `更新于=${writerStatus.updatedAt ? new Date(writerStatus.updatedAt).toLocaleTimeString() : '未知'}`;
  await appendWriterLog({ step: 'timeout', status: 'fail', tabId, jobId, detail });
  await recordIntercept({ step: 'dispatch', status: 'failed', reason: 'writer-timeout', message: detail });
  markDispatchDone(jobId);
}

/** 这一轮派发彻底结束（成功/失败/超时）：清掉在途标记，允许后续新的 jobId 派发 */
function markDispatchDone(jobId) {
  if (activeDispatch && (!jobId || String(activeDispatch.jobId) === String(jobId))) {
    activeDispatch.done = true;
  }
}

/** 侧边栏「打开写入页并重试」：前台打开 writer，把 session 里剩下的 job 重新投递并盯结果 */
async function retryWriterJob() {
  const stored = await chrome.storage.session.get(kJobKey);
  const job = stored[kJobKey];
  if (!job) {
    const detail = '没有待写入任务：可能已经写入成功，或任务已过期；请重新导出一次';
    await appendWriterLog({ step: 'retry', status: 'fail', detail });
    return { ok: false, error: detail };
  }
  // 用户手动重试：force 绕过「同一 jobId 在途」的去重
  const dispatched = await dispatchJob(job, { active: true, force: true });
  return {
    ok: true,
    tabId: dispatched.tabId,
    jobId: String(job.id || job.createdAt || ''),
    delivered: dispatched.delivered,
    fileName: job.fileName
  };
}

async function dispatchJob(job, options) {
  const active = !!(options && options.active);
  const force = !!(options && options.force);
  const jobId = String(job.id || job.createdAt || Date.now());
  job.id = jobId;

  // 同一个 jobId 已经在投递中或已收到结果：跳过，不重写 session、不重投、不再 monitor
  if (!force && activeDispatch && String(activeDispatch.jobId) === jobId && !activeDispatch.done) {
    const detail = `同一 jobId=${jobId} 已在投递/处理中（tabId=${activeDispatch.tabId}），忽略重复派发；不计为成功`;
    await appendWriterLog({ step: 'dispatch-duplicate', status: 'skip', jobId, tabId: activeDispatch.tabId, detail });
    return { tabId: activeDispatch.tabId, reused: true, delivered: activeDispatch.delivered, duplicate: true };
  }

  // 先占位（投递过程最长 4 秒，期间可能又来一次派发），拿到 tabId 后再补全
  activeDispatch = { jobId, tabId: null, delivered: false, done: false };

  await chrome.storage.session.set({ [kJobKey]: job });
  await chrome.storage.session.remove(kResultKey);

  const writerUrl = chrome.runtime.getURL('writer.html');
  let tab = null;
  let reused = false;
  try {
    const tabs = await chrome.tabs.query({});
    const existing = tabs.find((candidate) => candidate.url && candidate.url.split('#')[0] === writerUrl);
    if (existing && existing.id) {
      tab = existing;
      reused = true;
    } else {
      tab = await chrome.tabs.create({ url: writerUrl, active });
    }
  } catch (error) {
    const detail = `writer 标签页打开失败：${errorText(error)}`;
    await appendWriterLog({ step: 'tabs', status: 'fail', jobId, detail });
    // 打开失败时释放占位，否则同一个 jobId 会被误判为「在途」而永远投不出去
    activeDispatch = null;
    throw new Error(detail);
  }

  const tabDetail = reused
    ? `复用已打开的 writer 页 tabId=${tab.id}（status=${tab.status || '?'} active=${tab.active}）`
    : `新建 writer 页成功 tabId=${tab.id} url=${tab.url || writerUrl} active=${tab.active}`;
  await appendWriterLog({ step: reused ? 'writer-reuse' : 'tabs', status: 'ok', tabId: tab.id, jobId, detail: tabDetail });

  const delivered = await deliverToWriter(tab.id, jobId);
  if (delivered.rejected) {
    // writer 明确拒绝：只有「重复投递 / 没有任务」属于终态，busy 仍需继续盯
    const terminal = delivered.reason === 'duplicate' || delivered.reason === 'no-job';
    await appendWriterLog({
      step: 'deliver',
      status: 'skip',
      tabId: tab.id,
      jobId,
      detail: delivered.error
    });
    activeDispatch = { jobId, tabId: tab.id, delivered: false, done: terminal };
    if (terminal) {
      return { tabId: tab.id, reused, delivered: false, duplicate: true };
    }
  } else {
    await appendWriterLog({
      step: 'deliver',
      status: delivered.ok ? 'ok' : 'fail',
      tabId: tab.id,
      jobId,
      detail: delivered.ok
        ? `已投递 runWriterJob（第 ${delivered.attempts} 次成功）`
        : `投递失败：${delivered.error}；writer 加载后仍会从 session 读到任务`
    });
    activeDispatch = { jobId, tabId: tab.id, delivered: delivered.ok, done: false };
  }

  monitorWriter(tab.id, jobId).catch((error) => console.warn('[doc] 监控 writer 失败', error));
  return { tabId: tab.id, reused, delivered: delivered.ok, duplicate: false };
}

function waitForDownload(downloadId, timeoutMs) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(async () => {
      try {
        const items = await chrome.downloads.search({ id: downloadId });
        const item = items && items[0];
        if (!item) {
          clearInterval(timer);
          resolve(null);
          return;
        }
        if (item.state === 'complete' || item.state === 'interrupted') {
          clearInterval(timer);
          resolve(item);
          return;
        }
        if (Date.now() > deadline) {
          clearInterval(timer);
          resolve(item);
        }
      } catch (error) {
        clearInterval(timer);
        resolve(null);
      }
    }, 500);
  });
}

/** chrome.runtime.lastError 的原文（Promise 风格下也拿得到，失败时用于日志自解释） */
function lastErrorMessage() {
  try {
    return chrome.runtime.lastError ? chrome.runtime.lastError.message : '';
  } catch (error) {
    return '';
  }
}

/** 探针用完就删：removeFile 失败只记日志，不影响已经拿到的路径 */
async function cleanupProbeDownload(downloadId, notes) {
  try {
    await chrome.downloads.removeFile(downloadId);
  } catch (error) {
    const message = '删除探针文件失败：' + errorText(error);
    notes.push(message);
    console.warn('[doc] ' + message);
  }
  try {
    await chrome.downloads.erase({ id: downloadId });
  } catch (error) {
    notes.push('清理探针下载记录失败：' + errorText(error));
  }
}

/**
 * 探测默认下载目录：写一个「纯文件名」的探针，读回完整路径后立刻删掉。
 * filename 必须是相对默认目录的相对路径——不能绝对、不能以点开头、不能带子目录。
 */
async function probeDownloadDir() {
  const attempts = [];
  const notes = [];

  for (const probeName of kProbeFileNames) {
    let downloadId = null;
    try {
      const safeName = DocIntercept.sanitizeDownloadFilename(probeName);
      downloadId = await chrome.downloads.download({
        url: 'data:text/plain;charset=utf-8,' + encodeURIComponent(kProbeContent),
        filename: safeName,
        conflictAction: 'overwrite',
        saveAs: false
      });
    } catch (error) {
      const last = lastErrorMessage();
      attempts.push(`${probeName}：发起下载失败 ${errorText(error)}${last ? '（lastError：' + last + '）' : ''}`);
      continue;
    }

    if (!downloadId) {
      attempts.push(`${probeName}：没有返回 downloadId`);
      continue;
    }

    const item = await waitForDownload(downloadId, 30000);
    if (!item || !item.filename) {
      attempts.push(`${probeName}：没有拿到完整路径（state=${item ? item.state : 'none'}）`);
      await cleanupProbeDownload(downloadId, notes);
      continue;
    }

    const absolutePath = item.filename;
    const dir = absolutePath.replace(/[\\/][^\\/]+$/, '');
    await cleanupProbeDownload(downloadId, notes);
    // 直接写进设置，用户点「保存设置」也不会丢
    await saveOptions({ downloadDir: dir });

    return {
      ok: true,
      absolutePath,
      dir,
      fileName: probeName,
      probes: attempts.concat([`${probeName}：成功`]),
      notes
    };
  }

  return {
    ok: false,
    attempts,
    notes,
    error: `无法探测默认下载目录（已试过 ${kProbeFileNames.join(' / ')}）：${attempts.join('；') || '未知原因'}。` +
      '请打开 Chrome 设置 →「下载内容」，手动查看并复制默认下载目录，再填到设置页「浏览器默认下载目录」。'
  };
}

async function listDownloads() {
  const items = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 10 });
  const stored = await chrome.storage.local.get(kDownloadEventsKey);
  const events = Array.isArray(stored[kDownloadEventsKey]) ? stored[kDownloadEventsKey] : [];
  const byId = {};
  for (const event of events) {
    if (event && event.downloadId !== undefined) {
      byId[event.downloadId] = event;
    }
  }
  return {
    ok: true,
    items: items
      .filter((item) => /\.(xlsx|xlsm|xls)$/i.test(item.filename || '') || /doc/i.test(item.url || ''))
      .map((item) => ({
        id: item.id,
        fileName: (item.filename || '').replace(/^.*[\\/]/, ''),
        absolutePath: item.filename || '',
        state: item.state,
        bytes: item.bytesReceived || item.fileSize || 0,
        startTime: item.startTime,
        error: item.error || '',
        exists: item.exists,
        // 复查判定「exists=false 且同名路径没有其它下载项」→ 只能说文件不在下载目录了，不等于确认搬运
        moved: !!(byId[item.id] && byId[item.id].movedAt > 0),
        existsUnknown: !!(byId[item.id] && byId[item.id].existsUnknown)
      }))
  };
}
