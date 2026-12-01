// 运行在 doc 页面内（与页面同源）：
//   1. 识别当前文档标题 / URL / 文档 id；
//   2. 按 options 里配置的直链抓取文件 —— 内容脚本里的 fetch 属于同源请求，cookie 与 SameSite 行为正常，
//      这是背景页 fetch 做不到的；
//   3. 直链不可用 / 找不到可见的下载按钮时，定位左上角「文件」按钮并高亮，
//      给出固定指引：文件 → 下载 → 导出为 Excel。这里**不做自动点击**：
//      doc 的菜单是动态渲染 + 浮层定位，按坐标或猜 DOM 很容易点到「另存为 PDF / 导出为图片」，
//      代价比让用户点两下高得多。
//
// 整个文件包在 IIFE 里：background 会用 chrome.scripting.executeScript 兜底「再注入一次」，
// 顶层 const 在同一个 isolated world 里重复声明会直接抛 SyntaxError，IIFE 让二次执行是安全的。
// 监听器另有幂等 guard，重复注入不会重复注册。
(function () {
  const kReadyFlag = '__docDownloaderContentReady';
  if (globalThis[kReadyFlag]) {
    return;
  }
  globalThis[kReadyFlag] = true;

  const kDocIdPatterns = [
    /\/l\/([A-Za-z0-9_-]{6,})/,
    /\/doc\/([A-Za-z0-9_-]{6,})/,
    /\/c\/([A-Za-z0-9_-]{6,})/
  ];

  // 文件内容要经消息传给后台，超过这个大小直接拒绝，避免消息/内存问题
  const kMaxBytes = 20 * 1024 * 1024;
  // 页面上下文 fetch 的硬超时：用来区分「我们掐断」与「服务端/连接层断连」
  const kPageFetchTimeoutMs = 15000;

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleMessage(message)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: String(error && error.message ? error.message : error) }));
    return true;
  });

  async function handleMessage(message) {
    switch (message && message.type) {
      case 'ping':
        // 后台用它确认「这个 frame 里到底有没有接收者」，避免把 sendMessage 失败静默吞掉
        return { ok: true, frameAlive: true, pageUrl: location.href, frameUrl: location.href };
      case 'getDocInfo':
        return { ok: true, info: getDocInfo() };
      case 'fetchDownload':
        return await fetchDownload(message.template, message.docId);
      // A 路径取字节的首选路径：在被拦截的那个 tab 的页面上下文里 fetch，
      // 自然带上页面自己的 origin / Referer / cookie（service worker 发不出跨源 referrer）
      case 'fetchDownloadUrl':
        return await fetchDownloadUrl(message.url, message.timeoutMs);
      case 'highlightDownloadEntries':
        return highlightDownloadEntries();
      default:
        return { ok: false, error: `未知消息类型：${message && message.type}` };
    }
  }

function getDocInfo() {
  // 平台相关信息（域名 / 标题后缀 / 文档 id 形态）统一由 platforms.js 提供，
  // 这里不硬编码任何一家在线文档的规则。
  const platforms = globalThis.DocPlatforms;
  const platform = platforms ? platforms.detect(location.href) : null;
  let docId = '';

  if (platforms && platform) {
    docId = platforms.docId(location.href, platform);
  } else {
    for (const pattern of kDocIdPatterns) {
      const match = String(location.pathname).match(pattern);
      if (match) {
        docId = match[1];
        break;
      }
    }
  }

  return {
    title: platforms ? platforms.stripTitle(document.title) : String(document.title || '').trim(),
    url: location.href,
    docId,
    platform: platform ? platform.id : '',
    platformName: platform ? platform.name : ''
  };
}

async function fetchDownload(template, docId) {
  const url = String(template || '').replace(/\{docId\}/g, encodeURIComponent(docId || ''));
  if (!url) {
    return { ok: false, error: '没有配置导出直链' };
  }

  const response = await fetch(url, { credentials: 'include', redirect: 'follow' });
  if (!response.ok) {
    return { ok: false, error: `导出接口返回 HTTP ${response.status}` };
  }

  const blob = await response.blob();
  const contentType = response.headers.get('content-type') || blob.type || '';

  // 直链失效或需要额外签名时，接口常常回一段 JSON / HTML，这里提前识别，避免把错误页当成 xlsx
  if (contentType.indexOf('json') >= 0) {
    const text = await blob.text();
    return { ok: false, error: '接口返回 JSON 而不是文件，直链可能缺少参数或已失效：' + text.slice(0, 200) };
  }
  if (contentType.indexOf('html') >= 0) {
    return { ok: false, error: '接口返回 HTML（登录页或错误页），说明 cookie / 直链不对' };
  }
  if (blob.size === 0) {
    return { ok: false, error: '接口返回空文件' };
  }
  if (blob.size > kMaxBytes) {
    return { ok: false, error: `文件 ${(blob.size / 1048576).toFixed(1)}MB 超过 ${kMaxBytes / 1048576}MB 上限` };
  }

  const base64 = await blobToBase64(blob);
  return { ok: true, base64, mime: contentType || 'application/octet-stream', size: blob.size };
}

/**
 * A 路径首选：在被拦截的那个 tab 的页面上下文里 fetch 导出 URL。
 * 页面上下文能自动带上页面自己的 Referer、Origin、cookie，这是 service worker 做不到的
 * （在 SW 里把 init.referrer 设成跨源页面 URL，浏览器会直接判网络错误 → TypeError: Failed to fetch）。
 *
 * 返回结构对齐 background/intercept 的 attempt 字段：layer/status/statusText/headers/
 * request/responseUrl/redirected/responseType，让后台能把页面路径与 SW 路径放在同一份日志里比较。
 * layer: ok | network | http | not-file | empty | body | too-large | invalid-url
 */
async function fetchDownloadUrl(url, timeoutMsParam) {
  const startedAt = Date.now();
  const pageUrl = location.href;
  const timeoutMs = Number(timeoutMsParam) || kPageFetchTimeoutMs;
  const request = {
    credentials: 'include',
    mode: 'cors（页面默认）',
    cache: 'no-store',
    redirect: 'follow',
    referrer: '页面自身（浏览器按页面 URL 自动带 Referer）',
    timeoutMs: `${timeoutMs}（页面侧自己的 AbortController 上限）`
  };

  if (!/^https:\/\//i.test(String(url || ''))) {
    return {
      ok: false,
      layer: 'invalid-url',
      errName: 'InvalidUrl',
      errMessage: `不是 https URL：${String(url || '').slice(0, 60)}`,
      elapsedMs: Date.now() - startedAt,
      request,
      pageUrl
    };
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const abortState = { triggered: false };
  let timer = null;
  if (controller) {
    timer = setTimeout(() => {
      abortState.triggered = true;
      try {
        controller.abort();
      } catch (error) {
        // abort 失败不影响记录
      }
    }, timeoutMs);
  }

  let response;
  try {
    response = await fetch(url, {
      credentials: 'include',
      cache: 'no-store',
      redirect: 'follow',
      signal: controller ? controller.signal : undefined
    });
  } catch (error) {
    if (timer) {
      clearTimeout(timer);
    }
    const base = {
      ok: false,
      layer: 'network',
      errName: (error && error.name) || 'Error',
      errMessage: (error && error.message) || String(error),
      elapsedMs: Date.now() - startedAt,
      abortTriggered: abortState.triggered,
      timeoutMs,
      request,
      pageUrl,
      note: abortState.triggered
        ? `本次失败是页面侧 ${timeoutMs}ms 超时（AbortController 已触发），不是服务端主动断开`
        : `不是页面侧超时（${timeoutMs}ms 未到）；断开/拒绝来自 CORS 或连接层（下面用 no-cors 判别）`
    };
    // CORS 判别器：网络层失败时再发一次 no-cors 请求。
    // 能拿到 opaque 响应 = 传输可达、失败原因就是 CORS（响应没给 Access-Control-Allow-Origin）；
    // no-cors 也抛错 = 连传输层都不通，不是 CORS 读取限制。
    base.corsProbe = await probeNoCors(url, timeoutMs);
    base.elapsedMs = Date.now() - startedAt;
    return base;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }

  const headers = snapshotResponseHeaders(response);
  const base = {
    status: response.status,
    statusText: response.statusText || '',
    headers,
    responseUrl: response.url || '',
    redirected: !!response.redirected,
    responseType: response.type || '',
    request,
    pageUrl
  };
  const finish = (result) => Object.assign({}, base, { elapsedMs: Date.now() - startedAt }, result);

  if (!response.ok) {
    return finish({ ok: false, layer: 'http' });
  }

  const contentType = String(headers.contentType || '');
  // 注意：xlsx 的 mime 含 "openxmlformats"，不能用 indexOf('xml') 判断
  if (isTextResponseType(contentType)) {
    return finish({ ok: false, layer: 'not-file', errMessage: `返回的是 ${contentType}` });
  }

  let blob = null;
  try {
    blob = await response.blob();
  } catch (error) {
    return finish({
      ok: false,
      layer: 'body',
      errName: (error && error.name) || 'Error',
      errMessage: (error && error.message) || String(error)
    });
  }
  if (!blob || blob.size === 0) {
    return finish({ ok: false, layer: 'empty' });
  }
  if (blob.size > kMaxBytes) {
    return finish({
      ok: false,
      layer: 'too-large',
      errMessage: `${(blob.size / 1048576).toFixed(1)}MB 超过 ${kMaxBytes / 1048576}MB 上限`
    });
  }

  const base64 = await blobToBase64(blob);
  return finish({
    ok: true,
    layer: 'ok',
    base64,
    mime: contentType || blob.type || 'application/octet-stream',
    size: blob.size
  });
}

/**
 * CORS 判别器：用 mode:'no-cors' 再请求一次。
 * 页面 fetch 抛 TypeError 时，浏览器不会告诉我们「是 CORS 还是断连」，但 no-cors 的差异是决定性的：
 *   - 解析出 opaque 响应 → 请求到达服务端，只是响应没给 Access-Control-Allow-Origin，页面读不到内容；
 *   - 仍然抛错 → 传输层/服务端就拒绝了，跟 CORS 无关。
 * 拿到响应后立刻 abort，避免把整个对象再下一遍。
 */
async function probeNoCors(url, timeoutMs) {
  const startedAt = Date.now();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = setTimeout(() => {
    try {
      if (controller) {
        controller.abort();
      }
    } catch (error) {
      // 忽略
    }
  }, timeoutMs);
  try {
    const response = await fetch(url, {
      mode: 'no-cors',
      credentials: 'include',
      cache: 'no-store',
      redirect: 'follow',
      signal: controller ? controller.signal : undefined
    });
    return {
      ok: true,
      type: response.type || '',
      status: response.status || 0,
      elapsedMs: Date.now() - startedAt
    };
  } catch (error) {
    return {
      ok: false,
      errName: (error && error.name) || 'Error',
      errMessage: (error && error.message) || String(error),
      elapsedMs: Date.now() - startedAt
    };
  } finally {
    clearTimeout(timer);
    try {
      if (controller) {
        controller.abort();
      }
    } catch (error) {
      // 忽略：只用来中断还没读完的响应体
    }
  }
}

/** 文本/错误页型响应（json / html / xml / text），xlsx 的 openxmlformats 不算 */
function isTextResponseType(contentType) {
  const type = String(contentType || '').toLowerCase().split(';')[0].trim();

  if (!type) {
    return false;
  }
  if (type.indexOf('text/') === 0) {
    return true;
  }
  if (type === 'application/json' || type.indexOf('+json') >= 0) {
    return true;
  }
  if (type === 'application/xml' || type.indexOf('+xml') >= 0) {
    return true;
  }
  return type.indexOf('html') >= 0;
}

function snapshotResponseHeaders(response) {
  const value = (name) => (response.headers.get(name) === null ? '(无)' : response.headers.get(name));
  return {
    contentType: value('content-type'),
    contentLength: value('content-length'),
    contentDisposition: value('content-disposition'),
    setCookie: '不可读（JS 读不到 set-cookie，见 background webRequest）'
  };
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      resolve(dataUrl.substring(dataUrl.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error || new Error('读取文件内容失败'));
    reader.readAsDataURL(blob);
  });
}

function highlightDownloadEntries() {
  const matched = findVisibleDownloadEntries();
  if (matched.length > 0) {
    for (const item of matched) {
      item.node.style.outline = '2px solid #ff4d4f';
      item.node.style.outlineOffset = '1px';
    }
    const labels = matched.map((item) => item.text);
    showToast(`已高亮 ${matched.length} 个下载入口，请点击后在菜单里选择 Excel 格式`);
    return { ok: true, count: matched.length, mode: 'direct', labels: labels.slice(0, 10) };
  }

  // 找不到可见的下载按钮：指引文案按平台取（金山文档 / 腾讯文档 的菜单结构不同）
  const fileButton = findFileButton();
  const platforms = globalThis.DocPlatforms;
  const platform = platforms ? platforms.detect(location.href) : null;
  const guide = (platform && platform.exportGuide) || '点「文件」菜单 → 导出/下载 → 选 Excel 格式';
  if (fileButton) {
    highlightFileButton(fileButton);
    showToast(guide + '。点完导出后本机桥接会自动完成搬运、备份、覆盖和导表，无需再敲命令。');
    return { ok: true, count: 0, mode: 'file-menu', labels: ['文件'], guide };
  }

  showToast('没有找到下载入口，请手动操作：' + guide);
  return {
    ok: false,
    count: 0,
    mode: 'none',
    error: '没有找到「文件」按钮，请手动展开顶部菜单',
    guide
  };
}

function findVisibleDownloadEntries() {
  const keyword = /下载|导出|另存为|保存到本地/;
  const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], [class*="btn"], [class*="button"]'));
  const matched = [];

  for (const node of nodes) {
    const text = String(node.innerText || node.getAttribute('aria-label') || '').trim();
    if (!text || text.length > 12) {
      continue;
    }
    if (!keyword.test(text)) {
      continue;
    }
    if (!isVisible(node)) {
      continue;
    }
    matched.push({ node, text });
  }
  return matched;
}

/** 左上角工具条里的「文件」按钮：优先取靠上、靠左、尺寸最小的那个候选 */
function findFileButton() {
  const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], div, span'));
  const candidates = [];

  for (const node of nodes) {
    const text = String(node.innerText || node.getAttribute('aria-label') || '').trim();
    if (text !== '文件') {
      continue;
    }
    if (!isVisible(node)) {
      continue;
    }
    const rect = node.getBoundingClientRect();
    if (rect.top > 220 || rect.width > 200 || rect.height > 60) {
      continue; // 只认顶部工具条，排除包住整个菜单的容器
    }
    candidates.push({ node, rect });
  }

  if (candidates.length === 0) {
    return null;
  }
  candidates.sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
  return candidates[0].node;
}

function highlightFileButton(node) {
  node.style.outline = '3px solid #ff4d4f';
  node.style.outlineOffset = '2px';
  node.style.boxShadow = '0 0 0 6px rgba(255, 77, 79, 0.25)';

  const rect = node.getBoundingClientRect();
  const hintId = 'doc-downloader-file-hint';
  let hint = document.getElementById(hintId);
  if (!hint) {
    hint = document.createElement('div');
    hint.id = hintId;
    hint.style.position = 'fixed';
    hint.style.zIndex = '2147483647';
    hint.style.padding = '6px 10px';
    hint.style.borderRadius = '4px';
    hint.style.background = '#ff4d4f';
    hint.style.color = '#fff';
    hint.style.fontSize = '12px';
    hint.style.whiteSpace = 'nowrap';
    hint.style.boxShadow = '0 2px 8px rgba(0,0,0,0.25)';
    document.body.appendChild(hint);
  }
  hint.textContent = '点这里 → 导出为 Excel';
  hint.style.display = 'block';
  hint.style.left = Math.max(8, rect.left) + 'px';
  hint.style.top = Math.max(8, rect.bottom + 6) + 'px';
  clearTimeout(highlightFileButton.timer);
  highlightFileButton.timer = setTimeout(() => {
    hint.style.display = 'none';
  }, 15000);
}

function isVisible(node) {
  const rect = node.getBoundingClientRect();
  if (rect.width < 8 || rect.height < 8) {
    return false;
  }
  const style = window.getComputedStyle(node);
  return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity || 1) > 0.1;
}

function showToast(text) {
  const id = 'doc-downloader-toast';
  let toast = document.getElementById(id);
  if (!toast) {
    toast = document.createElement('div');
    toast.id = id;
    toast.style.position = 'fixed';
    toast.style.left = '50%';
    toast.style.bottom = '32px';
    toast.style.transform = 'translateX(-50%)';
    toast.style.zIndex = '2147483647';
    toast.style.maxWidth = '520px';
    toast.style.padding = '10px 16px';
    toast.style.borderRadius = '6px';
    toast.style.background = 'rgba(32, 32, 32, 0.92)';
    toast.style.color = '#fff';
    toast.style.fontSize = '13px';
    toast.style.lineHeight = '1.5';
    toast.style.boxShadow = '0 4px 16px rgba(0,0,0,0.25)';
    document.body.appendChild(toast);
  }
  toast.textContent = text;
  toast.style.display = 'block';
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => {
    toast.style.display = 'none';
  }, 8000);
}
})();
