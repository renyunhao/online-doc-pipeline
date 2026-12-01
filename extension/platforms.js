// 在线文档平台适配表（唯一一处"平台知识"）。
//
// 本扩展对平台的依赖只有三件事：
//   1) content script 注入到哪些域（manifest 的 matches，改平台要同步改）
//   2) 文档标题后面挂的站点后缀，显示前要剥掉（"文本表 - 腾讯文档" → "文本表"）
//   3) 从 URL 里抠文档 id（只用于显示与 A 路径，B 路径完全不需要）
//
// 其余全部与平台无关：导出是页面自己发起的，扩展只看 chrome.downloads 的文件名
// 是否是 文本表*.xlsx。所以新增一个平台 ≈ 往这张表加一项 + 改 manifest 的 matches。
(function () {
  const kPlatforms = [
    {
      id: 'doc',
      name: '金山文档',
      hosts: ['kdocs.cn'],
      titleSuffixes: ['金山文档', 'WPS'],
      docIdPatterns: [
        /\/l\/([A-Za-z0-9_-]{6,})/,
        /\/doc\/([A-Za-z0-9_-]{6,})/,
        /\/c\/([A-Za-z0-9_-]{6,})/
      ],
      // A 路径（拦截下载后重新取字节）只在金山文档上验证过
      supportsIntercept: true,
      // 只用于页面上的操作指引，扩展流程不依赖它（导出始终由用户点页面自己触发）
      exportGuide: '点击左上角「文件」→「下载」→「导出为 Excel」'
    },
    {
      id: 'qqdocs',
      name: '腾讯文档',
      hosts: ['docs.qq.com'],
      titleSuffixes: ['腾讯文档'],
      docIdPatterns: [
        /\/sheet\/([A-Za-z0-9_-]{6,})/,
        /\/doc\/([A-Za-z0-9_-]{6,})/,
        /\/slide\/([A-Za-z0-9_-]{6,})/,
        /\/form\/([A-Za-z0-9_-]{6,})/
      ],
      supportsIntercept: false,
      exportGuide: '点击左上角「文件」→「导出为」→ 选「本地 Excel(.xlsx)」'
    }
  ];

  function hostMatches(host, suffix) {
    const value = String(host || '').toLowerCase();
    const target = String(suffix || '').toLowerCase();
    return value === target || value.endsWith('.' + target);
  }

  function hostOf(url) {
    try {
      return new URL(String(url || '')).hostname;
    } catch (error) {
      return '';
    }
  }

  /** 按 URL（或裸 host）识别平台；识别不出返回 null */
  function detect(urlOrHost) {
    const text = String(urlOrHost || '');
    const host = text.indexOf('://') >= 0 ? hostOf(text) : text;
    if (!host) {
      return null;
    }
    for (const platform of kPlatforms) {
      for (const suffix of platform.hosts) {
        if (hostMatches(host, suffix)) {
          return platform;
        }
      }
    }
    return null;
  }

  function detectByHost(host) {
    return detect(host);
  }

  /** 从 URL 里取文档 id（取不到返回空串） */
  function docId(url, platform) {
    const target = platform || detect(url);
    if (!target) {
      return '';
    }
    const path = (() => {
      try {
        return new URL(String(url || '')).pathname;
      } catch (error) {
        return '';
      }
    })();
    for (const pattern of target.docIdPatterns) {
      const match = path.match(pattern);
      if (match) {
        return match[1];
      }
    }
    return '';
  }

  /** 剥掉标题尾部的站点后缀：「文本表 - 腾讯文档」→「文本表」 */
  function stripTitle(title) {
    let text = String(title || '');
    for (const platform of kPlatforms) {
      for (const suffix of platform.titleSuffixes) {
        const escaped = suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        text = text.replace(new RegExp('\\s*[-－—|_]\\s*' + escaped + '\\s*$'), '');
      }
    }
    return text.trim();
  }

  /** 页面上「文件」菜单的位置差异：doc 在左上角，腾讯文档也在顶部，都是通用的顶部工具条 */
  function supportedNames() {
    return kPlatforms.map((platform) => platform.name);
  }

  globalThis.DocPlatforms = {
    all: kPlatforms,
    detect,
    detectByHost,
    docId,
    stripTitle,
    supportedNames,
    supportsIntercept(url) {
      const platform = detect(url);
      return !!platform && platform.supportsIntercept === true;
    }
  };
})();
