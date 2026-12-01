# pipelines —— 下载后要执行的脚本

这个目录下的**每个子目录就是一个"管线"（pipeline）**。扩展里选中哪个，下载完成后就执行哪个。
不放任何管线也行；放进来就是一条产线。

## 目录结构

```
pipelines\
  texttable\            ← 目录名就是 pipeline id（也可以在 pipeline.json 里用 id 覆盖）
    pipeline.json         ← 必填，描述这个管线
    run.ps1             ← 入口脚本，名字随便，pipeline.json 的 entry 指过来即可
  my-other-line\
    pipeline.json
    run.py
```

## pipeline.json

```json
{
  "name": "文本表 → Unity 导表",
  "description": "备份旧表、覆盖、Unity 导表、失败回滚",
  "accept": ["文本表*.xlsx"],
  "entry": "run.ps1",
  "runtime": "powershell",
  "timeoutSeconds": 1200,
  "enabled": true
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `name` | 是 | 扩展里显示的名字 |
| `description` | 否 | 扩展里显示的一句话说明 |
| `accept` | 否 | 文件名通配符数组，如 `["文本表*.xlsx", "*.xlsm"]`。**省略 = 接受任意文件（临时/未完成文件除外）** |
| `entry` | 是 | 入口脚本，相对本管线目录 |
| `runtime` | 否 | `powershell` / `cmd` / `exe`；省略时按扩展名推断（`.ps1`→powershell，`.cmd/.bat`→cmd，其余→exe） |
| `timeoutSeconds` | 否 | 超时秒数，默认 1200；超时会被杀进程并记为失败（退出码 124） |
| `enabled` | 否 | 默认 `true`；设 `false` 就不会出现在扩展的选择列表里 |
| `retry` | 否 | 重试策略：`onExitCode` / `maxAttempts` / `intervalSeconds` / `readyCheck`（就绪检查脚本，退出 0 = 可重试） |
| `checkEntry` | 否 | 一键体检时执行的自检脚本，把检查行 JSON 写进 `$env:DOC_CHECK_FILE` |

## 脚本怎么拿到文件

**全部通过环境变量传，不拼命令行**（命令行在各语言里转义规则不同，中文路径尤其容易出事）：

| 环境变量 | 含义 |
|---|---|
| `DOC_FILE` | 下载文件被搬到暂存目录后的**绝对路径**（原文件已被移走，别再去找下载目录） |
| `DOC_FILE_NAME` | 原始文件名，如 `文本表.xlsx` |
| `DOC_DOWNLOAD_DIR` | 浏览器默认下载目录（绝对路径） |
| `DOC_REQUEST_ID` | 本次请求 id，可用于自己的日志命名 |
| `DOC_PIPELINE_DIR` | 本管线目录的绝对路径 |
| `DOC_PIPELINE_ROOT` | `online-doc-pipeline` 根目录 |
| `DOC_LOG_DIR` | `logs` 目录，建议把日志写这里 |
| `DOC_RESULT_FILE` | 可选：把结果写进这个 JSON 文件，扩展会显示它 |

## 退出码约定

| 退出码 | 含义 |
|---|---|
| `0` | 成功 |
| `3` | **暂缓**：现在不能处理（比如目标程序正开着），稍后自动重试 |
| 其它 | 失败 |

## 可选：把结果写回扩展

入口脚本可以写 `$env:DOC_RESULT_FILE`（UTF-8 无 BOM）：

```json
{ "ok": true, "message": "已更新 12281 行，耗时 8.0 秒" }
```

`message` 会进扩展日志和桌面通知；`ok` 与退出码不一致时以退出码为准。

## 注意

- 管线是**本地可执行脚本**，等于给扩展开了执行权限。只放你自己写的脚本。
- 暂存目录里的原文件在跑完后由宿主清理；需要留档请自己复制走，别依赖它一直在。
- 中文路径、空格路径都要能处理 —— 入口脚本里请始终给路径加引号。
