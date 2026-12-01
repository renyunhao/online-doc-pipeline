// 设置页：保存方式、目录授权（File System Access）、直链、默认下载目录探测。
//
// 目录句柄存在 IndexedDB（fs-store.js），这里的「选择目录 / 重新授权 / 写测试文件」
// 同时也是 FSA 能否在扩展页面里工作的自测入口。

const kDefaults = {
  saveMode: 'fileSystem',
  fileName: '',
  downloadUrlTemplate: '',
  expectedDir: '',
  downloadDir: '',
  docId: '',
  silent: true,
  autoPipeline: true,
  interceptDownloads: true,
  interceptPolicy: 'downloads-fallback',
  cancelTiming: 'before',
  repeatFetchCheck: false
};

document.addEventListener('DOMContentLoaded', init);

async function init() {
  const response = await chrome.runtime.sendMessage({ type: 'getOptions' });
  render((response && response.options) || kDefaults);
  await refreshDir();

  document.getElementById('btnSave').addEventListener('click', onSave);
  document.getElementById('btnProbe').addEventListener('click', onProbe);
  document.getElementById('btnDefaults').addEventListener('click', () => {
    render(kDefaults);
    log('已填入默认值，点「保存设置」生效');
  });
  document.getElementById('btnPickDir').addEventListener('click', onPickDir);
  document.getElementById('btnGrantDir').addEventListener('click', onGrantDir);
  document.getElementById('btnClearDir').addEventListener('click', onClearDir);
  document.getElementById('btnTestWrite').addEventListener('click', onTestWrite);
  document.getElementById('btnProbeDownloadDir').addEventListener('click', onProbe);
  document.getElementById('btnCopyDownloadDir').addEventListener('click', onCopyDownloadDir);
  document.getElementById('btnProbeBridge').addEventListener('click', onProbeBridge);
  document.getElementById('btnCopyBridgeInstall').addEventListener('click', onCopyBridgeInstall);
  document.getElementById('btnRefreshPipeline').addEventListener('click', onRefreshPipeline);
  await refreshBridgeInfo();
}


function render(options) {
  document.getElementById('fileName').value = options.fileName || '';
  document.getElementById('downloadUrlTemplate').value = options.downloadUrlTemplate || '';
  document.getElementById('expectedDir').value = options.expectedDir || '';
  document.getElementById('docId').value = options.docId || '';
  document.getElementById('silent').checked = options.silent !== false;
  document.getElementById('autoPipeline').checked = options.autoPipeline !== false;
  document.getElementById('interceptDownloads').checked = options.interceptDownloads !== false;
  document.getElementById('interceptPolicy').value =
    options.interceptPolicy === 'intercept-first' ? 'intercept-first' : 'downloads-fallback';
  document.getElementById('cancelTiming').value = options.cancelTiming === 'after' ? 'after' : 'before';
  document.getElementById('repeatFetchCheck').checked = options.repeatFetchCheck === true;
  document.getElementById('downloadDir').value = options.downloadDir || '';

  const dirInfo = document.getElementById('downloadDirInfo');
  dirInfo.textContent = options.downloadDir
    ? options.downloadDir
    : '未探测（点「探测默认下载目录」，或先手动跑一次 -FromDownloads 并看它的日志）';

  const mode = options.saveMode === 'browserDownload' ? 'browserDownload' : 'fileSystem';
  const radios = document.querySelectorAll('input[name="saveMode"]');
  for (const radio of radios) {
    radio.checked = radio.value === mode;
  }
}

function currentSaveMode() {
  const checked = document.querySelector('input[name="saveMode"]:checked');
  return checked ? checked.value : 'fileSystem';
}

async function onSave() {
  const fileName = document.getElementById('fileName').value.trim() || kDefaults.fileName;
  if (fileName.indexOf('/') >= 0 || fileName.indexOf('\\') >= 0 || fileName.indexOf('..') >= 0) {
    log('文件名只能是纯文件名：会写到所选目录的 .incoming\\ 下，不能带子目录或 ..');
    return;
  }

  const options = {
    saveMode: currentSaveMode(),
    fileName,
    downloadUrlTemplate: document.getElementById('downloadUrlTemplate').value.trim(),
    expectedDir: document.getElementById('expectedDir').value.trim(),
    downloadDir: document.getElementById('downloadDir').value,
    docId: document.getElementById('docId').value.trim(),
    silent: document.getElementById('silent').checked,
    autoPipeline: document.getElementById('autoPipeline').checked,
    interceptDownloads: document.getElementById('interceptDownloads').checked,
    interceptPolicy: document.getElementById('interceptPolicy').value === 'intercept-first'
      ? 'intercept-first'
      : 'downloads-fallback',
    cancelTiming: document.getElementById('cancelTiming').value === 'after' ? 'after' : 'before',
    repeatFetchCheck: document.getElementById('repeatFetchCheck').checked
  };

  const response = await chrome.runtime.sendMessage({ type: 'saveOptions', options });
  if (!response || !response.ok) {
    log('保存失败：' + ((response && response.error) || '未知错误'));
    return;
  }
  render(response.options);
  log('已保存');
  if (options.saveMode === 'fileSystem') {
    log('保存方式：直接写入本地目录');
  } else {
    log('保存方式：浏览器默认下载目录（旧方式）');
  }
}

async function refreshDir() {
  const handle = await FsStore.getHandle();
  const node = document.getElementById('dirInfo');
  if (!handle) {
    node.textContent = `未授权任何目录（${FsStore.browserVersion()}；首次下载会打开写入页让你选）`;
    return;
  }
  const status = await FsStore.ensureWritable(handle, { probe: false });
  node.textContent = status.ok
    ? `已授权目录：${handle.name}（权限：granted）`
    : `已记录目录：${handle.name}（${status.message}）`;
}

async function onPickDir() {
  try {
    log('打开目录选择器…');
    if (!FsStore.canPick()) {
      log('当前环境没有 showDirectoryPicker，无法直接写绝对路径；请用旧方式（默认下载目录）');
      return;
    }
    const currentHandle = await FsStore.getHandle();
    const picked = await FsStore.requestDirectory(currentHandle);
    if (!picked.ok) {
      log(picked.message);
      return;
    }
    log(picked.message);
    const status = await FsStore.ensureWritable(picked.handle);
    log(status.ok ? `写入权限：可用（${status.via || status.reason}）` : `目录不可写：${status.message}`);
    log('扩展会写到该目录的 .incoming\\ 子目录，写完由本机桥接自动备份/覆盖/导表');
    await refreshDir();
  } catch (error) {
    log(`选择目录失败（步骤：showDirectoryPicker）：${FsStore.describeError(error)}`);
    log('如果报 SecurityError / 不支持，说明扩展页面调不起目录选择器，请改用旧方式，详见 README');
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
      log(`${status.message}`);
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
      log(`写测试文件失败（步骤：createWritable）：${FsStore.describeError(error)}`);
    }
  } finally {
    await refreshDir();
  }
}

async function onProbe() {
  log('正在写一个探针文件，用来读默认下载目录…');
  const response = await chrome.runtime.sendMessage({ type: 'probeDir' });
  if (response && response.probes && response.probes.length > 0) {
    for (const line of response.probes) {
      log('  ' + line);
    }
  }
  if (response && response.notes && response.notes.length > 0) {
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
  log('浏览器默认下载目录：' + response.dir);
  log('已自动把该路径写进设置（downloadDir），无需再点「保存设置」');
  log('默认下载目录已记录；手动兜底请用侧边栏的「复制手动兜底命令」');

  const expected = document.getElementById('expectedDir').value.trim();
  if (!expected) {
    document.getElementById('expectedDir').value = response.dir;
    log('已把这个路径填到「期望目录」，记得保存');
    return;
  }

  const same = normalizePath(expected) === normalizePath(response.dir);
  log(same ? '与期望目录一致' : `与期望目录不一致：期望 ${expected}`);
}

async function onCopyDownloadDir() {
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
    log('复制失败（' + (error && error.message ? error.message : String(error)) + '），请手动选中上面的路径');
  }
}

function normalizePath(path) {
  return String(path || '').replace(/\//g, '\\').replace(/\\\\+/g, '\\').trim().toLowerCase().replace(/\\$/, '');
}

// 本机桥接：一次性安装、连通性自检、导表结果回显。
let bridgeInfo = null;

async function refreshBridgeInfo() {
  const response = await chrome.runtime.sendMessage({ type: 'getBridgeInfo' });
  bridgeInfo = (response && response.ok) ? response : null;
  const node = document.getElementById('bridgeInfo');
  const command = document.getElementById('bridgeInstallCommand');
  if (!bridgeInfo) {
    node.textContent = '读取桥接信息失败';
    return;
  }
  node.textContent = `扩展 ID ${bridgeInfo.extensionId}（${bridgeInfo.extensionIdMatches ? '与宿主 allowed_origins 匹配' : '不匹配，请刷新扩展或重装桥接'}） · 宿主 ${bridgeInfo.hostName}`;
  command.textContent = bridgeInfo.installCommand + '\n\n或者直接双击：' + bridgeInfo.installerCmd;
  const snapshot = await chrome.runtime.sendMessage({ type: 'getPipelineStatus' });
  const status = snapshot && snapshot.status;
  if (status) {
    const state = status.state;
    node.textContent += '\n' + (state
      ? `最近一次导表：${state.time || ''} · ${state.stage || '?'} · ${state.result || '?'} · ${state.message || ''}`
      : '最近一次导表：还没有 state.json');
  }
}

async function onProbeBridge() {
  const response = await chrome.runtime.sendMessage({ type: 'probeBridge' });
  if (response && response.ok) {
    log('本机桥接可用：下载完成后会自动导表，无需任何监听命令');
  } else {
    log('本机桥接不可用：' + ((response && response.hint) || '未知错误'));
    log('执行上面的安装命令（或双击 Install-NativeHost.cmd），然后完全重启浏览器');
  }
  await refreshBridgeInfo();
}

async function onCopyBridgeInstall() {
  await refreshBridgeInfo();
  const text = document.getElementById('bridgeInstallCommand').textContent;
  try {
    await navigator.clipboard.writeText(text);
    log('已复制一次性安装命令');
  } catch (error) {
    log('复制失败（' + (error && error.message ? error.message : String(error)) + '），请手动选中文本');
  }
}

async function onRefreshPipeline() {
  const response = await chrome.runtime.sendMessage({ type: 'refreshPipelineStatus' });
  if (response && response.status && response.status.error) {
    log('桥接不可用：' + response.status.error);
  } else {
    const state = response && response.status && response.status.state;
    log(state
      ? `最近一次导表：${state.time || ''} · 阶段=${state.stage || '?'} · 结果=${state.result || '?'} · ${state.message || ''}`
      : '本机还没有导表记录（state.json 不存在）');
  }
  await refreshBridgeInfo();
}

function log(text) {
  const node = document.getElementById('status');
  const time = new Date().toLocaleTimeString();
  node.textContent += `[${time}] ${text}\n`;
  node.scrollTop = node.scrollHeight;
}
