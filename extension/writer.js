// writer.html 的逻辑：从 session storage 取待写入任务，用 File System Access API 直接写进
// 用户授权的绝对目录，写完把结果写回 session storage 给侧边栏读。
//
// 目录句柄存在 IndexedDB（见 fs-store.js），这里不依赖 service worker。
//
// 诊断要求：每一步都回写到 chrome.storage.local 的 doc.writerLog（侧边栏实时展示），
// 同时写 doc.writerStatus 让 background 超时兜底能说清「卡在哪一步」。
//
// 权限说明：Chrome 没有 FileSystemHandle.requestPermission()，所以「授权」= 重新选一次目录
// （FsStore.requestDirectory 内部调 showDirectoryPicker）。它必须在按钮点击处理里调用，
// 本文件只在 onPick / onTest 两个点击处理里调用它；消息触发的 runJob 只做「无权限就提示」。
// 权限状态只通过 FsStore.ensureWritable(handle) 判断，不在这里直接碰 queryPermission。

const kJobKey = 'doc.writeJob';
const kResultKey = 'doc.writeResult';
const kLogKey = 'doc.writerLog';
const kStatusKey = 'doc.writerStatus';
const kJobMaxAgeMs = 5 * 60 * 1000;

// 落盘暂存目录：写进用户所选目录的 .incoming 子目录，
// 由 Watch-DocPipeline.ps1 -Apply 备份旧表、覆盖、导表，失败自动回滚。
// 放子目录是因为 ExcelPipeline.PrepareExcelPath() 只读顶层目录，暂存文件不会被误读。
const kIncomingDir = '.incoming';

let pendingJob = null;
let busy = false;
let myTabId = null;
let currentStep = 'init';
let currentJobId = '';
// 已处理的 jobId（内存 + session 记录）：用于忽略重复投递，避免「写入完了又被投一次」
const completedJobIds = new Set();
const kCompletedKey = 'doc.completedJobs';

document.addEventListener('DOMContentLoaded', init);

async function init() {
  try {
    const tab = await chrome.tabs.getCurrent();
    myTabId = tab && tab.id ? tab.id : null;
  } catch (error) {
    myTabId = null;
  }

  // 未捕获错误也要回传，避免「页面报错 → 侧边栏只看到派发成功」
  window.onerror = (message, source, line, column, error) => {
    report('uncaught', 'fail', `${message}（${source}:${line}:${column}）`, {
      errName: error && error.name,
      errMessage: error && error.message
    });
  };
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event && event.reason;
    report('unhandled-rejection', 'fail', (reason && reason.message) || String(reason), {
      errName: reason && reason.name,
      errMessage: reason && reason.message
    });
  });

  document.getElementById('btnPick').addEventListener('click', onPick);
  document.getElementById('btnTest').addEventListener('click', onTest);

  // background / 侧边栏投递：页面可能刚打开还没读 session，这里显式再跑一次
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== 'runWriterJob') {
      return false;
    }
    const jobId = String(message.jobId || '');
    // 重复投递：同一 jobId 正在处理 / 已经写完 → 直接拒绝，不计为成功
    if (jobId && isHandledJob(jobId)) {
      const state = completedJobIds.has(jobId) ? '已完成' : '处理中';
      report('deliver-duplicate', 'skip', `重复投递被忽略：jobId=${jobId}（${state}）；不计为成功`);
      sendResponse({
        ok: true,
        accepted: false,
        duplicate: true,
        reason: 'duplicate',
        tabId: myTabId,
        step: currentStep
      });
      return true;
    }
    report('deliver', 'ok', `收到 runWriterJob（jobId=${jobId || '?'}），开始加载任务`);
    loadJob().catch((error) => {
      handleFailure(error, 'loadJob');
    });
    sendResponse({ ok: true, accepted: true, tabId: myTabId, step: currentStep });
    return true;
  });

  // 先恢复「已完成的 jobId」：页面重开后也不会把已经写完的任务再跑一遍
  try {
    const storedCompleted = await chrome.storage.session.get(kCompletedKey);
    const list = Array.isArray(storedCompleted[kCompletedKey]) ? storedCompleted[kCompletedKey] : [];
    list.forEach((id) => completedJobIds.add(String(id)));
  } catch (error) {
    // 读不到就当没有，不影响主流程
  }

  await report('writer-start', 'ok', `writer 页已就绪：${location.href}`);

  await refreshDir();
  await loadJob();

  chrome.storage.session.onChanged.addListener((changes) => {
    if (changes[kJobKey] && changes[kJobKey].newValue) {
      report('session-change', 'info', `session 任务指针已更新：jobId=${changes[kJobKey].newValue.id || '?'}`);
      loadJob();
    }
  });
}

function log(text) {
  const node = document.getElementById('status');
  const time = new Date().toLocaleTimeString();
  node.textContent += `[${time}] ${text}\n`;
  node.scrollTop = node.scrollHeight;
}

/** 写一条步骤日志：页面可见 + storage.local（侧边栏可见） + 当前状态（background 超时可见） */
async function report(step, status, detail, extra) {
  currentStep = step;
  log(`${step} · ${status} · ${detail}`);
  const entry = Object.assign({
    time: Date.now(),
    source: 'writer',
    tabId: myTabId,
    jobId: currentJobId,
    step,
    status,
    detail
  }, extra || {});
  try {
    const stored = await chrome.storage.local.get(kLogKey);
    const list = Array.isArray(stored[kLogKey]) ? stored[kLogKey] : [];
    await chrome.storage.local.set({ [kLogKey]: list.concat([entry]).slice(-80) });
  } catch (error) {
    log('（writer 日志写入 storage 失败：' + FsStore.describeError(error) + '）');
  }
  try {
    await chrome.storage.local.set({
      [kStatusKey]: {
        updatedAt: Date.now(),
        tabId: myTabId,
        jobId: currentJobId,
        step,
        status,
        detail
      }
    });
  } catch (error) {
    // 状态写不进去不影响主流程
  }
}

/** 这个 jobId 是否已经在处理 / 已经写完（用于拒绝重复投递） */
function isHandledJob(jobId) {
  const id = String(jobId || '');
  if (!id) {
    return false;
  }
  if (completedJobIds.has(id)) {
    return true;
  }
  return id === currentJobId && (busy || pendingJob);
}

/** 标记 jobId 已完成，并持久化到 session，页面重开也不会重复跑 */
async function markCompleted(jobId) {
  const id = String(jobId || '');
  if (!id) {
    return;
  }
  completedJobIds.add(id);
  try {
    const stored = await chrome.storage.session.get(kCompletedKey);
    const list = Array.isArray(stored[kCompletedKey]) ? stored[kCompletedKey] : [];
    const next = list.concat([id]).slice(-10);
    await chrome.storage.session.set({ [kCompletedKey]: next });
  } catch (error) {
    // 持久化失败只影响「重开后去重」，不影响本次写入
  }
}

/**
 * 只清掉自己这个 jobId 的 session 指针。
 * 之前无条件 remove 会把「刚派发进来的新任务」一起删掉（13:34:59 写完后删掉了 13:35:00 的新 job，
 * 于是后台再投递时 writer 只看到「session 里没有任务」）。这里改成比较 jobId 后再删。
 */
async function removeSessionJobIfCurrent(jobId) {
  const stored = await chrome.storage.session.get(kJobKey);
  const current = stored[kJobKey];
  if (!current) {
    return false;
  }
  const currentId = String(current.id || current.createdAt || '');
  if (currentId && String(jobId) && currentId !== String(jobId)) {
    return false;
  }
  await chrome.storage.session.remove(kJobKey);
  return true;
}

/** 把异常翻译成用户能照做的下一步 */
function explainError(error, step) {
  const name = (error && error.name) || 'Error';
  const map = {
    NotAllowedError: '权限失效/被拒绝：在本页点「点击授权并写入」，重新选择同一个目录',
    NotFoundError: '目录或 .incoming 被移动/删除，或创建失败：重新选择保存目录（注意选 localization 本身，不要选它的上级）',
    InvalidStateError: '写入状态无效（句柄已失效/重复写入）：关闭本页重开，或重新导出一次',
    QuotaExceededError: '磁盘空间不足或配额超限：清理磁盘后重试',
    DataCloneError: 'Blob 跨上下文克隆失败（IndexedDB 传递问题）：重新导出一次；仍失败请把这条日志发出来'
  };
  return map[name] || '未识别错误，请把 errName/errMessage 和当前步骤一起发出来';
}

function setActionMode(mode) {
  const button = document.getElementById('btnPick');
  if (!button) {
    return;
  }
  if (mode === 'grant') {
    button.textContent = '点击授权并写入';
    button.classList.add('primary');
  } else {
    button.textContent = '选择保存目录';
  }
}

async function refreshDir() {
  const handle = await FsStore.getHandle();
  const node = document.getElementById('dirInfo');
  if (!handle) {
    node.textContent = '未选择目录';
    setActionMode('dir');
    return;
  }
  const status = await FsStore.ensureWritable(handle, { probe: false });
  node.textContent = status.ok
    ? `已授权目录：${handle.name}（权限：granted）`
    : `目录：${handle.name}（${status.message}）`;
  setActionMode(status.ok ? 'ready' : 'grant');
}

async function loadJob() {
  if (busy) {
    await report('job-queue', 'info', 'writer 正在处理上一个任务，这次投递先排队');
    return;
  }

  const stored = await chrome.storage.session.get(kJobKey);
  const job = stored[kJobKey];
  if (!job) {
    document.getElementById('jobInfo').textContent = '没有待写入任务';
    await report('session-job', 'info', 'session 里没有任务（可能已写入成功、已过期，或 background 还没派发）');
    return;
  }

  currentJobId = String(job.id || job.createdAt || '');
  if (completedJobIds.has(currentJobId)) {
    await report('session-job', 'skip', `jobId=${currentJobId} 已经写入完成，忽略重复任务指针（不计为成功）`);
    return;
  }
  await report('session-job', 'ok',
    `jobId=${currentJobId} storage=${job.storage || 'session'} fileName=${job.fileName} size=${job.size || 0}`);

  if (Date.now() - (job.createdAt || 0) > kJobMaxAgeMs) {
    await removeSessionJobIfCurrent(currentJobId);
    await JobStore.clearJob(currentJobId);
    await markCompleted(currentJobId);
    pendingJob = null;
    document.getElementById('jobInfo').textContent = '没有待写入任务';
    await report('job-expired', 'fail', '任务已过期（超过 5 分钟），已丢弃，请重新下载');
    await setResult({ ok: false, need: 'error', step: 'job-expired', jobId: currentJobId, message: '任务已过期（超过 5 分钟）', time: Date.now() });
    return;
  }

  // A 路径：文件字节在 IndexedDB 里（Blob），这里读出来直接用，不再走 base64
  if (job.storage === 'idb') {
    const startedAt = Date.now();
    await report('idb-read', 'start', `从 ${JobStore.describeTarget()} 读取 Blob…`);
    try {
      const storedJob = await JobStore.getJob();
      if (!storedJob || !storedJob.blob) {
        await report('idb-read', 'fail', 'IndexedDB 里没有找到 Blob（job 可能已被清理）', { errName: 'NotFoundError' });
        await removeSessionJobIfCurrent(currentJobId);
        await markCompleted(currentJobId);
        await setResult({ ok: false, need: 'error', step: 'idb-read', jobId: currentJobId, message: '待写入文件丢失（IndexedDB）', time: Date.now() });
        return;
      }
      job.blob = storedJob.blob;
      job.mime = job.mime || storedJob.mime;
      job.size = job.size || storedJob.size;
      await report('idb-read', 'ok',
        `Blob 读取成功：${job.blob.size} 字节，type=${job.blob.type || '(空)'}，耗时 ${Date.now() - startedAt}ms`);
    } catch (error) {
      const name = (error && error.name) || 'Error';
      await report('idb-read', 'fail',
        `读取 IndexedDB 失败：${name}: ${(error && error.message) || error}；${explainError(error, 'idb-read')}`,
        { errName: name, errMessage: error && error.message });
      await setResult({
        ok: false, need: 'error', step: 'idb-read', jobId: currentJobId,
        errName: name, message: `读取待写入文件失败（IndexedDB）：${name}: ${(error && error.message) || error}`,
        time: Date.now()
      });
      return;
    }
  }

  document.getElementById('jobInfo').textContent =
    `${job.fileName}（${((job.size || 0) / 1024).toFixed(0)}KB，${job.storage === 'idb' ? 'Blob' : 'base64'}）→ ${kIncomingDir}/${job.fileName}`;
  pendingJob = job;
  await runJob();
}

async function runJob() {
  if (!pendingJob || busy) {
    return;
  }
  busy = true;
  try {
    await report('handle', 'start', '从 IndexedDB 取目录句柄…');
    const handle = await FsStore.getHandle();
    if (!handle) {
      await report('handle', 'fail', `还没有选择保存目录（${FsStore.browserVersion()}）`, { errName: 'NotFoundError' });
      log('请点「选择保存目录」');
      setActionMode('grant');
      await setResult({ ok: false, need: 'dir', step: 'handle', jobId: currentJobId, message: '未选择保存目录', time: Date.now() });
      await focusSelf();
      return;
    }
    await report('handle', 'ok', `目录句柄：${handle.name}`);

    const startedAt = Date.now();
    await report('ensureWritable', 'start', '检查写入权限…');
    const status = await FsStore.ensureWritable(handle);
    await report('ensureWritable', status.ok ? 'ok' : 'fail',
      `${status.state || 'unknown'}/${status.reason || '?'}，耗时 ${Date.now() - startedAt}ms${status.ok ? '' : '：' + (status.message || '')}`);

    if (!status.ok) {
      log('请在下方点一次「点击授权并写入」，重新选择同一个目录即可重新授权');
      setActionMode('grant');
      await setResult({
        ok: false, need: 'grant', step: 'ensureWritable', jobId: currentJobId,
        errName: 'NotAllowedError', message: status.message, time: Date.now()
      });
      await focusSelf();
      return;
    }

    await writePending(handle);
  } catch (error) {
    await handleFailure(error, currentStep);
  } finally {
    busy = false;
    await refreshDir();
    // 处理期间可能又派发了新任务（session 里被换成了新 jobId），这里补捡一次
    await pickUpQueuedJob();
  }
}

/** 上一个任务结束后，如果 session 里换成了另一个未完成的 jobId，就接着跑 */
async function pickUpQueuedJob() {
  const stored = await chrome.storage.session.get(kJobKey);
  const job = stored[kJobKey];
  if (!job) {
    return;
  }
  const jobId = String(job.id || job.createdAt || '');
  if (!jobId || completedJobIds.has(jobId) || jobId === currentJobId) {
    return;
  }
  await report('job-queue', 'info', `发现排队任务 jobId=${jobId}，接着处理`);
  await loadJob();
}

async function writePending(handle) {
  const job = pendingJob;
  const relPath = `${kIncomingDir}/${job.fileName}`;
  const totalStart = Date.now();
  let step = 'blob';
  let writable = null;

  await report('write-start', 'info', `目标 ${handle.name}/${relPath}`);
  try {
    const blob = job.blob instanceof Blob ? job.blob : base64ToBlob(job.base64, job.mime);
    await report('blob', 'ok', `Blob 就绪：${job.blob instanceof Blob ? 'IndexedDB Blob' : 'base64 解码'}，${blob.size} 字节，type=${blob.type || '(空)'}`);

    step = 'getDirectoryHandle';
    const t1 = Date.now();
    const incoming = await handle.getDirectoryHandle(kIncomingDir, { create: true });
    await report(step, 'ok', `${kIncomingDir} 目录已就绪（create:true），耗时 ${Date.now() - t1}ms`);

    step = 'getFileHandle';
    const t2 = Date.now();
    const fileHandle = await incoming.getFileHandle(job.fileName, { create: true });
    await report(step, 'ok', `${job.fileName} 句柄已就绪，耗时 ${Date.now() - t2}ms`);

    step = 'createWritable';
    const t3 = Date.now();
    writable = await fileHandle.createWritable();
    await report(step, 'ok', `createWritable 成功，耗时 ${Date.now() - t3}ms`);

    step = 'write';
    const t4 = Date.now();
    await writable.write(blob);
    await report(step, 'ok', `write() 成功，${blob.size} 字节，耗时 ${Date.now() - t4}ms`);

    step = 'close';
    const t5 = Date.now();
    await writable.close();
    writable = null;
    await report(step, 'ok', `close() 成功，耗时 ${Date.now() - t5}ms`);

    const jobId = String(job.id || currentJobId);

    // 只清自己的任务指针：如果 session 里已经是「下一个 job」，保留不清（否则会把新任务删掉）
    step = 'session-clear';
    const removedSession = await removeSessionJobIfCurrent(jobId);
    await report(step, removedSession ? 'ok' : 'skip',
      removedSession
        ? 'session 任务指针已清理'
        : 'session 里已是另一个 jobId，保留不清（避免误删新任务）');

    step = 'idb-clear';
    try {
      const cleared = await JobStore.clearJob(jobId);
      await report(step, cleared ? 'ok' : 'skip',
        cleared ? 'IndexedDB 里的 Blob 已删除' : 'IndexedDB 里的任务已是另一个 jobId，保留不清');
    } catch (error) {
      await report(step, 'fail', `IndexedDB 清理失败（不影响已写入的文件）：${FsStore.describeError(error)}`);
    }

    await markCompleted(jobId);
    pendingJob = null;
    document.getElementById('jobInfo').textContent = '没有待写入任务';
    const elapsedMs = Date.now() - totalStart;
    await setResult({
      ok: true,
      jobId,
      step: 'done',
      fileName: job.fileName,
      relPath,
      dirName: handle.name,
      size: blob.size,
      elapsedMs,
      time: Date.now()
    });
    await report('done', 'ok', `已写入 ${handle.name}/${relPath}（${blob.size} 字节，总耗时 ${elapsedMs}ms）`);
    log('下游 Watch-DocPipeline.ps1 -Apply 会备份旧表 → 覆盖 → 导表，Unity 失败会自动回滚');
    await report('close-page', 'info', '3 秒后关闭本页');
    setTimeout(() => {
      window.close();
    }, 3000);
  } catch (error) {
    if (writable) {
      try {
        await writable.abort();
      } catch (ignored) {
        // abort 失败不影响错误上抛
      }
    }
    await handleFailure(error, step);
  }
}

/** 统一失败出口：errName/errMessage/失败步骤都写日志 + 结果，并给出可读下一步 */
async function handleFailure(error, step) {
  const name = (error && error.name) || 'Error';
  const message = (error && error.message) || String(error);
  await report(step, 'fail', `${name}: ${message}；${explainError(error, step)}`, {
    errName: name,
    errMessage: message
  });
  const need = name === 'NotAllowedError' ? 'grant' : name === 'NotFoundError' ? 'dir' : 'error';
  if (need === 'grant') {
    setActionMode('grant');
  }
  await setResult({
    ok: false,
    need,
    step,
    jobId: currentJobId,
    errName: name,
    errMessage: message,
    message: `步骤「${step}」失败：${name}: ${message}`,
    time: Date.now()
  });
  await focusSelf();
}

/**
 * 「选择保存目录 / 点击授权并写入」。
 * 注意：requestDirectory 里会调 showDirectoryPicker，必须在点击处理里直接调用，
 * 所以这里的 await 只能是 IDB 读取这类毫秒级操作，不能用 setTimeout 或消息回调触发。
 */
async function onPick() {
  if (busy) {
    log('正在处理上一个任务，稍等一下再点');
    return;
  }
  busy = true;
  try {
    await report('picker', 'start', '打开目录选择器…');
    const currentHandle = await FsStore.getHandle();
    const picked = await FsStore.requestDirectory(currentHandle);
    if (!picked.ok) {
      await report('picker', 'fail', picked.message);
      if (pendingJob) {
        await setResult({ ok: false, need: 'grant', step: 'picker', jobId: currentJobId, message: picked.message, time: Date.now() });
      }
      return;
    }

    const handle = picked.handle;
    await report('picker', 'ok', picked.message);
    const status = await FsStore.ensureWritable(handle);
    if (!status.ok) {
      await report('ensureWritable', 'fail', `目录仍然不可写：${status.message}`);
      await setResult({ ok: false, need: 'grant', step: 'ensureWritable', jobId: currentJobId, message: status.message, time: Date.now() });
      return;
    }
    await report('ensureWritable', 'ok', `写入权限：可用（${status.via || status.reason}）`);

    if (pendingJob) {
      await writePending(handle);
    } else {
      log('目录已就绪，下次下载会直接写入');
    }
  } catch (error) {
    await handleFailure(error, 'picker');
  } finally {
    busy = false;
    await refreshDir();
    await pickUpQueuedJob();
  }
}

/** 「写测试文件」：同样在点击栈内完成授权 + 探测 + 写入 */
async function onTest() {
  if (busy) {
    log('正在处理上一个任务，稍等一下再点');
    return;
  }
  busy = true;
  try {
    let handle = await FsStore.getHandle();
    let status = handle
      ? await FsStore.ensureWritable(handle)
      : { ok: false, reason: 'no-handle', message: `还没有选择保存目录（${FsStore.browserVersion()}）` };

    if (!status.ok) {
      await report('test-write', 'info', status.message);
      const picked = await FsStore.requestDirectory(handle);
      if (!picked.ok) {
        await report('picker', 'fail', picked.message);
        return;
      }
      handle = picked.handle;
      await report('picker', 'ok', picked.message);
      status = await FsStore.ensureWritable(handle);
      if (!status.ok) {
        await report('ensureWritable', 'fail', `目录仍然不可写：${status.message}`);
        return;
      }
    }

    const blob = new Blob([`HG4 doc downloader test ${new Date().toISOString()}\n`], { type: 'text/plain' });
    const name = await FsStore.writeFile(handle, 'doc-write-test.txt', blob);
    await report('test-write', 'ok', `测试写入成功：${handle.name}/${name}（${blob.size} 字节，${FsStore.browserVersion()}）`);

    if (pendingJob) {
      log('检测到待写入任务，顺手写入…');
      await writePending(handle);
    }
  } catch (error) {
    await handleFailure(error, 'test-write');
  } finally {
    busy = false;
    await refreshDir();
    await pickUpQueuedJob();
  }
}

async function setResult(result) {
  await chrome.storage.session.set({ [kResultKey]: result });
}

/** 需要用户操作时，把本标签页切到前台（页面自己调 tabs.update 不需要用户点击） */
async function focusSelf() {
  try {
    const tab = await chrome.tabs.getCurrent();
    if (tab && tab.id) {
      await chrome.tabs.update(tab.id, { active: true });
    }
  } catch (error) {
    // 拿不到当前 tab 就算了，用户自己切过去
  }
}

function base64ToBlob(base64, mime) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime || 'application/octet-stream' });
}
