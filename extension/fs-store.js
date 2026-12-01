// 保存目录句柄的持久化 + 权限检查（File System Access API）。
//
// 这是 douyin-downloader 的做法（douyin-dl.user.js L2019-L2050 用 IndexedDB 存 handle，
// L2137/L2153 用 showDirectoryPicker 让用户选目录，L5127 用 createWritable 直接写盘）。
// FileSystemDirectoryHandle 支持结构化克隆，可以直接存进 IndexedDB。
//
// 权限部分的重要约束（实测踩过）：
// Chrome 没有实现 FileSystemHandle.requestPermission()（未标准化草案），调用会直接
// 抛 "requestPermission is not a function"。所以这里：
//   1. 只用 queryPermission()（且必须先 typeof === 'function'）；
//   2. 状态是 prompt/denied 时，靠「重新选一次目录」拿新句柄（showDirectoryPicker + startIn）；
//   3. queryPermission 不存在时，用 createWritable() 真实探测，NotAllowedError 也引导重新选目录。
// 全扩展只有本文件的 ensureWritable() / requestDirectory() 碰这两个 API，别处不要再写一套。
//
// 约定：本文件只被扩展页面（options.html / writer.html / sidepanel.html）加载，
// 不加载进 service worker —— showDirectoryPicker 需要页面和用户点击。

globalThis.FsStore = (() => {
  const kDbName = 'hg4-doc-downloader';
  const kStoreName = 'handles';
  const kKey = 'saveDir';
  const kPickerId = 'hg4-doc-save-dir';
  const kProbeName = '.hg4-write-probe.tmp';

  function openDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(kDbName, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(kStoreName)) {
          db.createObjectStore(kStoreName);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('打开目录记录失败'));
    });
  }

  async function getHandle() {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(kStoreName, 'readonly');
        const request = tx.objectStore(kStoreName).get(kKey);
        request.onsuccess = () => {
          // 存的是 { handle, savedAt }，这里只返回句柄本身
          const record = request.result;
          resolve(record ? record.handle || record : null);
        };
        request.onerror = () => reject(request.error || new Error('读取目录记录失败'));
      });
    } finally {
      db.close();
    }
  }

  async function setHandle(handle) {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(kStoreName, 'readwrite');
        tx.objectStore(kStoreName).put({ handle, savedAt: Date.now() }, kKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('保存目录记录失败'));
      });
    } finally {
      db.close();
    }
  }

  async function clearHandle() {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(kStoreName, 'readwrite');
        tx.objectStore(kStoreName).delete(kKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('清除目录记录失败'));
      });
    } finally {
      db.close();
    }
  }

  function browserVersion() {
    try {
      const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
      const chrome = /Chrome\/([\d.]+)/.exec(ua);
      if (chrome) {
        return 'Chrome ' + chrome[1];
      }
      return ua || 'unknown';
    } catch (error) {
      return 'unknown';
    }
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

  /**
   * 用真实写入探测目录是否可写。
   * 用于 queryPermission 不存在，或 queryPermission 说 prompt 但实际可能可写的版本。
   */
  async function probeWritable(handle) {
    try {
      const fileHandle = await handle.getFileHandle(kProbeName, { create: true });
      const writable = await fileHandle.createWritable();
      try {
        await writable.write(new Blob(['hg4'], { type: 'text/plain' }));
        await writable.close();
      } catch (error) {
        try {
          await writable.abort();
        } catch (ignored) {
          // 中止失败不影响错误上抛
        }
        throw error;
      }
      try {
        await handle.removeEntry(kProbeName);
      } catch (ignored) {
        // 探测文件删不掉不影响结论
      }
      return {
        ok: true,
        state: 'granted',
        reason: 'ok',
        via: 'createWritable',
        message: `写入权限可用（${browserVersion()}）`
      };
    } catch (error) {
      if (error && error.name === 'NotAllowedError') {
        return {
          ok: false,
          state: 'prompt',
          reason: 'not-allowed',
          error,
          message: `目录写入未被允许（${browserVersion()}）：请点「重新授权」重新选择一次目录`
        };
      }
      return {
        ok: false,
        state: 'unknown',
        reason: 'write-error',
        error,
        message: `写入探测失败（${browserVersion()}，步骤：createWritable）：${describeError(error)}`
      };
    }
  }

  /**
   * 唯一的权限入口。绝不调用 requestPermission。
   *
   * @param handle 目录句柄
   * @param options { probe: false } 只查状态、不做真实写入探测（用于 UI 显示）
   * @returns { ok, state, reason, message, via?, handle?, error? }
   *   state: granted | prompt | denied | missing | unknown
   *   reason: ok | no-handle | prompt | denied | no-query-api | not-allowed |
   *           query-error | write-error | picker-error | cancelled | no-picker
   */
  async function ensureWritable(handle, options) {
    const probe = !(options && options.probe === false);

    if (!handle) {
      return {
        ok: false,
        state: 'missing',
        reason: 'no-handle',
        message: `还没有选择保存目录（${browserVersion()}）`
      };
    }

    if (typeof handle.queryPermission === 'function') {
      let state = 'unknown';
      try {
        state = await handle.queryPermission({ mode: 'readwrite' });
      } catch (error) {
        return {
          ok: false,
          state: 'unknown',
          reason: 'query-error',
          error,
          message: `queryPermission 调用失败（${browserVersion()}）：${describeError(error)}`
        };
      }

      if (state === 'granted') {
        return { ok: true, state: 'granted', reason: 'ok', via: 'queryPermission' };
      }

      if (state === 'denied') {
        return {
          ok: false,
          state: 'denied',
          reason: 'denied',
          message: `目录写入权限被拒绝（${browserVersion()}）：请点「重新授权」重新选择一次目录`
        };
      }

      // prompt：Chrome 没有 requestPermission，只能靠重新选目录
      if (!probe) {
        return {
          ok: false,
          state: 'prompt',
          reason: 'prompt',
          message: `目录需要重新授权（${browserVersion()}）：请点「重新授权」重新选择一次目录`
        };
      }

      const probed = await probeWritable(handle);
      if (!probed.ok && probed.reason === 'not-allowed') {
        probed.message = `queryPermission 返回 prompt，且真实写入被拒（${browserVersion()}）：请点「重新授权」重新选择一次目录`;
      }
      return probed;
    }

    // 没有 queryPermission（老版本/非 Chrome）：只能靠真实写入探测
    if (!probe) {
      return {
        ok: false,
        state: 'unknown',
        reason: 'no-query-api',
        message: `当前浏览器没有 queryPermission（${browserVersion()}），将在写入时验证权限`
      };
    }
    return await probeWritable(handle);
  }

  function canPick() {
    return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
  }

  /**
   * 让用户重新选一次目录并覆盖 IndexedDB 里的旧句柄。
   * 必须在按钮的点击处理里调用（showDirectoryPicker 需要用户激活）。
   *
   * @param currentHandle 旧句柄，作为 startIn；startIn 不被支持时自动去掉重试一次
   * @returns { ok, handle?, reason, message }
   */
  async function requestDirectory(currentHandle) {
    if (!canPick()) {
      return {
        ok: false,
        reason: 'no-picker',
        message: `当前环境不支持 showDirectoryPicker（${browserVersion()}，需要 Chrome/Edge 86+，且必须在点击按钮时调用）`
      };
    }

    const pick = async (withStartIn) => {
      const options = { id: kPickerId, mode: 'readwrite' };
      if (withStartIn && currentHandle) {
        options.startIn = currentHandle;
      }
      return await window.showDirectoryPicker(options);
    };

    let handle = null;
    try {
      handle = await pick(true);
    } catch (error) {
      if (error && error.name === 'AbortError') {
        return { ok: false, reason: 'cancelled', message: '已取消目录选择' };
      }
      if (currentHandle) {
        // 老版本不支持 startIn 时，去掉参数重试一次
        try {
          handle = await pick(false);
        } catch (retryError) {
          if (retryError && retryError.name === 'AbortError') {
            return { ok: false, reason: 'cancelled', message: '已取消目录选择' };
          }
          return {
            ok: false,
            reason: 'picker-error',
            error: retryError,
            message: `打开目录选择器失败（${browserVersion()}，步骤：showDirectoryPicker）：${describeError(retryError)}`
          };
        }
      } else {
        return {
          ok: false,
          reason: 'picker-error',
          error,
          message: `打开目录选择器失败（${browserVersion()}，步骤：showDirectoryPicker）：${describeError(error)}`
        };
      }
    }

    if (!handle) {
      return { ok: false, reason: 'cancelled', message: '已取消目录选择' };
    }

    await setHandle(handle);
    return {
      ok: true,
      handle,
      reason: 'ok',
      message: `已选择目录：${handle.name}（${browserVersion()}）`
    };
  }

  /** 按相对路径（可含子目录）写入文件；返回最终文件名 */
  async function writeFile(dirHandle, relativePath, blob) {
    const parts = String(relativePath).split('/').filter(Boolean);
    if (parts.length === 0) {
      throw new Error('文件名为空');
    }
    let dir = dirHandle;
    for (let i = 0; i < parts.length - 1; i++) {
      dir = await dir.getDirectoryHandle(parts[i], { create: true });
    }
    const name = parts[parts.length - 1];
    const fileHandle = await dir.getFileHandle(name, { create: true });
    const writable = await fileHandle.createWritable();
    try {
      await writable.write(blob);
      await writable.close();
    } catch (error) {
      try {
        await writable.abort();
      } catch (ignored) {
        // 中止失败不影响错误上抛
      }
      throw error;
    }
    return name;
  }

  return {
    getHandle,
    setHandle,
    clearHandle,
    ensureWritable,
    requestDirectory,
    canPick,
    writeFile,
    browserVersion,
    describeError
  };
})();
