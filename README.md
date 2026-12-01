# 在线文档生产线

**在线文档生产线**是一个浏览器扩展 + 本机桥接工具。你在金山文档或腾讯文档里点一次「导出为 Excel」，下载完成后，扩展会按你为这份文档选定的管线，自动执行对应的本机脚本。

扩展本身只提供通用能力：识别下载、按管线声明的规则收下文件、执行脚本、记录结果。它不关心脚本具体做什么。备份、覆盖、Unity 导表、失败回滚这些业务，都在内置的 `texttable` 管线里；你也可以按同样规范把自己的脚本放进 `pipelines\` 下的目录。

每个在线文档可以单独选择要执行的管线，全局设置与文档级选择互不干扰。

---

## 它能做什么

- 支持 **金山文档**（`kdocs.cn`）和 **腾讯文档**（`docs.qq.com`）。
- 下载完成后自动触发本机管线，不需要常驻监听进程，也不需要每次手动敲命令。
- 管线按文档独立选择；保存目录、下载目录、A 路径开关等是全局设置。
- 侧边栏顶部显示当前文档、当前管线和生产线状态；调试输出统一进日志区。
- 一键体检检查浏览器注册、扩展 ID、脚本、下载目录残留等，失败项直接给修法。

---

## 安装

### 1. 安装本机桥接

双击：

```
local\Install-NativeHost.cmd
```

它会在当前用户下注册 Chrome / Edge / Chromium 的 Native Messaging host，并生成宿主清单。
不需要管理员权限。装完后**完全退出并重启浏览器**——浏览器只在启动时读注册表。

如需检查或卸载：

```powershell
powershell -ExecutionPolicy Bypass -File .\local\Install-NativeHost.ps1 -Check
powershell -ExecutionPolicy Bypass -File .\local\Install-NativeHost.ps1 -Uninstall
```

### 2. 加载扩展

Chrome / Edge 打开 `chrome://extensions`（或 `edge://extensions`），开启「开发者模式」，点「加载已解压的扩展程序」，选择：

```
extension\
```

扩展 ID 固定为 `jnfcbiapoinbmdlmpnamlbbnjpgpbaec`（manifest 里固定了 `key`），宿主只放行这个 ID。

### 3. 确认连通

点扩展图标 → 侧边栏右上角「检测本机桥接」，出现 `protocol=1` 即表示桥接可用。
也可以跑一键体检：

```powershell
powershell -ExecutionPolicy Bypass -File .\local\Test-DocPipeline.ps1
```

---

## 日常使用

1. 打开金山文档或腾讯文档里的表格页。
2. 打开侧边栏，确认顶部「当前文档」识别正确。
3. 在「下载后执行」下拉里选一个管线。选择会按这个文档单独保存。
4. 在页面里点「文件 → 下载 / 导出为 → Excel」，等下载完成。
5. 侧边栏「生产线状态」显示结果；详情看下方日志区。

默认走 **B 路径**：不拦截页面自己的下载，文件落到浏览器默认下载目录后，由本机桥接搬到暂存目录再执行管线。最稳。

如果需要，可以在「调试与配置」里改用 A 路径（拦截下载后由扩展重新取字节）。A 路径只在金山文档验证过，腾讯文档会自动放行原始下载。

---

## 管线

管线就是 `pipelines\` 下的一个子目录：

```
pipelines\
  texttable\              # 内置管线：文本表 → Unity 导表
    pipeline.json           # 管线声明（含重试与自检入口）
    config.example.json   # 本机配置模板
    config.local.json     # 你自己的本机配置（不进 git）
    run.ps1               # 入口
    Watch-DocPipeline.ps1 # 该管线的业务脚本
    check-ready.ps1       # 重试前问"就绪了吗"
    check.ps1             # 体检时跑的业务自检
```

`texttable` 的 `unityProjectDir`、`targetDir` 都在它自己的 `config.local.json` 里，扩展和宿主不知道这些路径。
新管线不需要这些字段；它自己决定脚本干什么。

一个最小示例：

```json
{
  "name": "我的处理脚本",
  "description": "下载完成后做点什么",
  "accept": ["*.xlsx"],
  "entry": "run.ps1",
  "runtime": "powershell",
  "timeoutSeconds": 600
}
```

脚本通过环境变量拿到本次文件：`DOC_FILE`（暂存后的绝对路径）、`DOC_FILE_NAME`、`DOC_DOWNLOAD_DIR`、`DOC_REQUEST_ID`、`DOC_PIPELINE_DIR`、`DOC_PIPELINE_ROOT`、`DOC_LOG_DIR`、`DOC_RESULT_FILE`。
退出码：`0` 成功、`3` 暂缓后重试、其它为失败。

管线若要自定义重试，在 `pipeline.json` 里声明：

```json
"retry": {
  "onExitCode": 3,
  "maxAttempts": 480,
  "intervalSeconds": 15,
  "readyCheck": "check-ready.ps1"
}
```

`readyCheck` 退出码 0 表示"可以重试"，非 0 表示"继续等"。host/worker 不关心它检查的是什么。
管线还可声明 `"checkEntry": "check.ps1"`，一键体检会执行它并把 JSON 检查行合并进总报告。

完整字段和环境说明见 [`pipelines/README.md`](pipelines/README.md)。

> 入口脚本如果是 `.ps1` 且含中文，必须存成 **UTF-8 with BOM**，否则 PowerShell 5.1 会按 GBK 读成乱码。
> 管线就是本机可执行脚本，只放你自己信任的内容。

---

## 目录结构

```
extension\             浏览器扩展（MV3）
local\                 安装脚本、体检脚本、主管线脚本
local\native-host\     本机宿主、队列 worker、管线校验模块
pipelines\               下载后执行的管线
logs\                  运行日志（自动生成）
backups\               备份与归档（自动生成）
bridge\                编辑器内桥接的心跳目录（自动生成）
state.json             最近一次运行状态（自动生成）
```

代码和配置里没有硬编码绝对路径：根目录由本机宿主上报，PowerShell 脚本用 `$PSScriptRoot` 推导。
因此整个仓库可以放在任意目录；移动目录后重新运行一次安装脚本并重启浏览器即可。

---

## 常见问题

**浏览器报 `Specified native messaging host not found`**
重新运行安装脚本，然后**完全退出**浏览器再打开。只关窗口不够。

**侧边栏提示里还显示旧路径**
点「检测本机桥接」刷新。根目录以宿主当前返回值为准，旧缓存会自动清掉。

**下载完了但没触发**
看侧边栏「最近一次下载项」的文件名是否被当前管线的 `accept` 接受，再点「一键体检」。

**腾讯文档导出后没走 A 路径**
这是设计如此：A 路径目前只对金山文档开放，腾讯文档一律走更稳的 B 路径。

**导表时目标程序正开着**
管线返回 `3` 时会暂缓：内置管线等编辑器关闭后自动补跑，其它管线按固定间隔重试几次。

---

## 卸载

```powershell
powershell -ExecutionPolicy Bypass -File .\local\Install-NativeHost.ps1 -Uninstall
```

然后在浏览器扩展页移除这个扩展。脚本、管线和日志都保留，不会自动删除。

---

## 许可证

本项目采用 **GNU Affero General Public License v3.0（AGPL-3.0）**，完整条款见仓库根目录的 [`LICENSE`](LICENSE)。

AGPL 的特点是：即使你把修改后的程序部署到服务器上供别人使用，也需要向使用者提供对应源码。
本项目是浏览器扩展 + 本机桥接，不通过服务器向用户提供服务；但你修改后分发时，仍须按 AGPL 开源并保留署名。
具体权利义务以 `LICENSE` 原文为准。
