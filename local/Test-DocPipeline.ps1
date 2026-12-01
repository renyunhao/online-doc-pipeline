#Requires -Version 5.1
<#
.SYNOPSIS
    在线文档生产线 管线一键体检：把「点导出 → 自动导表」这条链路上每一环一次性查完。

.DESCRIPTION
    只读脚本，不搬文件、不改表、不跑 Unity、不动注册表。任何一项失败都给出「修法」。

    检查范围（对应 README 第 1 节的链路）：
      A. 浏览器侧装没装对    宿主清单 / 注册表三处 / 扩展 ID 与 allowed_origins / 宿主自检可执行
      B. 本机侧跑不跑得动    关键脚本齐备 / 队列与暂存目录可写 / 批处理文件编码
      C. 表与工程状态        文本表合法性 / 目录门禁 / Unity.exe / 批处理入口 / 编辑器占用
      D. 历史与积压          state.json / native-runs.jsonl / 队列积压 / 失败归档 / 下载目录残留

    退出码：0 = 全部通过（可含警告）；1 = 存在阻断项（fail）；2 = 体检本身跑不动。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\Test-DocPipeline.ps1

.EXAMPLE
    # 同时检查默认下载目录里有没有「导出后没被搬走」的残留
    .\Test-DocPipeline.ps1 -DownloadsDir "$env:USERPROFILE\Downloads"

.EXAMPLE
    # 供扩展 / 宿主读取的机读格式（UTF-8 无 BOM）
    .\Test-DocPipeline.ps1 -OutFile "$env:TEMP\doc-health.json"
#>
[CmdletBinding()]
param(
    # 浏览器默认下载目录；给定时检查是否有"导出后没被搬走"的表格残留
    [string]$DownloadsDir,

    # 把机读报告写到这里（JSON，UTF-8 无 BOM）；不给则只打印人类可读结果
    [string]$OutFile,

    # 只输出 JSON 到 stdout（不打印人类可读摘要）
    [switch]$Quiet
)

$ErrorActionPreference = 'Continue'

$LocalDir       = $PSScriptRoot
$Root           = Split-Path -Parent $LocalDir
$NativeDir      = Join-Path $LocalDir 'native-host'
$HostName       = 'com.ryh.online_doc_pipeline'
$HostManifest   = Join-Path $NativeDir ($HostName + '.json')
$HostCmd        = Join-Path $NativeDir 'doc-native-host.cmd'
$HostScript     = Join-Path $NativeDir 'DocNativeHost.ps1'
$WorkerScript   = Join-Path $NativeDir 'Invoke-DocQueue.ps1'
$PipelineScript = Join-Path $LocalDir 'Watch-DocPipeline.ps1'
$InstallCmd     = Join-Path $LocalDir 'Install-NativeHost.cmd'
$ExtManifest    = Join-Path $Root 'extension\manifest.json'
$StateFile      = Join-Path $Root 'state.json'
$LogDir         = Join-Path $Root 'logs'
$RunsFile       = Join-Path $LogDir 'native-runs.jsonl'
$QueueDir       = Join-Path $NativeDir 'queue'
$StagingDir     = Join-Path $NativeDir 'staging'
$FailedDir      = Join-Path $NativeDir 'failed'

$script:Checks = New-Object System.Collections.ArrayList

function Add-Check {
    param(
        [string]$Id,
        [string]$Name,
        [ValidateSet('pass', 'warn', 'fail', 'skip')][string]$Status,
        [string]$Detail = '',
        [string]$Fix = ''
    )
    [void]$script:Checks.Add([ordered]@{
        id     = $Id
        name   = $Name
        status = $Status
        detail = $Detail
        fix    = $Fix
    })
}

function Format-Size {
    param([long]$Bytes)
    if ($Bytes -ge 1MB) { return ('{0:N2} MB' -f ($Bytes / 1MB)) }
    if ($Bytes -ge 1KB) { return ('{0:N1} KB' -f ($Bytes / 1KB)) }
    return ('{0} 字节' -f $Bytes)
}

function Test-IsXlsx {
    param([string]$Path)
    try {
        Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
        $zip = [System.IO.Compression.ZipFile]::OpenRead($Path)
        try {
            return ($null -ne $zip.GetEntry('xl/workbook.xml'))
        } finally {
            $zip.Dispose()
        }
    } catch {
        return $false
    }
}

# Chrome 扩展 ID = SHA256(公钥 DER) 前 16 字节，每个半字节映射 a..p
function Get-ExtensionIdFromKey {
    param([string]$Base64Key)
    try {
        $bytes = [Convert]::FromBase64String($Base64Key)
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try { $hash = $sha.ComputeHash($bytes) } finally { $sha.Dispose() }
        $sb = New-Object System.Text.StringBuilder
        for ($i = 0; $i -lt 16; $i++) {
            [void]$sb.Append([char](0x61 + (($hash[$i] -band 0xF0) -shr 4)))
            [void]$sb.Append([char](0x61 + ($hash[$i] -band 0x0F)))
        }
        return $sb.ToString()
    } catch {
        return ''
    }
}

function Read-JsonFile {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    try {
        return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json)
    } catch {
        return $null
    }
}

function Test-Writable {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $probe = Join-Path $Path ('_healthprobe_' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.tmp')
    try {
        Set-Content -LiteralPath $probe -Value 'probe' -Encoding ASCII -ErrorAction Stop
        Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
        return $true
    } catch {
        return $false
    }
}

# ---------------------------------------------------------------------------
# A. 浏览器侧装没装对
# ---------------------------------------------------------------------------

$manifest = Read-JsonFile -Path $HostManifest
if (-not $manifest) {
    Add-Check -Id 'host-manifest' -Name '本机宿主清单' -Status 'fail' `
        -Detail "读不到或不合法：$HostManifest" `
        -Fix "双击 $InstallCmd 重装一次桥接"
} else {
    $problems = @()
    if ([string]$manifest.name -ne $HostName) { $problems += "name=$($manifest.name)（应为 $HostName）" }
    if ([string]$manifest.type -ne 'stdio') { $problems += "type=$($manifest.type)（应为 stdio）" }
    if (-not (Test-Path -LiteralPath ([string]$manifest.path))) { $problems += "path 指向的文件不存在：$($manifest.path)" }
    if ($problems.Count -gt 0) {
        Add-Check -Id 'host-manifest' -Name '本机宿主清单' -Status 'fail' `
            -Detail ($problems -join '；') -Fix "双击 $InstallCmd 重装一次桥接"
    } else {
        Add-Check -Id 'host-manifest' -Name '本机宿主清单' -Status 'pass' -Detail ([string]$manifest.path)
    }
}

$registryKeys = @(
    @{ Browser = 'Chrome';   Path = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName" },
    @{ Browser = 'Edge';     Path = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName" },
    @{ Browser = 'Chromium'; Path = "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName" }
)
$registered = @()
$mismatched = @()
foreach ($entry in $registryKeys) {
    if (Test-Path -LiteralPath $entry.Path) {
        $value = [string](Get-Item -LiteralPath $entry.Path).GetValue('')
        $registered += $entry.Browser
        if (-not [string]::IsNullOrWhiteSpace($value) -and
            -not ($value.TrimEnd('\') -ieq $HostManifest.TrimEnd('\'))) {
            $mismatched += ("{0} 指向 {1}" -f $entry.Browser, $value)
        }
    }
}
if ($registered.Count -eq 0) {
    Add-Check -Id 'registry' -Name '浏览器注册表登记' -Status 'fail' `
        -Detail 'HKCU 下三个浏览器位置都没有登记，浏览器不会去启动宿主' `
        -Fix "双击 $InstallCmd 安装，然后【完全退出并重启浏览器】（只在启动时读注册表）"
} elseif ($mismatched.Count -gt 0) {
    Add-Check -Id 'registry' -Name '浏览器注册表登记' -Status 'warn' `
        -Detail ("已登记 {0}；但路径对不上：{1}" -f ($registered -join '/'), ($mismatched -join '；')) `
        -Fix "重跑一次安装脚本把登记指向当前目录"
} else {
    Add-Check -Id 'registry' -Name '浏览器注册表登记' -Status 'pass' -Detail ('已登记：' + ($registered -join ' / '))
}

$extManifest = Read-JsonFile -Path $ExtManifest
$derivedId = ''
if ($extManifest -and $extManifest.key) {
    $derivedId = Get-ExtensionIdFromKey -Base64Key ([string]$extManifest.key)
}
$origins = @()
if ($manifest -and $manifest.allowed_origins) { $origins = @($manifest.allowed_origins) }
if ([string]::IsNullOrWhiteSpace($derivedId)) {
    Add-Check -Id 'extension-id' -Name '扩展 ID 与 allowed_origins' -Status 'skip' `
        -Detail '读不到 extension/manifest.json 的 key，无法推导扩展 ID'
} elseif ($origins.Count -eq 0) {
    Add-Check -Id 'extension-id' -Name '扩展 ID 与 allowed_origins' -Status 'fail' `
        -Detail '宿主清单里没有 allowed_origins，浏览器会直接拒绝连接（报 not found / forbidden）' `
        -Fix "双击 $InstallCmd 重写清单"
} elseif ($origins -notcontains "chrome-extension://$derivedId/") {
    Add-Check -Id 'extension-id' -Name '扩展 ID 与 allowed_origins' -Status 'fail' `
        -Detail ("当前扩展 ID={0}，但宿主只允许 {1}" -f $derivedId, ($origins -join ', ')) `
        -Fix "双击 $InstallCmd 重写 allowed_origins（manifest 的 key 变了才会这样）"
} else {
    Add-Check -Id 'extension-id' -Name '扩展 ID 与 allowed_origins' -Status 'pass' -Detail $derivedId
}

if ((Test-Path -LiteralPath $HostCmd) -and (Test-Path -LiteralPath $HostScript)) {
    $selfTestOut = ''
    $exit = -1
    try {
        $selfTestOut = (& powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $HostScript -SelfTest 2>&1 | Out-String)
        $exit = $LASTEXITCODE
    } catch {
        $selfTestOut = $_.Exception.Message
    }
    $ping = $null
    $start = $selfTestOut.IndexOf('{')
    if ($start -ge 0) {
        try { $ping = ($selfTestOut.Substring($start) | ConvertFrom-Json) } catch { }
    }
    if ($ping -and $ping.ok) {
        Add-Check -Id 'host-selftest' -Name '宿主可执行（自检 ping）' -Status 'pass' `
            -Detail ("protocol={0} · root={1}" -f $ping.protocol, $ping.root)
    } else {
        $tail = ($selfTestOut.Trim() -split "`n" | Select-Object -Last 3) -join ' / '
        Add-Check -Id 'host-selftest' -Name '宿主可执行（自检 ping）' -Status 'fail' `
            -Detail ("退出码={0}；输出：{1}" -f $exit, $tail) `
            -Fix '在 PowerShell 里手动跑一次 DocNativeHost.ps1 -SelfTest 看完整报错；执行策略/杀软拦截都会导致这一步失败'
    }
} else {
    Add-Check -Id 'host-selftest' -Name '宿主可执行（自检 ping）' -Status 'fail' `
        -Detail "缺少 $HostCmd 或 $HostScript" -Fix "双击 $InstallCmd 重装"
}

# ---------------------------------------------------------------------------
# B. 本机侧跑不跑得动
# ---------------------------------------------------------------------------

$required = @($WorkerScript, $PipelineScript, $HostScript)
$missing = @($required | Where-Object { -not (Test-Path -LiteralPath $_) })
if ($missing.Count -gt 0) {
    Add-Check -Id 'scripts' -Name '关键脚本齐备' -Status 'fail' -Detail ('缺少：' + ($missing -join '；'))
} else {
    Add-Check -Id 'scripts' -Name '关键脚本齐备' -Status 'pass' -Detail ('3 个脚本都在 ' + $LocalDir)
}

$badDirs = @()
foreach ($dir in @($LogDir, $QueueDir, $StagingDir, $FailedDir)) {
    if (-not (Test-Writable -Path $dir)) { $badDirs += $dir }
}
if ($badDirs.Count -gt 0) {
    Add-Check -Id 'dirs' -Name '队列 / 暂存 / 日志目录可写' -Status 'fail' `
        -Detail ('不可写：' + ($badDirs -join '；')) `
        -Fix '检查目录是否被只读属性、杀软或 OneDrive 同步占用；必要时删掉重建同名目录'
} else {
    Add-Check -Id 'dirs' -Name '队列 / 暂存 / 日志目录可写' -Status 'pass' -Detail 'queue / staging / failed / logs 全部可写'
}

# cmd.exe 按 OEM 代码页解析 .cmd，UTF-8 中文注释会被拆成碎片并当作命令执行
$badCmd = @()
foreach ($cmdFile in @($HostCmd, $InstallCmd)) {
    if (-not (Test-Path -LiteralPath $cmdFile)) { continue }
    try {
        $bytes = [IO.File]::ReadAllBytes($cmdFile)
        if (@($bytes | Where-Object { $_ -gt 0x7F }).Count -gt 0) { $badCmd += (Split-Path -Leaf $cmdFile) }
    } catch { }
}
if ($badCmd.Count -gt 0) {
    Add-Check -Id 'cmd-ascii' -Name '批处理文件纯 ASCII' -Status 'warn' `
        -Detail ('含非 ASCII 字符：' + ($badCmd -join '、') + '；cmd.exe 可能把它们拆成碎片当命令执行（stderr 会冒「不是内部或外部命令」）') `
        -Fix '把 .cmd 里的中文注释改成英文，或用 rem 之外的方式记录说明'
} else {
    Add-Check -Id 'cmd-ascii' -Name '批处理文件纯 ASCII' -Status 'pass' -Detail '无编码隐患'
}

# ---------------------------------------------------------------------------
# C. 管线自检（业务检查属于管线，不属于通用体检脚本）
# ---------------------------------------------------------------------------

$pipelineFile = Join-Path $NativeDir 'Pipelines.ps1'
$pipelinesDir = Join-Path $Root 'pipelines'
if (-not (Test-Path -LiteralPath $pipelineFile)) {
    Add-Check -Id 'pipelines' -Name '管线发现模块' -Status 'fail' -Detail ("缺少：" + $pipelineFile)
} elseif (-not (Test-Path -LiteralPath $pipelinesDir)) {
    Add-Check -Id 'pipelines' -Name '管线目录' -Status 'fail' -Detail ("缺少：" + $pipelinesDir)
} else {
    . $pipelineFile
    $pipelineList = @(Get-PipelineList -PipelinesDir $pipelinesDir)
    $badPipelines = @($pipelineList | Where-Object { -not $_.valid })
    if ($pipelineList.Count -eq 0) {
        Add-Check -Id 'pipelines' -Name '下载后执行的管线' -Status 'fail' `
            -Detail 'pipelines 目录下没有任何管线，下载后什么都不会执行' `
            -Fix '放一个子目录进去（参考 pipelines\README.md）'
    } elseif ($badPipelines.Count -gt 0) {
        $detail = ($badPipelines | ForEach-Object { "$($_.id)：$($_.error)" }) -join '；'
        Add-Check -Id 'pipelines' -Name '下载后执行的管线' -Status 'fail' `
            -Detail ("共 $($pipelineList.Count) 个管线，$($badPipelines.Count) 个不可用 —— " + $detail)
    } else {
        $names = ($pipelineList | ForEach-Object { $_.name }) -join ' / '
        Add-Check -Id 'pipelines' -Name '下载后执行的管线' -Status 'pass' `
            -Detail ("$($pipelineList.Count) 个可用：$names")
    }

    foreach ($pipeline in @($pipelineList | Where-Object { $_.valid -and $_.enabled -and $_.checkEntry })) {
        $entryPath = Join-Path ([string]$pipeline.dir) ([string]$pipeline.checkEntry)
        $checkFile = Join-Path $LogDir ('health-check-' + [string]$pipeline.id + '.json')
        Remove-Item -LiteralPath $checkFile -Force -ErrorAction SilentlyContinue

        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = 'powershell.exe'
        $psi.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $entryPath
        $psi.WorkingDirectory = [string]$pipeline.dir
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true

        $envBackup = @{}
        $envValues = [ordered]@{
            DOC_PIPELINE_ID     = [string]$pipeline.id
            DOC_PIPELINE_DIR    = [string]$pipeline.dir
            DOC_PIPELINE_ROOT = [string]$Root
            DOC_LOG_DIR       = [string]$LogDir
            DOC_CHECK_FILE    = $checkFile
        }
        foreach ($key in $envValues.Keys) {
            $envBackup[$key] = [Environment]::GetEnvironmentVariable($key)
            [Environment]::SetEnvironmentVariable($key, [string]$envValues[$key])
        }

        $checkExit = -1
        try {
            $process = [System.Diagnostics.Process]::Start($psi)
            $outTask = $process.StandardOutput.ReadToEndAsync()
            $errTask = $process.StandardError.ReadToEndAsync()
            if (-not $process.WaitForExit(60000)) { try { $process.Kill() } catch { }; $checkExit = 124 }
            else { $checkExit = [int]$process.ExitCode }
            $utf8 = New-Object System.Text.UTF8Encoding($false)
            try { [IO.File]::WriteAllText((Join-Path $LogDir ('health-check-' + [string]$pipeline.id + '.out.log')), [string]$outTask.Result, $utf8) } catch { }
            try { [IO.File]::WriteAllText((Join-Path $LogDir ('health-check-' + [string]$pipeline.id + '.err.log')), [string]$errTask.Result, $utf8) } catch { }
        } catch {
            Add-Check -Id ('pipeline-check-' + [string]$pipeline.id) -Name ([string]$pipeline.name + ' 自检') -Status 'fail' `
                -Detail ('自检脚本启动失败：' + $_.Exception.Message)
        } finally {
            foreach ($key in $envBackup.Keys) {
                [Environment]::SetEnvironmentVariable($key, $envBackup[$key])
            }
        }

        if ($checkExit -ne 0 -and $checkExit -ne -1) {
            Add-Check -Id ('pipeline-check-' + [string]$pipeline.id) -Name ([string]$pipeline.name + ' 自检') -Status 'fail' `
                -Detail ('自检脚本退出码 ' + $checkExit)
        } elseif (Test-Path -LiteralPath $checkFile) {
            try {
                $parsed = Get-Content -LiteralPath $checkFile -Raw -Encoding UTF8 | ConvertFrom-Json
                foreach ($row in $parsed) {
                    $status = [string]$row.status
                    if ($status -notin @('pass', 'warn', 'fail', 'skip')) { $status = 'warn' }
                    Add-Check -Id ([string]$row.id) -Name ([string]$row.name) -Status $status `
                        -Detail ([string]$row.detail) -Fix ([string]$row.fix)
                }
            } catch {
                Add-Check -Id ('pipeline-check-' + [string]$pipeline.id) -Name ([string]$pipeline.name + ' 自检') -Status 'fail' `
                    -Detail ('自检结果解析失败：' + $_.Exception.Message)
            }
        }
    }
}

# ---------------------------------------------------------------------------
# D. 历史与积压
# ---------------------------------------------------------------------------

$state = Read-JsonFile -Path $StateFile
if (-not $state) {
    Add-Check -Id 'state' -Name '最近一次导表结果' -Status 'warn' `
        -Detail '没有 state.json —— 管线脚本一次都没真正跑过' `
        -Fix '先按侧边栏「一键体检」修掉前面的失败项，再导出一次'
} elseif ($state.rollback) {
    Add-Check -Id 'state' -Name '最近一次导表结果' -Status 'fail' `
        -Detail ("$($state.time) · 阶段=$($state.stage) · $($state.message)（已回滚，表已还原）") `
        -Fix '看 logs\unity-*.log 尾部的 error CS / Exception，修完表再导一次'
} else {
    $status = if ([string]$state.result -eq 'success' -or [int]$state.exitCode -eq 0) { 'pass' } else { 'warn' }
    Add-Check -Id 'state' -Name '最近一次导表结果' -Status $status `
        -Detail ("$($state.time) · 阶段=$($state.stage) · 结果=$($state.result) · $($state.message)")
}

$lastRun = $null
if (Test-Path -LiteralPath $RunsFile) {
    $lastLine = (Get-Content -LiteralPath $RunsFile -Tail 1 -Encoding UTF8 -ErrorAction SilentlyContinue)
    if (-not [string]::IsNullOrWhiteSpace([string]$lastLine)) {
        try { $lastRun = ([string]$lastLine).Trim().TrimStart([char]0xFEFF) | ConvertFrom-Json } catch { }
    }
}
if ($lastRun) {
    $lastCode = [int]$lastRun.exitCode
    $runState = $lastRun.state
    $runTime = [datetime]::MinValue
    try { $runTime = [datetime]::ParseExact([string]$lastRun.finishedAt, 'yyyy-MM-dd HH:mm:ss', $null) } catch { }
    # 脚本自身改过的时间：早于它的失败记录属于「修复前的历史」，单独标注，避免误以为还没修好
    $scriptTime = [datetime]::MinValue
    try { $scriptTime = (Get-Item -LiteralPath $PipelineScript).LastWriteTime } catch { }
    $isHistorical = ($runTime -ne [datetime]::MinValue) -and ($scriptTime -ne [datetime]::MinValue) -and ($runTime -lt $scriptTime)

    if ($lastCode -ne 0 -and $lastCode -ne 2 -and $lastCode -ne 3 -and -not $runState) {
        # 退出码非 0 却没有 state.json = 脚本在写状态之前就崩了，这类问题历史上没有任何可观测性
        $errHint = ''
        $errLog = Join-Path $LogDir 'native-pipeline.err.log'
        if (Test-Path -LiteralPath $errLog) {
            $errHint = ((Get-Content -LiteralPath $errLog -Tail 6 -Encoding UTF8 -ErrorAction SilentlyContinue) -join ' ').Trim()
            if ($errHint.Length -gt 300) { $errHint = $errHint.Substring(0, 300) + '…' }
        }
        Add-Check -Id 'last-run' -Name '最近一次 bridge 触发' `
            -Status $(if ($isHistorical) { 'warn' } else { 'fail' }) `
            -Detail ("$($lastRun.finishedAt) · 退出码=$lastCode · state.json 为空 —— 脚本在写状态之前就崩了" +
                $(if ($isHistorical) { '（早于当前脚本的修改时间，属于修复前的历史记录，重新导出一次即可覆盖）' } else { '' }) +
                $(if ($errHint) { "。stderr 尾部：$errHint" } else { '' })) `
            -Fix '看 logs\native-pipeline.err.log 与 logs\doc-pipeline-*.log；重新导出一次，若仍失败会留下 stage=crash 的 state.json'
    } else {
        $status = if ($lastCode -eq 0 -or $lastCode -eq 2 -or $lastCode -eq 3) { 'pass' } else { 'warn' }
        Add-Check -Id 'last-run' -Name '最近一次 bridge 触发' -Status $status `
            -Detail ("$($lastRun.finishedAt) · 阶段=$($lastRun.phase) · 退出码=$lastCode · $($lastRun.note)")
    }
} else {
    Add-Check -Id 'last-run' -Name '最近一次 bridge 触发' -Status 'warn' `
        -Detail '没有 native-runs.jsonl 记录 —— 浏览器从没成功触发过本机管线'
}

$queueCount = 0
if (Test-Path -LiteralPath $QueueDir) {
    $queueCount = @(Get-ChildItem -LiteralPath $QueueDir -Filter '*.json' -File -ErrorAction SilentlyContinue).Count
}
$failedCount = 0
if (Test-Path -LiteralPath $FailedDir) {
    $failedCount = @(Get-ChildItem -LiteralPath $FailedDir -File -ErrorAction SilentlyContinue).Count
}
$stagingFiles = @()
if (Test-Path -LiteralPath $StagingDir) {
    $stagingFiles = @(Get-ChildItem -LiteralPath $StagingDir -Recurse -File -Filter '*.xlsx' -ErrorAction SilentlyContinue)
}
if ($queueCount -gt 0 -and $failedCount -eq 0 -and $stagingFiles.Count -eq 0) {
    Add-Check -Id 'backlog' -Name '队列积压 / 失败归档' -Status 'pass' -Detail "队列 $queueCount 条，无失败归档"
} else {
    $parts = @()
    if ($queueCount -gt 0) { $parts += "队列积压 $queueCount 条" }
    if ($failedCount -gt 0) { $parts += "失败归档 $failedCount 个" }
    if ($stagingFiles.Count -gt 0) { $parts += "staging 残留 $($stagingFiles.Count) 个 xlsx" }
    if ($parts.Count -eq 0) { $parts += '空闲' }
    $status = if ($failedCount -gt 0 -or $stagingFiles.Count -gt 0) { 'warn' } else { 'pass' }
    Add-Check -Id 'backlog' -Name '队列积压 / 失败归档' -Status $status -Detail ($parts -join '；') `
        -Fix ($(if ($failedCount -gt 0 -or $stagingFiles.Count -gt 0) { '看 logs\native-worker-errors.jsonl 和 logs\native-worker.log；确认无用后手工清理 failed\ 与 staging\' } else { '' }))
}

if (-not [string]::IsNullOrWhiteSpace($DownloadsDir) -and (Test-Path -LiteralPath $DownloadsDir)) {
    $leftovers = @(Get-ChildItem -LiteralPath $DownloadsDir -File -Filter '文本表*.xlsx' -ErrorAction SilentlyContinue)
    if ($leftovers.Count -gt 0) {
        $newest = $leftovers | Sort-Object LastWriteTime -Descending | Select-Object -First 1
        Add-Check -Id 'downloads' -Name '下载目录残留' -Status 'warn' `
            -Detail ("发现 $($leftovers.Count) 个 文本表*.xlsx，最新 $($newest.Name)（$((Format-Size $newest.Length))，$($newest.LastWriteTime.ToString('MM-dd HH:mm'))）—— 说明导出过但没被桥接搬走") `
            -Fix '先用侧边栏「检测本机桥接」确认桥接连通；桥接没通时这些文件要手动跑 -FromDownloads -Once 处理'
    } else {
        Add-Check -Id 'downloads' -Name '下载目录残留' -Status 'pass' -Detail "$DownloadsDir 里没有未处理的 文本表*.xlsx"
    }
} else {
    Add-Check -Id 'downloads' -Name '下载目录残留' -Status 'skip' -Detail '未指定 -DownloadsDir，跳过'
}

# ---------------------------------------------------------------------------
# 汇总
# ---------------------------------------------------------------------------

$passCount = @($script:Checks | Where-Object { $_.status -eq 'pass' }).Count
$warnCount = @($script:Checks | Where-Object { $_.status -eq 'warn' }).Count
$failCount = @($script:Checks | Where-Object { $_.status -eq 'fail' }).Count
$skipCount = @($script:Checks | Where-Object { $_.status -eq 'skip' }).Count

$firstFail = $script:Checks | Where-Object { $_.status -eq 'fail' } | Select-Object -First 1
$verdict = if ($failCount -gt 0) { 'fail' } elseif ($warnCount -gt 0) { 'warn' } else { 'pass' }

$report = [ordered]@{
    ok          = ($failCount -eq 0)
    verdict     = $verdict
    time        = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
    root        = $Root
    summary     = [ordered]@{
        pass = $passCount
        warn = $warnCount
        fail = $failCount
        skip = $skipCount
    }
    firstFailure = $firstFail
    checks      = @($script:Checks)
}

if (-not [string]::IsNullOrWhiteSpace($OutFile)) {
    $json = $report | ConvertTo-Json -Depth 8
    $parent = Split-Path -Parent $OutFile
    if (-not [string]::IsNullOrWhiteSpace($parent) -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
    }
    [IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))
}

if (-not $Quiet) {
    Write-Host ''
    Write-Host ('在线文档生产线 管线体检 · ' + $report.time)
    Write-Host ('根目录: ' + $Root)
    Write-Host ''
    $labels = @{ pass = '通过'; warn = '警告'; fail = '失败'; skip = '跳过' }
    foreach ($check in $script:Checks) {
        $tag = '[{0}]' -f $labels[$check.status]
        Write-Host ('  {0} {1}  {2}' -f $tag, $check.name.PadRight(18, '　'), $check.detail)
        if ($check.fix -and $check.status -ne 'pass') {
            Write-Host ('         修法: ' + $check.fix)
        }
    }
    Write-Host ''
    Write-Host ('结果: {0} 通过 / {1} 警告 / {2} 失败 / {3} 跳过' -f $passCount, $warnCount, $failCount, $skipCount)
    if ($failCount -gt 0) {
        Write-Host ('第一个断点: ' + $firstFail.name + ' —— ' + $firstFail.detail)
        if ($firstFail.fix) { Write-Host ('修法: ' + $firstFail.fix) }
    } elseif ($warnCount -gt 0) {
        Write-Host '无阻断项，但有警告；按上面 [警告] 的修法处理后再导出一次。'
    } else {
        Write-Host '全链路正常，可以直接在在线文档页面点「文件 → 下载 → 导出为 Excel」。'
    }
    Write-Host ''
}

if ($failCount -gt 0) { exit 1 }
exit 0
