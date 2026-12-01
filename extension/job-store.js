// 待写入文件的 Blob 存储（IndexedDB），background 与 writer.html 共用。
//
// 为什么不用 chrome.storage.session 传文件：
//   - session storage 上限约 10MB，base64 还要再乘 1.37，700KB 的表还行，稍大就爆；
//   - IndexedDB 能直接结构化克隆 Blob，writer 页读出来直接 createWritable().write(blob)，
//     没有 base64 编解码开销，也没有大小上限。
// 降级路径：putJob 失败时 background 仍可按 base64 塞 session storage（见 background.js）。

globalThis.JobStore = (() => {
  const kDbName = 'hg4-doc-jobs';
  const kStoreName = 'jobs';
  const kKey = 'pending';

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
      request.onerror = () => reject(request.error || new Error('打开任务库失败'));
    });
  }

  async function putJob(job) {
    const db = await openDb();
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(kStoreName, 'readwrite');
        tx.objectStore(kStoreName).put(job, kKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('保存待写入文件失败'));
        tx.onabort = () => reject(tx.error || new Error('保存待写入文件被中止'));
      });
    } finally {
      db.close();
    }
  }

  async function getJob() {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(kStoreName, 'readonly');
        const request = tx.objectStore(kStoreName).get(kKey);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error || new Error('读取待写入文件失败'));
      });
    } finally {
      db.close();
    }
  }

  /**
   * 清理待写入文件。
   * @param expectedId 传了 jobId 时先比对：库里已经是另一个 jobId 就保留不动，
   *                   避免「上一个任务写完后把刚进来的新任务 Blob 一起删掉」。
   * @returns {boolean} 是否真的删除了
   */
  async function clearJob(expectedId) {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(kStoreName, 'readwrite');
        const store = tx.objectStore(kStoreName);
        const request = store.get(kKey);
        let deleted = false;
        request.onsuccess = () => {
          const stored = request.result;
          if (expectedId && stored) {
            const storedId = String(stored.id || stored.createdAt || '');
            if (storedId && storedId !== String(expectedId)) {
              return; // 不是这次要删的任务，保留
            }
          }
          if (stored) {
            store.delete(kKey);
            deleted = true;
          }
        };
        tx.oncomplete = () => resolve(deleted);
        tx.onerror = () => reject(tx.error || new Error('清理待写入文件失败'));
        tx.onabort = () => reject(tx.error || new Error('清理待写入文件被中止'));
      });
    } finally {
      db.close();
    }
  }

  /** 打印库/表/key，方便排查「写入侧和读取侧不是同一个库」 */
  function describeTarget() {
    return `${kDbName}/${kStoreName}/${kKey}`;
  }

  return { putJob, getJob, clearJob, describeTarget };
})();
