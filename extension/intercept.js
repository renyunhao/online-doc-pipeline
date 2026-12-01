// 在线文档导出下载的识别与重新抓取（纯函数，便于在 node 里桩测）。
//
// 背景：页面自己的「文件 → 下载 → 导出为 Excel」最终会调 chrome.downloads 能看见的下载项，
// 所以扩展用 downloads.onCreated 拦截，而不是 webRequest：
//   - downloads 权限已经有，零额外授权成本；
//   - MV3 里 webRequest 想「阻断请求」需要 webRequestBlocking，个人扩展基本拿不到。
//
// 拦截后先 chrome.downloads.cancel(id)，然后按顺序取字节：
//   ① 被拦截 tab 的页面上下文（content script fetch，带页面自己的 Referer / Origin / cookie）；
//   ② service worker 的无 referrer fetch（短间隔重试，最多 3 次）。
// 注意：**不要在 SW 里设置 init.referrer** —— 跨源 referrer 会被浏览器按规范直接判网络错误
// （报 TypeError: Failed to fetch），请求根本不会发出去，这是之前「第一次取字节必失败」的原因。
// 两条路径都失败就不能静默：回到默认下载目录，交给本机脚本 -FromDownloads 搬运。

globalThis.DocIntercept = (() => {
  const kDocHostPattern = /(^|\.)doc\.cn$/;
  const kExportHint = /(export|download|convert|excel|xlsx|xls|file)/i;
  // 文档页路径段：分享链接 /l/<id>、/doc/<id>、/file/<id> 等
  const kDocPathHint = /\/(l|doc|docs|file|files|drive|wiki)\//i;
  const kExcelExtPattern = /\.(xlsx|xlsm|xls)$/i;

  function hostOf(url) {
    try {
      return new URL(url).hostname;
    } catch (error) {
      return '';
    }
  }

  function isDocUrl(url) {
    return kDocHostPattern.test(hostOf(url));
  }

  // 平台表由 platforms.js 提供（background 用 importScripts 引入，页面用 content_scripts 注入）。
  // node 桩测时它不存在，这里退化成一份最小副本，保证判据逻辑仍可单测。
  const kFallbackPlatforms = [
    { id: 'doc', name: '金山文档', hosts: ['kdocs.cn'], supportsIntercept: true },
    { id: 'qqdocs', name: '腾讯文档', hosts: ['docs.qq.com'], supportsIntercept: false }
  ];

  function detectDocPlatform(urls) {
    const shared = globalThis.DocPlatforms;
    for (const candidate of urls) {
      const text = String(candidate || '');
      if (!text) {
        continue;
      }
      if (shared && typeof shared.detect === 'function') {
        const platform = shared.detect(text);
        if (platform) {
          return platform;
        }
        continue;
      }
      const host = hostOf(text);
      if (!host) {
        continue;
      }
      for (const platform of kFallbackPlatforms) {
        for (const suffix of platform.hosts) {
          if (host === suffix || host.endsWith('.' + suffix)) {
            return platform;
          }
        }
      }
    }
    return null;
  }

  function isBlobOrDataUrl(url) {
    return /^(blob|data):/i.test(String(url || ''));
  }

  function looksLikeExport(url) {
    try {
      const parsed = new URL(url);
      return kExportHint.test(parsed.pathname + parsed.search);
    } catch (error) {
      return false;
    }
  }

  /**
   * 日志里用的 URL：去掉 query / hash，避免把一次性签名之类的东西写进日志。
   * blob:/data: 没有 origin（new URL('data:...').origin === 'null'），
   * 之前 `origin + pathname` 会拼成 "nulltext/plain;charset=utf-8,doc-downloader%20probe"，
   * 把 mime 和探针内容塞进了 url 字段。这里只输出真实 url 的前缀，不再拼 origin。
   */
  function sanitizeUrl(url) {
    const raw = String(url || '');
    if (/^data:/i.test(raw)) {
      const comma = raw.indexOf(',');
      const head = comma >= 0 ? raw.slice(0, comma) : raw;
      return `${head.slice(0, 48)}…（data URL，长度 ${raw.length}）`;
    }
    if (/^blob:/i.test(raw)) {
      return `${raw.slice(0, 48)}…（blob URL，长度 ${raw.length}）`;
    }
    try {
      const parsed = new URL(raw);
      return parsed.origin + parsed.pathname;
    } catch (error) {
      return raw.slice(0, 120);
    }
  }

  // 扩展自己发起的探针/测试下载：必须彻底排除在 A 路径判据之外，否则会把判据日志刷满
  const kProbeFileNames = ['doc-downloader-probe.txt', 'hg4docprobe.txt', 'doc-write-test.txt'];
  const kProbeContentTokens = ['doc-downloader%20probe', 'doc-downloader probe', 'hg4docprobe', 'doc-write-test.txt'];

  function basename(name) {
    return String(name || '').replace(/^.*[\\/]/, '').trim();
  }

  /**
   * 三重排除：
   *   1) byExtensionId 非空 —— 下载由扩展自己发起（探针、重新下载、data: 直写）；
   *   2) byExtensionId 为空时的兜底 —— initiator 是扩展自身（扩展页/侧边栏发起的下载）；
   *   3) 已知探针文件名 / 探针内容 —— 覆盖 byExtensionId 与 initiator 都拿不到的情况。
   * @returns { hit, via, detail }
   */
  function detectSelfDownload(item, extensionId) {
    const source = item || {};
    const byExtensionId = String(source.byExtensionId || '');
    if (byExtensionId) {
      return { hit: true, via: 'byExtensionId', detail: `byExtensionId=${byExtensionId}` };
    }
    const initiator = String(source.initiator || '');
    if (extensionId && initiator) {
      const ownOrigin = 'chrome-extension://' + extensionId;
      if (initiator.indexOf(ownOrigin) === 0) {
        return { hit: true, via: 'initiator', detail: `byExtensionId=(空)，但 initiator=${initiator} 是扩展自身` };
      }
    }
    const name = basename(source.filename).toLowerCase();
    if (kProbeFileNames.indexOf(name) >= 0) {
      return { hit: true, via: 'probe-filename', detail: `filename=${fieldValue(source.filename)} 是已知探针文件名` };
    }
    const url = String(source.url || '');
    const token = kProbeContentTokens.find((candidate) => url.indexOf(candidate) >= 0);
    if (token) {
      return { hit: true, via: 'probe-content', detail: `url 里含探针内容 ${token}（${sanitizeUrl(url)}）` };
    }
    return { hit: false, via: '', detail: '' };
  }

  /**
   * 只看 Excel 类文件，避免把页面里导出的 PDF / 图片误拦。
   * filename 为空时退回 mime；两者都拿不到就放行（后面还有文档 id 校验兜底）。
   */
  function looksLikeExcel(item) {
    const name = String(item.filename || '').toLowerCase();
    if (name) {
      return /\.(xlsx|xlsm)$/.test(name);
    }
    const mime = String(item.mime || '').toLowerCase();
    if (mime && mime !== 'application/octet-stream') {
      return /(spreadsheet|excel|zip)/.test(mime);
    }
    return true;
  }

  /** 日志里展示字段原值：空/未提供也要区分开，方便对着 DevTools 复核 */
  function fieldValue(value) {
    if (value === undefined) {
      return '(未提供)';
    }
    if (value === null) {
      return '(null)';
    }
    if (String(value) === '') {
      return '(空)';
    }
    return String(value);
  }

  /**
   * 下载项的真实字段（不脱敏、不裁剪，原值）。
   * 只用于本地日志/侧边栏展示：签名 URL 可能带一次性 token，不要贴到公开渠道。
   */
  function describeItem(item) {
    const source = item || {};
    return [
      ['id', fieldValue(source.id)],
      ['url', fieldValue(source.url)],
      ['finalUrl', fieldValue(source.finalUrl)],
      ['referrer', fieldValue(source.referrer)],
      ['filename', fieldValue(source.filename)],
      ['mime', fieldValue(source.mime)],
      ['initiator', fieldValue(source.initiator)],
      ['byExtensionId', fieldValue(source.byExtensionId)],
      ['tabId', fieldValue(source.tabId)],
      ['state', fieldValue(source.state)]
    ];
  }

  /** 用文件头判断取回的内容是不是真的 Excel：xlsx=zip（PK），xls=OLE2（D0 CF 11 E0） */
  async function isExcelBytes(blob) {
    try {
      if (!blob || blob.size < 4) {
        return false;
      }
      const bytes = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
      if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
        return true; // zip 容器：xlsx / xlsm
      }
      if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
        return true; // OLE2 复合文档：老 xls
      }
      return false;
    } catch (error) {
      return false;
    }
  }

  /**
   * chrome.downloads.download 的 filename 只接受「相对默认下载目录的相对路径」：
   * 不能是绝对路径、不能空、不能有 ..、不能以点开头、不能含 Windows 非法字符、不能有尾随空格/点。
   * 所有 downloads.download 调用都必须先过这里，避免各处手拼再踩同一句 "Invalid filename"。
   * 绝对路径 / .. 直接抛错（这类输入不该被"清洗"成另一个文件），其余按 Windows 规则修正。
   */
  function sanitizeDownloadFilename(name) {
    const raw = String(name == null ? '' : name).trim();
    if (!raw) {
      throw new Error('filename 不能为空：请检查配置的文件名');
    }
    if (/^[A-Za-z]:/.test(raw)) {
      throw new Error(`filename 不能是绝对路径（含盘符）：${raw}`);
    }
    if (/^[\\/]/.test(raw)) {
      throw new Error(`filename 必须以相对路径开头，不能以 / 或 \\ 开头：${raw}`);
    }

    const segments = raw.split(/[\\/]+/).filter((segment) => segment.length > 0);
    if (segments.length === 0) {
      throw new Error(`filename 清洗后为空：${raw}`);
    }

    const cleaned = segments.map((segment) => {
      if (segment === '.' || segment === '..') {
        throw new Error(`filename 不能包含 . 或 .. 路径段：${raw}`);
      }
      // Windows 非法字符 -> _
      let part = segment.replace(/[<>:"|?*\u0000-\u001f]/g, '_');
      // 去掉开头的点（Chrome 会拒绝以点开头的文件名）和首尾空白
      part = part.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
      if (!part) {
        throw new Error(`filename 清洗后为空：${raw}`);
      }
      // Windows 保留设备名
      if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(part)) {
        part = '_' + part;
      }
      return part;
    });

    return cleaned.join('/');
  }

  /**
   * A 路径判定：四层「或」关系，任一层命中即拦；全部不命中才放行。
   * 每一层都返回 hit 与「实际值」，放行时也能说清哪几条没命中、各自的值是什么。
   *
   * 层1：url/finalUrl 是 文档站域，且路径/查询串含导出特征
   * 层2：referrer 含配置的文档 id，或含 /l/ /doc/ /file/ 等文档路径段
   * 层3：filename 是 .xlsx/.xls/.xlsm，且 url 指向 文档站域或 blob
   * 层4：配置的文档 id 出现在 url/finalUrl/referrer/filename/initiator 任一字段
   *
   * @returns { ok, reason, layers, fetchable, message }
   *   reason: ok | no-match | blob-url | no-url | disabled | by-extension
   */
  function evaluateIntercept(item, options) {
    const opts = options || {};
    const layers = [];

    if (!item || !String(item.url || '')) {
      return { ok: false, reason: 'no-url', layers, fetchable: false, message: '下载项没有 url' };
    }
    if (opts.interceptDownloads === false) {
      return { ok: false, reason: 'disabled', layers, fetchable: false, message: '设置里关闭了「拦截页面下载并直接写盘」' };
    }
    // 扩展自己发起的下载（探针、data:、失败后的重新下载）必须彻底排除，不进入任何判据计算
    // （避免「判据1 未命中：url 含导出特征=true（nulltext/plain;...）」这种污染日志）。
    const self = detectSelfDownload(item, opts.extensionId);
    if (self.hit) {
      return {
        ok: false,
        reason: self.via === 'byExtensionId' ? 'by-extension' : 'self-download',
        layers,
        fetchable: false,
        selfVia: self.via,
        message: `扩展自身发起的探针/测试/重新下载，跳过 A 路径判据（排除依据：${self.via}，${self.detail}）`
      };
    }

    // data: URL 无法在浏览器外重放成文件名/来源，且探针就是 data:，同样直接跳过
    if (/^data:/i.test(String(item.url || ''))) {
      return {
        ok: false,
        reason: 'data-url',
        layers,
        fetchable: false,
        message: `下载项是 data: URL，跳过 A 路径判据（${sanitizeUrl(item.url)}）`
      };
    }

    const docId = String(opts.docId || '');
    const url = String(item.url || '');
    const finalUrl = String(item.finalUrl || '');
    const referrer = String(item.referrer || '');
    const filename = String(item.filename || '');
    const initiator = String(item.initiator || '');
    const allText = [url, finalUrl, referrer, filename, initiator].join('\n');

    // 平台护栏：A 路径（拦截后重新取字节）只在金山文档上验证过。
    // 其它在线文档（腾讯文档等）一律走 B 路径 —— 放行原始下载，后面照样能触发本机管线。
    const docPlatform = detectDocPlatform([referrer, url, finalUrl]);
    if (docPlatform && docPlatform.supportsIntercept !== true) {
      layers.push({
        id: 0,
        name: '文档平台',
        hit: false,
        detail: `${docPlatform.name}：A 路径未适配该平台，直接放行原始下载（B 路径）`
      });
      return {
        ok: false,
        reason: 'platform-not-intercepted',
        layers,
        fetchable: false,
        message: `${docPlatform.name} 暂不支持 A 路径，已按 B 路径放行原始下载`
      };
    }

    // 层1：文档站域 + 导出特征
    const urlHost = hostOf(url);
    const finalHost = hostOf(finalUrl);
    const docHost = [urlHost, finalHost].find((host) => host && kDocHostPattern.test(host)) || '';
    const urlExport = looksLikeExport(url);
    const finalExport = looksLikeExport(finalUrl);
    const exportHit = !!docHost && (urlExport || finalExport);
    layers.push({
      id: 1,
      name: '在线文档导出 URL 形态',
      hit: exportHit,
      detail: `host=${fieldValue(urlHost)} / finalHost=${fieldValue(finalHost)}；` +
        `url 含导出特征=${urlExport}${urlExport ? '（' + sanitizeUrl(url) + '）' : ''}；` +
        `finalUrl 含导出特征=${finalExport}${finalExport ? '（' + sanitizeUrl(finalUrl) + '）' : ''}`
    });

    // 层2：referrer 对文档
    const refHost = hostOf(referrer);
    const refHasDocId = !!docId && referrer.indexOf(docId) >= 0;
    // 只有 referrer 本身是 文档站域时才看 /l/ /doc/ /file/，避免别的站点路径误伤
    const refHasDocPath = !!referrer && kDocHostPattern.test(refHost) && kDocPathHint.test(referrer);
    const referrerHit = refHasDocId || refHasDocPath;
    layers.push({
      id: 2,
      name: 'referrer 指向目标文档',
      hit: referrerHit,
      detail: `referrer=${fieldValue(item.referrer)}；referrer host=${fieldValue(refHost)}；` +
        `含 docId(${fieldValue(docId)})=${refHasDocId}；含文档路径段=${refHasDocPath}`
    });

    // 层3：文件名是 Excel，且 url 在 文档站域或 blob
    const extHit = kExcelExtPattern.test(filename);
    const urlDocOrBlob = !!docHost || isBlobOrDataUrl(url);
    const filenameHit = extHit && urlDocOrBlob;
    layers.push({
      id: 3,
      name: 'Excel 文件名 + doc/blob URL',
      hit: filenameHit,
      detail: `filename=${fieldValue(item.filename)}；扩展名命中=${extHit}；url 是 doc=${!!docHost}；url 是 blob/data=${isBlobOrDataUrl(url)}`
    });

    // 层4：文档 id 出现在任一字段
    const docIdHit = !!docId && allText.indexOf(docId) >= 0;
    const docIdFields = [];
    if (docIdHit) {
      if (url.indexOf(docId) >= 0) docIdFields.push('url');
      if (finalUrl.indexOf(docId) >= 0) docIdFields.push('finalUrl');
      if (referrer.indexOf(docId) >= 0) docIdFields.push('referrer');
      if (filename.indexOf(docId) >= 0) docIdFields.push('filename');
      if (initiator.indexOf(docId) >= 0) docIdFields.push('initiator');
    }
    layers.push({
      id: 4,
      name: '文档 id 出现在任一字段',
      hit: docIdHit,
      detail: `docId=${fieldValue(docId)}；出现字段=${docIdHit ? docIdFields.join(' / ') : '无'}`
    });

    const hits = layers.filter((layer) => layer.hit).map((layer) => layer.id);
    if (hits.length === 0) {
      return {
        ok: false,
        reason: 'no-match',
        layers,
        fetchable: false,
        message: `四条判据均未命中，已放行到默认下载目录：${layers.map((layer) => `判据${layer.id}=未命中`).join('，')}`
      };
    }

    // 命中但 URL 是 blob:/data:：service worker 取不到字节，只能放行，交给 B 路径
    if (isBlobOrDataUrl(url)) {
      return {
        ok: false,
        reason: 'blob-url',
        layers,
        fetchable: false,
        message: `判据 ${hits.join(' / ')} 命中，但 url 是 ${String(url).slice(0, 8)}…（blob/data），service worker 取不到字节；已放行到默认下载目录`
      };
    }

    return {
      ok: true,
      reason: 'ok',
      layers,
      fetchable: true,
      hits,
      message: `判据 ${hits.join(' / ')} 命中`
    };
  }

  /** 兼容旧调用：只关心是否拦 + 原因 + 逐层结果 */
  function shouldIntercept(item, options) {
    return evaluateIntercept(item, options);
  }

  function describeError(error) {
    if (!error) {
      return '未知错误';
    }
    if (error.name && error.message) {
      return error.name + ': ' + error.message;
    }
    return error.message || String(error);
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // 短间隔重试：不是「加长等待」，而是把「对象刚生成 / 边缘节点抖动」这种瞬时失败吃掉。
  // 总等待 2 秒封顶（0 + 600 + 1400），第 3 次仍失败就退回 B 路径，不做无限重试。
  const kFetchDelays = [0, 600, 1400];
  // 每次 fetch 的硬超时（毫秒）。用途是区分「我们自己的 AbortController 掐断」和
  // 「服务端/连接层自己断开」：前者 abortTriggered=true，后者 false。
  // 真实环境的失败是每次恰好 ~10 秒后 ERR_CONNECTION_CLOSED，10 < 15，
  // 这条超时不会掩盖外部断连，只会兜住「永远不返回」的请求。
  const kFetchTimeoutMs = 15000;
  // 只重试这些状态码：404/409 可能是对象还在生成；429/5xx 是限流或边缘节点错误。
  // 401/403 不重试（签名/权限问题，重试只会更慢），直接退回 B 路径。
  const kRetryableStatuses = [404, 408, 409, 425, 429, 500, 502, 503, 504];

  function isRetryableStatus(status) {
    return kRetryableStatuses.indexOf(Number(status)) >= 0;
  }

  function isTextContentType(contentType) {
    // 注意：xlsx 的 mime 是 application/vnd.openxmlformats-officedocument.spreadsheetml.sheet，
    // 里面含 "xml" 字样，不能用 indexOf('xml') 判断，否则正常的 xlsx 会被误判成文本。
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

  /** 响应头快照：set-cookie 是浏览器禁止 JS 读取的 forbidden header，只能如实写「不可读」；
   *  真正的 set-cookie 由 background 的 webRequest.onHeadersReceived 观察补上。 */
  function snapshotHeaders(response) {
    const get = (name) => (response && response.headers && response.headers.get ? response.headers.get(name) : null);
    return {
      contentType: get('content-type') === null ? '(无)' : get('content-type'),
      contentLength: get('content-length') === null ? '(无)' : get('content-length'),
      contentDisposition: get('content-disposition') === null ? '(无)' : get('content-disposition'),
      setCookie: '不可读（JS 读不到 set-cookie，见 net 事件）'
    };
  }

  function describeHeaders(headers) {
    if (!headers) {
      return 'headers=(没有拿到响应，无响应头)';
    }
    return `content-type=${headers.contentType}，content-length=${headers.contentLength}，` +
      `content-disposition=${headers.contentDisposition}，set-cookie=${headers.setCookie}`;
  }

  function describeRequest(request) {
    if (!request) {
      return '';
    }
    return `request{credentials=${request.credentials}，mode=${request.mode}，cache=${request.cache}，` +
      `redirect=${request.redirect}，referrer=${request.referrer}}`;
  }

  function kindLabel(kind) {
    if (kind === 'ok') {
      return '成功';
    }
    if (kind === 'network') {
      return '网络层失败（fetch 抛了异常，没有 HTTP 状态码）';
    }
    if (kind === 'http') {
      return 'HTTP 层失败（有状态码）';
    }
    if (kind === 'not-file') {
      return 'HTTP 层内容不合格（有状态码，但不是二进制文件）';
    }
    if (kind === 'empty') {
      return 'HTTP 层内容不合格（有状态码，但文件为空）';
    }
    if (kind === 'body') {
      return '读取响应体失败（已拿到状态码）';
    }
    return String(kind || '未知');
  }

  /** 每次尝试一行，字段齐全：网络层/HTTP 层、err、status、响应头、请求模式、最终 URL、net 事件 */
  function describeAttempts(attempts) {
    return (attempts || []).map((attempt) => {
      const pathLabel = attempt.path === 'page'
        ? `page${attempt.frameId !== undefined && attempt.frameId !== null ? `(frameId=${attempt.frameId})` : ''}`
        : (attempt.path || 'service-worker');
      const parts = [
        `[${pathLabel}] 第${attempt.n}次 · ${kindLabel(attempt.layer)} · ${attempt.elapsedMs}ms`
      ];
      if (attempt.errName) {
        parts.push(`err=${attempt.errName}: ${attempt.errMessage || ''}`);
      }
      if (attempt.status) {
        parts.push(`status=${attempt.status} ${attempt.statusText || ''}`.trim());
      }
      parts.push(describeHeaders(attempt.headers));
      if (attempt.request) {
        parts.push(describeRequest(attempt.request));
      }
      if (attempt.responseUrl) {
        parts.push(`finalUrl=${attempt.responseUrl} redirected=${attempt.redirected} type=${attempt.responseType || '(空)'}`);
      }
      if (attempt.pageUrl) {
        parts.push(`pageUrl=${attempt.pageUrl}`);
      }
      if (attempt.note) {
        parts.push(`note=${attempt.note}`);
      }
      // 显式写出「是不是我们自己的超时」，避免以后还要从 note 里找结论
      if (attempt.abortTriggered !== undefined) {
        parts.push(`abortTriggered=${attempt.abortTriggered ? 'true（扩展超时）' : 'false（外部断连）'}`);
      }
      if (attempt.corsProbe) {
        parts.push('corsProbe=' + describeCorsProbe(attempt.corsProbe));
      }
      if (attempt.netEvents && attempt.netEvents.length > 0) {
        parts.push('net=' + attempt.netEvents.join(' | '));
      }
      if (!attempt.netEvents || attempt.netEvents.length === 0) {
        parts.push('net=(没有匹配的 webRequest 事件)');
      }
      return parts.join(' · ');
    }).join('\n');
  }

  /** CORS 判别器的结果：no-cors 能解析出 opaque → 传输可达、失败原因是 CORS；也抛错 → 传输层都不通 */
  function describeCorsProbe(probe) {
    if (!probe) {
      return '(未执行)';
    }
    if (probe.ok) {
      return `opaque 响应（type=${probe.type || 'opaque'}，status=${probe.status || 0}，${probe.elapsedMs}ms）` +
        ' → 传输可达，页面路径失败原因是 CORS（响应没给 Access-Control-Allow-Origin）';
    }
    return `也抛异常（${probe.errName || 'Error'}: ${probe.errMessage || ''}，${probe.elapsedMs}ms）` +
      ' → 不是 CORS 读取限制，是传输层/服务端拒绝';
  }

  /**
   * 按下载项的 URL 重新取字节（只负责 service worker 侧）。
   *
   * 关键修正：**不再设置 init.referrer**。在 service worker 里把 referrer 设成一个跨源页面 URL，
   * 浏览器会按规范直接判网络错误（TypeError: Failed to fetch），请求根本不会发出去。
   * 需要页面 referrer / 页面 cookie 场景由 background 先用 content script 在页面上下文里取
   * （见 background.js 的 fetchBytes），这里只做无 referrer 的纯 fetch + 短间隔重试。
   *
   * @param options.fetch   注入用（自测时传假 fetch）
   * @param options.delays  重试间隔（默认 [0, 600, 1400]，总等待 2 秒）
   * @returns { ok, kind, attempts[], elapsedMs, status?, statusText?, headers?, blob?, mime?, size?, message }
   *   kind: ok | network | http | not-file | empty | body
   */
  async function fetchFile(url, options) {
    const opts = options || {};
    const fetchImpl = opts.fetch || fetch;
    const delays = Array.isArray(opts.delays) ? opts.delays : kFetchDelays;
    const attempts = [];
    const startedAll = Date.now();
    let success = null;
    let last = null;

    for (let index = 0; index < delays.length; index++) {
      if (index > 0 && delays[index] > 0) {
        await sleep(delays[index]);
      }
      const startedAt = Date.now();
      const timeoutMs = Number(opts.timeoutMs) || kFetchTimeoutMs;
      const request = {
        credentials: 'include',
        mode: 'cors（默认，未显式设置）',
        cache: 'no-store',
        redirect: 'follow',
        referrer: '不设置（SW 发不了页面 referrer；跨源 referrer 会被浏览器直接判网络错误）',
        timeoutMs: `${timeoutMs}（扩展自己的 AbortController 上限，超时会记 abortTriggered=true）`
      };
      const attempt = {
        n: index + 1,
        path: opts.path || 'service-worker',
        layer: '',
        startedAt,
        elapsedMs: 0,
        timeoutMs,
        abortTriggered: false,
        request
      };

      // 关键：加一个显式超时。这样「请求一直挂着」和「服务端/连接层自己断开」能分开：
      // 日志里如果 elapsed≈10s 但 abortTriggered=false，说明不是我们掐的，是外部关连接。
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      let timer = null;
      if (controller) {
        timer = setTimeout(() => {
          attempt.abortTriggered = true;
          try {
            controller.abort();
          } catch (error) {
            // abort 失败不影响记录
          }
        }, timeoutMs);
      }

      let response = null;
      try {
        response = await fetchImpl(url, {
          credentials: 'include',
          cache: 'no-store',
          redirect: 'follow',
          signal: controller ? controller.signal : undefined
        });
      } catch (error) {
        attempt.layer = 'network';
        attempt.errName = (error && error.name) || 'Error';
        attempt.errMessage = (error && error.message) || String(error);
        attempt.elapsedMs = Date.now() - startedAt;
        attempt.note = attempt.abortTriggered
          ? `本次失败是扩展自己的 ${timeoutMs}ms 超时（AbortController 已触发）`
          : `不是扩展超时（${timeoutMs}ms 未到，AbortController 未触发）；断开来自连接层/服务端`;
        attempts.push(attempt);
        last = attempt;
        continue;
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }

      attempt.status = response.status;
      attempt.statusText = response.statusText || '';
      attempt.responseUrl = response.url || '';
      attempt.redirected = !!response.redirected;
      attempt.responseType = response.type || '';
      attempt.headers = snapshotHeaders(response);

      if (!response.ok) {
        attempt.layer = 'http';
        attempt.elapsedMs = Date.now() - startedAt;
        attempts.push(attempt);
        last = attempt;
        if (!isRetryableStatus(response.status)) {
          break;
        }
        continue;
      }

      const contentType = attempt.headers.contentType === '(无)' ? '' : String(attempt.headers.contentType);
      if (isTextContentType(contentType)) {
        attempt.layer = 'not-file';
        attempt.elapsedMs = Date.now() - startedAt;
        attempts.push(attempt);
        last = attempt;
        break;
      }

      let blob = null;
      try {
        blob = await response.blob();
      } catch (error) {
        attempt.layer = 'body';
        attempt.errName = (error && error.name) || 'Error';
        attempt.errMessage = (error && error.message) || String(error);
        attempt.elapsedMs = Date.now() - startedAt;
        attempts.push(attempt);
        last = attempt;
        break;
      }

      if (!blob || blob.size === 0) {
        attempt.layer = 'empty';
        attempt.elapsedMs = Date.now() - startedAt;
        attempts.push(attempt);
        last = attempt;
        break;
      }

      attempt.layer = 'ok';
      attempt.size = blob.size;
      attempt.elapsedMs = Date.now() - startedAt;
      attempts.push(attempt);
      success = {
        blob,
        mime: contentType || blob.type || 'application/octet-stream',
        size: blob.size,
        status: response.status,
        statusText: attempt.statusText
      };
      break;
    }

    const elapsedMs = Date.now() - startedAll;
    if (success) {
      return Object.assign({
        ok: true,
        kind: 'ok',
        attempts,
        elapsedMs,
        headers: last ? last.headers : null
      }, success);
    }

    const terminal = last || {
      layer: 'network',
      errName: 'Error',
      errMessage: '没有发起任何请求',
      elapsedMs: 0,
      n: 0
    };
    return {
      ok: false,
      kind: terminal.layer,
      attempts: attempts.length > 0 ? attempts : [terminal],
      elapsedMs,
      status: terminal.status || 0,
      statusText: terminal.statusText || '',
      headers: terminal.headers || null,
      errName: terminal.errName || '',
      errMessage: terminal.errMessage || '',
      message: `重新取字节失败（${kindLabel(terminal.layer)}，共 ${attempts.length} 次尝试，耗时 ${elapsedMs}ms）`
    };
  }

  return {
    hostOf,
    isDocUrl,
    isBlobOrDataUrl,
    looksLikeExport,
    looksLikeExcel,
    describeItem,
    describeAttempts,
    describeHeaders,
    describeRequest,
    describeCorsProbe,
    kindLabel,
    isExcelBytes,
    sanitizeUrl,
    sanitizeDownloadFilename,
    detectSelfDownload,
    evaluateIntercept,
    shouldIntercept,
    fetchFile,
    describeError
  };
})();
