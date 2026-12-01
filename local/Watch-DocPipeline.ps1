#Requires -Version 5.1
<#
.SYNOPSIS
    HG4 文本表落地与导表脚本。Apply 模式下：扩展把新表写进 table\localization\.incoming，
    本脚本负责备份旧表、覆盖、跑 Unity 批处理，失败自动回滚。

.DESCRIPTION
    两种模式：

    1) Apply 模式（-Apply，配合扩展的 File System Access 直写）
       - 扩展把文件写到 <TargetDir>\.incoming\文本表.xlsx（用户只需授权一次 table\localization）；
       - 本脚本：等文件稳定 -> 门禁 -> 备份旧表 -> 覆盖 -> Unity 批处理 -> 失败回滚；
       - 编辑器开着时不覆盖、不导表，写 pending.json，等编辑器关闭后自动补跑；
       - 成功后清理 .incoming 里的文件，备份保留。

    2) 缓冲模式（默认，无 -Apply，旧方式）
       - 扩展/浏览器把文件下到 pipeline\_downloads；
       - 本脚本备份旧表 -> 复制到 table\localization -> 跑 Unity 批处理。

    3) Native 桥接模式（-Once -SourceFile <文件> -SkipSiblingCleanup）
       - 浏览器下载完成 -> 扩展通过 Native Messaging 通知本机宿主 -> 宿主把文件搬进 staging
         并排入队列 -> 队列 worker 用本参数精确处理这一次的文件；
       - 全程无常驻监听进程、无计划任务；编辑器占用时由 worker 等编辑器关闭后自动补跑。

    回滚规则：
      - 覆盖前把现有文本表复制到 <BackupDir>\文本表-yyyyMMdd-HHmmss.xlsx，只保留最近 KeepBackups 份；
      - Unity 退出码非 0、超时、没有生成 TextTableData.json，或日志里出现
        「文本表更新失败 / error CS / [Error] / Exception:」-> 用刚才的备份恢复原文件；
      - 目标位置本来就没有旧表时无法回滚，改为删除新覆盖的文件；
      - 失败的输入文件归档到 <BackupDir>\文本表-failed-yyyyMMdd-HHmmss.xlsx，避免反复重试。

    退出码：
      0  成功
      1  失败（含已回滚）
      2  跳过（不匹配 / 非 xlsx / 未稳定）
      3  跳过（Unity 编辑器占用工程，已写 pending.json）

.EXAMPLE
    # Apply 模式常驻（推荐，配合扩展选 table\localization）
    powershell -ExecutionPolicy Bypass -File .\Watch-DocPipeline.ps1 -Apply

.EXAMPLE
    # Apply 模式补跑一次（关掉 Unity 编辑器之后）
    powershell -ExecutionPolicy Bypass -File .\Watch-DocPipeline.ps1 -Apply -Once

.EXAMPLE
    # 兜底模式：监听浏览器默认下载目录，搬进 .incoming 后走 Apply 全套流程（推荐先跑这个）
    powershell -ExecutionPolicy Bypass -File .\Watch-DocPipeline.ps1 -FromDownloads 'C:\Users\me\Downloads'

.EXAMPLE
    # 缓冲模式（FSA 不可用、也不方便给下载目录时的退化方案）
    powershell -ExecutionPolicy Bypass -File .\Watch-DocPipeline.ps1

.EXAMPLE
    # 手工指定 Unity 与目录
    .\Watch-DocPipeline.ps1 -Apply -UnityExe 'C:\Program Files\Unity\Hub\Editor\2022.3.62f3\Editor\Unity.exe'
#>
[CmdletBinding()]
param(
    # 监听目录；-Apply 时默认 = <TargetDir>\.incoming，-FromDownloads 时 = 该参数，否则 = pipeline\_downloads
    [string]$WatchDir,

    # 兜底模式：监听浏览器默认下载目录，把 文本表*.xlsx 搬进 <TargetDir>\.incoming 再走 Apply 流程
    [string]$FromDownloads,

    # 只认文本表
    [string]$FileNamePattern = '文本表*.xlsx',

    # 管线源目录
    [string]$TargetDir,

    # 落地文件名
    [string]$TargetFileName = '文本表.xlsx',

    # 备份目录（默认 <PipelineRoot>\backups，即 c:\Project\HG4\pipeline\online-doc-pipeline\backups）
    [string]$BackupDir,

    # 保留多少份历史表
    [int]$KeepBackups = 10,

    [string]$ProjectPath,

    # 不指定时按 ProjectVersion.txt 自动找
    [string]$UnityExe,

    [string]$Method = 'GameFramework.TextTableBatchPipeline.BatchUpdateTextTable',

    # 等文件写入稳定的超时
    [int]$ReadyTimeoutSeconds = 180,

    # Unity 批处理超时
    [int]$UnityTimeoutSeconds = 1200,

    # 编辑器内导表（桥接）超时：编辑器开着时不再要求关闭，改由编辑器进程内导表
    [int]$EditorBridgeTimeout = 600,

    # 强制不走编辑器桥接，退回「编辑器占用就等」的旧行为
    [switch]$DisableEditorBridge,

    # 两次处理之间的最小间隔（把突发下载合并成最后一次）
    [int]$MinApplyIntervalSeconds = 5,

    # 只跑一次
    [switch]$Once,

    # 精确指定本次要处理的来源文件（native 桥接用）：不再用「选最新候选」，
    # 避免一次导出产生多个同名文件时挑错。必须配合 -Once 使用。
    [string]$SourceFile,

    # native 桥接模式下，下载文件已由宿主搬进 staging/，跳过下载目录的同名缓存清理，
    # 否则短间隔的第二次导出会被前一次处理误归档。
    [switch]$SkipSiblingCleanup,

    # Apply 模式：扩展直接写 .incoming，脚本备份/覆盖/导表/回滚
    [switch]$Apply
)

$ErrorActionPreference = 'Stop'

$PipelineRoot      = Split-Path -Parent $PSScriptRoot                 # ...\pipeline\online-doc-pipeline
$Hg4Root           = Split-Path -Parent (Split-Path -Parent $PipelineRoot)
$LogDir            = Join-Path $PipelineRoot 'logs'
$ArchiveDir        = Join-Path $PipelineRoot 'backups'
$PendingFile       = Join-Path (Split-Path -Parent $PipelineRoot) 'pending.json'
$StateFile         = Join-Path $PipelineRoot 'state.json'
# 编辑器内导表的请求/结果/心跳目录（TextTableEditorBridge.cs 也指向这里）
$BridgeDir         = Join-Path $PipelineRoot 'bridge'
$BridgeHeartbeat   = Join-Path $BridgeDir 'editor-heartbeat.json'

function Write-Log {
    param([string]$Level, [string]$Message)
    $line = '{0} [{1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Level, $Message
    Write-Host $line
    $logPath = Join-Path $LogDir ('doc-pipeline-' + (Get-Date -Format 'yyyyMMdd') + '.log')
    Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
}

function Write-State {
    param(
        [string]$Stage,
        [string]$Result,
        [string]$Message,
        [string]$File,
        [int]$ExitCode = 0,
        [string]$UnityLog = '',
        [string]$Backup = '',
        [string]$SourceHash = '',
        [bool]$Rollback = $false
    )
    $data = [ordered]@{
        time       = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
        stage      = $Stage
        result     = $Result
        message    = $Message
        file       = $File
        exitCode   = $ExitCode
        rollback   = $Rollback
        backup     = $Backup
        unityLog   = $UnityLog
        sourceHash = $SourceHash
        mode       = $(if ($DownloadsMode) { 'downloads' } elseif ($Apply) { 'apply' } else { 'buffer' })
        # 通用契约：管线告诉扩展"结果已经提示过了，不用再弹桌面通知"。
        # 内置 texttable 管线在编辑器内导表时置 true；扩展不认识 Unity。
        notificationHandled = [bool]$useEditorBridge
    }
    $data | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $StateFile -Encoding UTF8
}

$DownloadsMode = -not [string]::IsNullOrWhiteSpace($FromDownloads)
if ($Apply -and $DownloadsMode) {
    Write-Host '-Apply 与 -FromDownloads 是两条互斥链路，二选一：'
    Write-Host '  -FromDownloads <浏览器默认下载目录>  兜底（推荐先跑，文件落默认下载目录后自动搬运）'
    Write-Host '  -Apply                             扩展 FSA 直写 .incoming 后立即导表'
    exit 2
}
$ApplyFlow = $Apply -or $DownloadsMode

# 兜底：任何未捕获的终止性错误，都要先落一份 state.json + 日志再退出。
# 曾经的坑：Resolve-UnityExe 里对不存在的盘符（D:\）做 Join-Path 抛 DriveNotFoundException，
# 脚本在写 state.json 之前就死了 —— 现象是「退出码 1，但 state.json 是空的、没有备份也没有日志结论」，
# 扩展侧完全看不出发生了什么，只能靠 native-pipeline.err.log 才找到原因。
trap {
    $trapMessage = '未捕获异常：' + $_.Exception.Message
    try { Write-Log 'ERROR' $trapMessage } catch { }
    try { Write-Log 'ERROR' ('出错位置：' + [string]$_.InvocationInfo.PositionMessage).Trim() } catch { }
    try { Write-Log 'ERROR' ('调用栈：' + [string]$_.ScriptStackTrace).Trim() } catch { }
    try { Write-State -Stage 'crash' -Result 'failed' -Message $trapMessage -ExitCode 1 } catch { }
    exit 1
}
$ModeName = $(if ($DownloadsMode) { 'downloads' } elseif ($Apply) { 'apply' } else { 'buffer' })

if ([string]::IsNullOrWhiteSpace($ProjectPath)) {
    $ProjectPath = Join-Path $Hg4Root 'project\hg4_unity_project'
}
if ([string]::IsNullOrWhiteSpace($TargetDir)) {
    $TargetDir = Join-Path $Hg4Root 'table\localization'
}
if ([string]::IsNullOrWhiteSpace($WatchDir)) {
    if ($DownloadsMode) { $WatchDir = $FromDownloads }
    elseif ($Apply) { $WatchDir = Join-Path $TargetDir '.incoming' }
    else { $WatchDir = Join-Path $PipelineRoot '_downloads' }
}
if ([string]::IsNullOrWhiteSpace($BackupDir)) {
    # 统一放进 online-doc-pipeline\backups：历史备份、失败输入、重复文件、下载归档都在同一个目录，
    # 不再出现「pipeline\backup 到底存不存在」的困惑。
    $BackupDir = $ArchiveDir
}
$IncomingDir = Join-Path $TargetDir '.incoming'
$DownloadsArchiveDir = Join-Path $ArchiveDir 'downloads-archive'

foreach ($dir in @($LogDir, $ArchiveDir, $BackupDir, $DownloadsArchiveDir, $WatchDir, $TargetDir)) {
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
}

# -SourceFile 是「一次下载 = 一次精确处理」的入口：宿主已经把下载文件搬进 staging/，
# 这里不能再去 WatchDir 里挑候选。参数不合法时直接跳过，绝不动正式表。
$ExactSource = -not [string]::IsNullOrWhiteSpace($SourceFile)
if ($ExactSource) {
    if (-not $Once) {
        Write-Log 'ERROR' '-SourceFile 必须与 -Once 一起使用（它是「一次导出处理一次」的入口）'
        exit 2
    }
    if (-not (Test-Path -LiteralPath $SourceFile -PathType Leaf)) {
        Write-Log 'ERROR' "-SourceFile 指向的文件不存在：$SourceFile（可能已被另一次处理搬走/归档）"
        Write-State -Stage 'check' -Result 'skipped' -Message '-SourceFile 不存在' -File $SourceFile
        exit 2
    }
}

# 扩展读不到本机文件系统，所以由脚本把「我还活着」写到 logs\heartbeat.json：
# 启动一次、每次处理前后、以及常驻时每 30 秒刷新一次。侧边栏只给判据命令，不做假检测。
$HeartbeatFile = Join-Path $LogDir 'heartbeat.json'
$ScriptStartTime = Get-Date

function Write-Heartbeat {
    param([string]$Event, [int]$Code = -1, [string]$File = '')

    try {
        $payload = [ordered]@{
            time          = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
            iso           = (Get-Date).ToString('o')
            pid           = $PID
            mode          = $ModeName
            script        = $PSCommandPath
            startedAt     = $ScriptStartTime.ToString('yyyy-MM-dd HH:mm:ss')
            watchDir      = $WatchDir
            targetDir     = $TargetDir
            backupDir     = $BackupDir
            event         = $Event
            file          = $File
            lastExitCode  = $Code
        }
        $payload | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $HeartbeatFile -Encoding UTF8
    } catch {
        Write-Host ('写 heartbeat.json 失败：' + $_.Exception.Message)
    }
}

function Resolve-UnityExe {
    if (-not [string]::IsNullOrWhiteSpace($UnityExe) -and (Test-Path -LiteralPath $UnityExe)) {
        return (Resolve-Path -LiteralPath $UnityExe).ProviderPath
    }
    if (-not [string]::IsNullOrWhiteSpace($env:UNITY_EXE) -and (Test-Path -LiteralPath $env:UNITY_EXE)) {
        return $env:UNITY_EXE
    }

    $version = ''
    try {
        $versionFile = Join-Path $ProjectPath 'ProjectSettings\ProjectVersion.txt'
        if (Test-Path -LiteralPath $versionFile) {
            $line = Get-Content -LiteralPath $versionFile | Where-Object { $_ -match '^m_EditorVersion:' } | Select-Object -First 1
            if ($line) { $version = ($line -replace '^m_EditorVersion:\s*', '').Trim() }
        }
    } catch { }

    # 安装根目录 = 默认 Hub 位置 + Unity Hub 里配置的自定义安装位置。
    # 注意：全部用字符串拼路径，不要用 Join-Path —— 对不存在的盘符（例如没装 D 盘的机器）
    # Join-Path 会抛 DriveNotFoundException，而本脚本是 ErrorActionPreference=Stop，
    # 结果是脚本在写 state.json 之前就退出：现象是「退出码 1 但没有 state.json、没有备份」。
    $roots = @(
        'C:\Program Files\Unity\Hub\Editor',
        'C:\Program Files (x86)\Unity\Hub\Editor'
    )
    if ($env:ProgramData) { $roots += ($env:ProgramData.TrimEnd('\') + '\UnityHub\Editor') }
    if ($env:APPDATA) {
        $secondary = $env:APPDATA.TrimEnd('\') + '\UnityHub\secondaryInstallPath.json'
        if (Test-Path -LiteralPath $secondary) {
            try {
                $custom = Get-Content -LiteralPath $secondary -Raw -Encoding UTF8 | ConvertFrom-Json
                foreach ($item in @($custom)) {
                    if ($item -is [string] -and -not [string]::IsNullOrWhiteSpace($item)) {
                        $roots += ($item.TrimEnd('\') + '\Editor')
                    }
                }
            } catch { }
        }
    }

    if ($version) {
        foreach ($root in $roots) {
            if ([string]::IsNullOrWhiteSpace($root)) { continue }
            $candidate = $root.TrimEnd('\') + '\' + $version + '\Editor\Unity.exe'
            if (Test-Path -LiteralPath $candidate) { return $candidate }
        }
    }

    # 兜底：工程要求的版本没装，就用该根目录下最新的一个已装版本
    foreach ($root in $roots) {
        if ([string]::IsNullOrWhiteSpace($root) -or -not (Test-Path -LiteralPath $root)) { continue }
        try {
            $dirs = @(Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending)
            foreach ($dir in $dirs) {
                $exe = Join-Path $dir.FullName 'Editor\Unity.exe'
                if (Test-Path -LiteralPath $exe) { return $exe }
            }
        } catch { }
    }
    return ''
}

function Wait-ForStableFile {
    param([string]$Path)

    $deadline = (Get-Date).AddSeconds($ReadyTimeoutSeconds)
    $lastLength = -1
    $stableCount = 0
    while ((Get-Date) -lt $deadline) {
        if (-not (Test-Path -LiteralPath $Path)) { return $false }
        try {
            $stream = [IO.File]::Open($Path, 'Open', 'Read', 'None')
            $stream.Close()
        } catch {
            Start-Sleep -Milliseconds 500
            continue
        }
        $length = (Get-Item -LiteralPath $Path).Length
        if ($length -gt 0 -and $length -eq $lastLength) {
            $stableCount++
            if ($stableCount -ge 2) { return $true }
        } else {
            $stableCount = 0
            $lastLength = $length
        }
        Start-Sleep -Milliseconds 800
    }
    return $false
}

function Test-XlsxFile {
    param([string]$Path)
    try {
        Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
        $zip = [System.IO.Compression.ZipFile]::OpenRead($Path)
        try {
            $entry = $zip.GetEntry('xl/workbook.xml')
            return ($null -ne $entry)
        } finally {
            $zip.Dispose()
        }
    } catch {
        return $false
    }
}

# 关键步骤前后各写一行，出问题时一眼能看出断在哪一步（备份 / replace / 触发 Unity / 清理）
function Write-Step {
    param([string]$Name, [string]$Phase, [string]$Detail = '')
    $text = ('[STEP] {0} {1}' -f $Name, $Phase)
    if (-not [string]::IsNullOrWhiteSpace($Detail)) { $text += (' · ' + $Detail) }
    Write-Log 'INFO' $text
}

function Format-FileState {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path)) { return '不存在' }
    try {
        $item = Get-Item -LiteralPath $Path
        return ('{0:N0} 字节 / {1:yyyy-MM-dd HH:mm:ss}' -f $item.Length, $item.LastWriteTime)
    } catch {
        return '读取失败'
    }
}

# Chrome 撞名时会把 文本表.xlsx 变成 文本表 (1).xlsx，所以这里必须枚举全部匹配项，
# 而不是只取一个固定文件名。选择规则：最新修改 + 体积合理（≥ 最大候选的一半，避免挑到没下完的残片）。
function Select-CandidateFile {
    param([switch]$Quiet)

    $all = @(Get-ChildItem -LiteralPath $WatchDir -Filter $FileNamePattern -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notlike '~$*' } |
        Sort-Object LastWriteTime -Descending)

    if ($all.Count -eq 0) {
        if (-not $Quiet) { Write-Log 'INFO' "没有找到匹配 $FileNamePattern 的文件" }
        return $null
    }

    Write-Log 'INFO' "候选命中 $($all.Count) 个（$FileNamePattern）："
    foreach ($f in $all) {
        Write-Log 'INFO' ('  - {0} | {1:N0} 字节 | {2:yyyy-MM-dd HH:mm:ss}' -f $f.Name, $f.Length, $f.LastWriteTime)
    }

    $usable = @($all | Where-Object { $_.Length -gt 0 })
    if ($usable.Count -eq 0) {
        Write-Log 'WARN' '所有候选都是 0 字节（还在写入），本次跳过'
        return $null
    }

    $maxLength = ($usable | Measure-Object -Property Length -Maximum).Maximum
    $minReasonable = [math]::Max(100000, [math]::Floor($maxLength / 2))

    $chosen = $null
    foreach ($f in $usable) {
        if ($f.Length -lt $minReasonable) {
            Write-Log 'WARN' (' 跳过 {0}：{1:N0} 字节 < 合理下限 {2:N0}（疑似没下完/残片）' -f $f.Name, $f.Length, $minReasonable)
            continue
        }
        $chosen = $f
        break
    }
    if (-not $chosen) {
        $chosen = $usable[0]
        Write-Log 'WARN' (' 全部低于合理下限，兜底选最新的一项：{0}' -f $chosen.Name)
    }

    $skipped = @($all | Where-Object { $_.FullName -ne $chosen.FullName })
    if ($skipped.Count -gt 0) {
        Write-Log 'INFO' ('选中 {0}（{1:N0} 字节，{2:yyyy-MM-dd HH:mm:ss}）；其余 {3} 个同名缓存将在本次处理完成后归档' -f $chosen.Name, $chosen.Length, $chosen.LastWriteTime, $skipped.Count)
    } else {
        Write-Log 'INFO' ('选中 {0}（{1:N0} 字节，{2:yyyy-MM-dd HH:mm:ss}）' -f $chosen.Name, $chosen.Length, $chosen.LastWriteTime)
    }
    return $chosen
}

# 候选已经安全搬进 .incoming 之后，把下载目录里其余同名缓存移进 backups\downloads-archive，
# 否则 Chrome 下次继续加 (2)、(3)… 每跑一次就多一个撞名文件。
function Clear-DownloadSiblings {
    param([string]$Stamp)

    if (-not $DownloadsMode) { return }

    $siblings = @(Get-ChildItem -LiteralPath $WatchDir -Filter $FileNamePattern -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notlike '~$*' -and $_.Length -gt 0 } |
        Sort-Object LastWriteTime -Descending)

    if ($siblings.Count -eq 0) {
        Write-Log 'INFO' '下载目录里没有剩余的同名缓存'
        return
    }

    Write-Log 'INFO' "清理下载目录里的同名缓存：共 $($siblings.Count) 个"
    foreach ($f in $siblings) {
        $archivePath = Join-Path $DownloadsArchiveDir ('{0}-{1}' -f $Stamp, $f.Name)
        try {
            Move-Item -LiteralPath $f.FullName -Destination $archivePath -Force
            Write-Log 'INFO' (' 已归档 {0} -> {1}' -f $f.Name, $archivePath)
        } catch {
            try {
                Remove-Item -LiteralPath $f.FullName -Force
                Write-Log 'INFO' (' 归档失败（{0}），已删除 {1}' -f $_.Exception.Message, $f.Name)
            } catch {
                Write-Log 'WARN' (' 既不能归档也不能删除 {0}：{1}' -f $f.Name, $_.Exception.Message)
            }
        }
    }
}

function Test-EditorRunning {
    $lockFile = Join-Path $ProjectPath 'Temp\UnityLockfile'
    if (Test-Path -LiteralPath $lockFile) { return $true }

    try {
        $processes = Get-CimInstance -ClassName Win32_Process -Filter "Name = 'Unity.exe'" -ErrorAction Stop
        foreach ($process in $processes) {
            if ($process.CommandLine -and $process.CommandLine.IndexOf($ProjectPath, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                return $true
            }
        }
    } catch {
        # 拿不到命令行时只以 UnityLockfile 为准
    }
    return $false
}

# ---------------------------------------------------------------------------
# 编辑器内导表桥接
# 编辑器开着时不再要求用户关掉：把「该导表了」写成一个请求文件，编辑器里的
# TextTableEditorBridge 在下一个 tick 取走，在自己进程内跑 TextTablePipeline。
# 心跳文件用来判断桥接是否真的在线 —— 编辑器编译的是旧代码时没有心跳，就走旧行为。
# ---------------------------------------------------------------------------

function Get-EditorBridgeState {
    if (-not (Test-Path -LiteralPath $BridgeHeartbeat)) { return $null }
    try {
        $state = Get-Content -LiteralPath $BridgeHeartbeat -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($null -eq $state) { return $null }
        $timeMs = 0
        try { $timeMs = [double]$state.timeMs } catch { $timeMs = 0 }
        if ($timeMs -le 0) { return $null }
        $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $ageSeconds = ($nowMs - $timeMs) / 1000
        # 超过 15 秒没心跳就当桥接不在（编辑器关了 / 在编译 / 是旧代码）
        if ($ageSeconds -gt 15 -or $ageSeconds -lt -5) { return $null }
        $state | Add-Member -NotePropertyName ageSeconds -NotePropertyValue ([math]::Round($ageSeconds, 1)) -Force
        return $state
    } catch {
        return $null
    }
}

function Invoke-EditorBridgeRun {
    param(
        [string]$TablePath,
        [int]$TimeoutSeconds,
        [string]$LogPath = '',
        [string]$SourceFile = ''
    )

    if (-not (Test-Path -LiteralPath $BridgeDir)) {
        New-Item -ItemType Directory -Force -Path $BridgeDir | Out-Null
    }

    $requestId = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
    $requestPath = Join-Path $BridgeDir ('request-' + $requestId + '.json')
    $resultPath = Join-Path $BridgeDir ('result-' + $requestId + '.json')

    $request = [ordered]@{
        id             = $requestId
        tablePath      = $TablePath
        requestedAt    = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
        timeoutSeconds = $TimeoutSeconds
    }
    [IO.File]::WriteAllText($requestPath, ($request | ConvertTo-Json -Depth 4), (New-Object System.Text.UTF8Encoding($false)))
    Write-Log 'INFO' ('已投递编辑器内导表请求：' + $requestId)

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $nextHeartbeat = (Get-Date).AddSeconds(10)
    $waitStartedAt = Get-Date
    $result = $null
    $missedHeartbeats = 0
    $bridgeGone = $false
    while ((Get-Date) -lt $deadline) {
        if (Test-Path -LiteralPath $resultPath) {
            try {
                $result = Get-Content -LiteralPath $resultPath -Raw -Encoding UTF8 | ConvertFrom-Json
            } catch {
                $result = $null
            }
            if ($result) { break }
        }
        # 编辑器关掉/崩掉时心跳会停：连续 6 秒没有心跳就别耗到超时，直接放弃
        if (Get-EditorBridgeState) {
            $missedHeartbeats = 0
        } else {
            $missedHeartbeats++
            if ($missedHeartbeats -ge 12) {
                $bridgeGone = $true
                break
            }
        }
        if ((Get-Date) -ge $nextHeartbeat) {
            $nextHeartbeat = (Get-Date).AddSeconds(10)
            try { Write-Heartbeat -Event 'processing-editor' -File $SourceFile } catch { }
        }
        Start-Sleep -Milliseconds 500
    }

    if (Test-Path -LiteralPath $requestPath) { Remove-Item -LiteralPath $requestPath -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $resultPath) { Remove-Item -LiteralPath $resultPath -Force -ErrorAction SilentlyContinue }

    $lines = @()
    if (-not $result) {
        $ok = $false
        if ($bridgeGone) {
            $message = '编辑器心跳消失（编辑器被关闭或崩溃），本次放弃'
            $lines += $message
            Write-Log 'ERROR' $message
        } else {
            $message = ('编辑器内导表超时（{0} 秒内没有拿到结果）' -f $TimeoutSeconds)
            $lines += $message
            $lines += '可能原因：编辑器在编译 / 处于 Play 模式 / 桥接被停用 / 编辑器无响应'
            Write-Log 'ERROR' $message
        }
        $elapsedMs = [int]((Get-Date) - $waitStartedAt).TotalMilliseconds
    } else {
        $ok = [bool]$result.ok
        $message = [string]$result.message
        $elapsedMs = 0
        try { $elapsedMs = [int]$result.elapsedMs } catch { $elapsedMs = 0 }
        if ($ok) {
            $lines += ('编辑器内导表成功（耗时 {0}ms）' -f $elapsedMs)
            Write-Log 'INFO' ('编辑器内导表成功，耗时 ' + $elapsedMs + 'ms')
        } else {
            $lines += ('编辑器内导表失败：' + $message)
            Write-Log 'ERROR' ('编辑器内导表失败：' + $message)
        }
        if ($result.jsonSize) {
            $lines += ('产物 {0}（{1} 字节）' -f $result.jsonPath, $result.jsonSize)
        }
    }

    if (-not [string]::IsNullOrWhiteSpace($LogPath)) {
        try { Set-Content -LiteralPath $LogPath -Value $lines -Encoding UTF8 } catch { }
    }

    return [pscustomobject]@{
        Ok        = $ok
        ExitCode  = $(if ($ok) { 0 } else { 1 })
        Message   = $message
        ElapsedMs = $elapsedMs
        Raw       = $result
    }
}

function Test-UnityLogHasError {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path)) { return $false }

    $patterns = @('文本表更新失败', 'error CS', '[Error]', 'Exception:')
    $lines = Get-Content -LiteralPath $Path -Tail 300 -ErrorAction SilentlyContinue
    foreach ($line in $lines) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        foreach ($pattern in $patterns) {
            if ($line.IndexOf($pattern, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
        }
    }
    return $false
}

function Remove-OldTableBackups {
    $items = @(Get-ChildItem -LiteralPath $BackupDir -Filter '文本表-*.xlsx' -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notlike '文本表-failed-*' } |
        Sort-Object LastWriteTime -Descending)
    if ($items.Count -gt $KeepBackups) {
        $items | Select-Object -Skip $KeepBackups | ForEach-Object {
            Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
        }
    }
}

function Move-FailedSource {
    param([string]$SourceFile, [string]$Stamp)

    $baseName = [IO.Path]::GetFileNameWithoutExtension($TargetFileName)
    $failedPath = Join-Path $BackupDir ('{0}-failed-{1}.xlsx' -f $baseName, $Stamp)
    Write-Step '归档失败输入' '前' "源=$SourceFile；目标=$failedPath"
    try {
        Move-Item -LiteralPath $SourceFile -Destination $failedPath -Force
        Write-Step '归档失败输入' '后' ('已移动：' + $failedPath)
    } catch {
        Write-Log 'WARN' "归档失败输入失败：$($_.Exception.Message)"
    }
}

function Restore-FromBackup {
    param([string]$DestFile, [string]$BackupFile)

    if (-not [string]::IsNullOrWhiteSpace($BackupFile) -and (Test-Path -LiteralPath $BackupFile)) {
        Write-Step '回滚' '前' ('目标={0}（{1}）；备份={2}' -f $DestFile, (Format-FileState $DestFile), $BackupFile)
        Copy-Item -LiteralPath $BackupFile -Destination $DestFile -Force
        Write-Step '回滚' '后' ('目标现在是 ' + (Format-FileState $DestFile))
        Write-Log 'WARN' "已用备份还原：$DestFile <- $BackupFile"
        return '已回滚到备份'
    }
    Remove-Item -LiteralPath $DestFile -Force -ErrorAction SilentlyContinue
    Write-Log 'WARN' '没有旧版本备份，已删除新覆盖的文本表'
    return '无旧版本备份，已删除新表'
}

# 把下载目录里的文件搬进 <TargetDir>\.incoming，后面与 -Apply 完全一致
function Move-ToIncoming {
    param([string]$SourceFile)

    if (-not (Test-Path -LiteralPath $IncomingDir)) {
        New-Item -ItemType Directory -Force -Path $IncomingDir | Out-Null
    }
    $dest = Join-Path $IncomingDir $TargetFileName

    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            Move-Item -LiteralPath $SourceFile -Destination $dest -Force
            return $dest
        } catch {
            Start-Sleep -Milliseconds 700
        }
    }

    # 跨卷或占用时退化为复制 + 删源
    try {
        Copy-Item -LiteralPath $SourceFile -Destination $dest -Force
        Remove-Item -LiteralPath $SourceFile -Force -ErrorAction SilentlyContinue
        return $dest
    } catch {
        Write-Log 'ERROR' "搬运到 .incoming 失败：$($_.Exception.Message)"
        return ''
    }
}

function Test-IsInIncoming {
    param([string]$Path)
    try {
        $dir = (Resolve-Path -LiteralPath (Split-Path -Parent $Path)).ProviderPath.TrimEnd('\')
        $expected = (Resolve-Path -LiteralPath $IncomingDir).ProviderPath.TrimEnd('\')
        return ($dir -eq $expected)
    } catch {
        return $false
    }
}

function Invoke-PipelineForFile {
    param([string]$SourceFile)

    $destFile = Join-Path $TargetDir $TargetFileName
    Write-Step '处理入口' '前' ('源={0}（{1}）；目标={2}（{3}）' -f $SourceFile, (Format-FileState $SourceFile), $destFile, (Format-FileState $destFile))

    if (-not (Wait-ForStableFile -Path $SourceFile)) {
        Write-Log 'WARN' '文件在超时时间内没有稳定下来（可能还在写入），本次跳过'
        Write-State -Stage 'wait' -Result 'skipped' -Message '文件未稳定' -File $SourceFile
        return 2
    }

    if (-not (Test-XlsxFile -Path $SourceFile)) {
        Write-Log 'WARN' '文件不是有效的 xlsx（缺少 xl/workbook.xml），跳过'
        Write-State -Stage 'check' -Result 'skipped' -Message '不是有效 xlsx' -File $SourceFile
        return 2
    }

    $sourceHash = (Get-FileHash -LiteralPath $SourceFile -Algorithm SHA256).Hash
    $alreadyInIncoming = Test-IsInIncoming -Path $SourceFile
    Write-Step '处理入口' '后' ('稳定且是有效 xlsx；hash={0}；是否已在 .incoming={1}' -f $sourceHash, $alreadyInIncoming)

    # 内容去重已关闭：同一个文件重复导出也照常覆盖并重新导表。
    # 理由：在线文档改完再导出时，内容可能一字不差（只改了格式/批注/被忽略的 Sheet），
    # 用户期望「点一次就导一次」。静默跳过只会让人以为管线没反应，反而要去猜。
    if ($DownloadsMode) {
        Write-Log 'INFO' '内容去重已关闭：每次导出都会覆盖并重新导表'

        if (-not $alreadyInIncoming) {
            Write-Step '搬入 .incoming' '前' $SourceFile
            $moved = Move-ToIncoming -SourceFile $SourceFile
            if ([string]::IsNullOrWhiteSpace($moved)) {
                Write-State -Stage 'move' -Result 'failed' -Message '搬运到 .incoming 失败' -File $SourceFile -ExitCode 1 -SourceHash $sourceHash
                return 1
            }
            Write-Step '搬入 .incoming' '后' ('{0}（{1}）' -f $moved, (Format-FileState $moved))
            $SourceFile = $moved
        }

        # 候选已安全进入 .incoming。常驻监听模式下要把其余同名缓存全部归档，
        # 避免 Chrome 继续生成 (2)、(3)…；native 桥接模式下每次下载都已被宿主搬走，
        # 清理反而会误归档「刚刚完成、还没被宿主处理」的第二次导出。
        Write-Step '清理下载同名缓存' '前' ('下载目录=' + $WatchDir + '；skip=' + [bool]$SkipSiblingCleanup)
        if ($SkipSiblingCleanup) {
            Write-Log 'INFO' 'native 桥接模式：跳过下载目录同名缓存清理'
        } else {
            Clear-DownloadSiblings -Stamp (Get-Date -Format 'yyyyMMdd-HHmmss')
        }
        $remaining = @(Get-ChildItem -LiteralPath $WatchDir -Filter $FileNamePattern -File -ErrorAction SilentlyContinue).Count
        Write-Step '清理下载同名缓存' '后' ('下载目录剩余匹配=' + $remaining)
    }

    if ($Apply) {
        $expectedSourceDir = (Join-Path (Resolve-Path -LiteralPath $TargetDir).ProviderPath '.incoming').TrimEnd('\')
        $actualSourceDir = (Resolve-Path -LiteralPath (Split-Path -Parent $SourceFile)).ProviderPath.TrimEnd('\')
        if ($actualSourceDir -ne $expectedSourceDir) {
            Write-Log 'ERROR' "-Apply 只接受 <TargetDir>\.incoming 里的文件，当前来源：$actualSourceDir"
            Write-State -Stage 'check' -Result 'failed' -Message '-Apply 来源目录不是 .incoming' -File $SourceFile -ExitCode 1
            return 1
        }
    }

    # 安全门禁：ExcelPipeline.PrepareExcelPath() 会读源目录顶层所有 .xls / .xlsx / .xlsm
    $otherExcel = @(Get-ChildItem -LiteralPath $TargetDir -File -ErrorAction SilentlyContinue |
        Where-Object {
            $_.Extension -in @('.xls', '.xlsx', '.xlsm') -and
            $_.Name -notlike '~$*' -and
            $_.FullName -ne $destFile
        })
    if ($otherExcel.Count -gt 0) {
        Write-Log 'ERROR' '源目录里还有别的 Excel 文件，管线会把它们一起读进来，已拒绝：'
        $otherExcel | ForEach-Object { Write-Log 'ERROR' ('  - ' + $_.FullName) }
        Write-State -Stage 'gate' -Result 'failed' -Message '源目录存在多余 Excel 文件' -File $SourceFile -ExitCode 1
        return 1
    }

    # Resolve-UnityExe 挪到编辑器检查之后：走编辑器桥接时根本用不到 Unity.exe，
    # 没必要因为它不在就提前失败。
    $resolvedUnity = ''

    Write-Step '编辑器检查' '前' $ProjectPath
    $useEditorBridge = $false
    if (Test-EditorRunning) {
        $bridgeState = $null
        if (-not $DisableEditorBridge) {
            $bridgeState = Get-EditorBridgeState
        }
        if ($bridgeState -and $bridgeState.enabled) {
            # 编辑器开着，但里面有桥接在线：本次不要求关编辑器，改由编辑器进程内导表
            $useEditorBridge = $true
            Write-Log 'INFO' ('编辑器正在运行，编辑器内桥接在线（心跳 {0} 秒前，pid={1}）：本次由编辑器进程内导表，无需关闭编辑器' -f $bridgeState.ageSeconds, $bridgeState.pid)
            if ($bridgeState.busy) { Write-Log 'WARN' '桥接正在处理上一次请求，本次会排队等待' }
            if ($bridgeState.isPlaying) { Write-Log 'WARN' '编辑器处于 Play 模式，桥接会等退出 Play 后再导表' }
        } else {
            Write-Log 'WARN' 'Unity 编辑器正在运行（UnityLockfile 或 Unity.exe 命令行匹配工程），本次不覆盖、不导表'
            if ($DisableEditorBridge) {
                Write-Log 'WARN' '本次显式带了 -DisableEditorBridge'
            } elseif ($bridgeState) {
                Write-Log 'WARN' '（检测到心跳，但桥接被停用：游戏/文本表桥接/启用 可重新打开）'
            } else {
                Write-Log 'WARN' '（没有检测到编辑器内桥接心跳：编辑器里可能是旧代码，需要让它重新编译一次）'
            }
            if ($SkipSiblingCleanup) {
                Write-Log 'WARN' 'native 桥接模式：队列 worker 会自动等编辑器关闭并补跑 pending.json，不需要手动 -Once'
            } elseif ($ApplyFlow) {
                $rerunArgs = $(if ($DownloadsMode) { "-FromDownloads '$FromDownloads'" } else { '-Apply' })
                Write-Log 'WARN' "关掉编辑器后补跑：powershell -ExecutionPolicy Bypass -File .\Watch-DocPipeline.ps1 $rerunArgs -Once"
            } else {
                Write-Log 'WARN' '关掉编辑器后补跑：powershell -ExecutionPolicy Bypass -File .\Watch-DocPipeline.ps1 -Once'
            }
            Write-Step '编辑器检查' '后' ('被占用，跳过；文件保留在 {0}（{1}）；pending={2}' -f $SourceFile, (Format-FileState $SourceFile), $PendingFile)
            Write-State -Stage 'waiting-editor' -Result 'skipped' -Message '编辑器占用工程' -File $SourceFile
            $SourceFile | ConvertTo-Json | Set-Content -LiteralPath $PendingFile -Encoding UTF8
            return 3
        }
    }
    Write-Step '编辑器检查' '后' $(if ($useEditorBridge) { '编辑器占用，改走编辑器内桥接' } else { '未占用，继续' })

    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backupFile = ''

    if ($ApplyFlow) {
        Write-Step '备份旧表' '前' ('备份目录={0}；目标={1}（{2}）' -f $BackupDir, $destFile, (Format-FileState $destFile))
        if (Test-Path -LiteralPath $destFile) {
            $baseName = [IO.Path]::GetFileNameWithoutExtension($TargetFileName)
            $backupFile = Join-Path $BackupDir ('{0}-{1}.xlsx' -f $baseName, $stamp)
            Copy-Item -LiteralPath $destFile -Destination $backupFile -Force
            Write-Log 'INFO' "已备份旧表：$backupFile"
            Remove-OldTableBackups
        } else {
            Write-Log 'WARN' '目标位置没有旧表，本次无法回滚（首次导入）'
        }
        Write-Step '备份旧表' '后' ('备份文件={0}（{1}）' -f $backupFile, (Format-FileState $backupFile))
        Write-State -Stage 'backup' -Result 'ok' -Message '已备份旧表' -File $SourceFile -Backup $backupFile -SourceHash $sourceHash

        $tempDest = Join-Path $TargetDir ('.apply-' + $stamp + '.tmp')
        Write-Step '覆盖(Replace)' '前' ('临时={0}；目标当前={1}' -f $tempDest, (Format-FileState $destFile))
        try {
            Copy-Item -LiteralPath $SourceFile -Destination $tempDest -Force
            $sourceHash = (Get-FileHash -LiteralPath $SourceFile -Algorithm SHA256).Hash
            $tempHash = (Get-FileHash -LiteralPath $tempDest -Algorithm SHA256).Hash
            if ($sourceHash -ne $tempHash) {
                throw '复制后 SHA256 不一致'
            }
            if (Test-Path -LiteralPath $destFile) {
                # 同卷原子替换；不支持时退化为复制 + 删临时文件
                try {
                    [IO.File]::Replace($tempDest, $destFile, [NullString]::Value, $true)
                    Write-Log 'INFO' '覆盖方式：[IO.File]::Replace 成功'
                } catch {
                    Write-Log 'WARN' ("[IO.File]::Replace 失败，退化为 Copy-Item：{0}" -f $_.Exception.Message)
                    Copy-Item -LiteralPath $tempDest -Destination $destFile -Force
                    Remove-Item -LiteralPath $tempDest -Force -ErrorAction SilentlyContinue
                }
            } else {
                Move-Item -LiteralPath $tempDest -Destination $destFile
                Write-Log 'INFO' '目标原本不存在，已直接 Move-Item 落地'
            }
        } catch {
            Remove-Item -LiteralPath $tempDest -Force -ErrorAction SilentlyContinue
            Write-Log 'ERROR' "覆盖文本表失败：$($_.Exception.Message)"
            $rollbackMessage = Restore-FromBackup -DestFile $destFile -BackupFile $backupFile
            Move-FailedSource -SourceFile $SourceFile -Stamp $stamp
            Write-State -Stage 'apply' -Result 'failed' -Message ('覆盖失败：' + $_.Exception.Message + '；' + $rollbackMessage) -File $destFile -ExitCode 1 -Backup $backupFile -Rollback $true -SourceHash $sourceHash
            return 1
        }
        Write-Step '覆盖(Replace)' '后' ('目标现在 ' + (Format-FileState $destFile))
        Write-Log 'INFO' "已覆盖：$destFile"
        Write-State -Stage 'apply' -Result 'ok' -Message '已覆盖文本表' -File $destFile -Backup $backupFile -SourceHash $sourceHash
    } else {
        if (Test-Path -LiteralPath $destFile) {
            $baseName = [IO.Path]::GetFileNameWithoutExtension($TargetFileName)
            $backupFile = Join-Path $ArchiveDir ('{0}-{1}.xlsx' -f $baseName, $stamp)
            Copy-Item -LiteralPath $destFile -Destination $backupFile -Force
            Write-Log 'INFO' "已备份旧表：$backupFile"
        } else {
            Write-Log 'WARN' '目标位置没有旧表，本次无法回滚（首次导入）'
        }
        try {
            Copy-Item -LiteralPath $SourceFile -Destination $destFile -Force
            $sourceHash = (Get-FileHash -LiteralPath $SourceFile -Algorithm SHA256).Hash
            $destHash = (Get-FileHash -LiteralPath $destFile -Algorithm SHA256).Hash
            if ($sourceHash -ne $destHash) { throw '复制后 SHA256 不一致' }
        } catch {
            Write-Log 'ERROR' "复制到源目录失败：$($_.Exception.Message)"
            $rollbackMessage = Restore-FromBackup -DestFile $destFile -BackupFile $backupFile
            Move-FailedSource -SourceFile $SourceFile -Stamp $stamp
            Write-State -Stage 'apply' -Result 'failed' -Message ('复制失败：' + $_.Exception.Message + '；' + $rollbackMessage) -File $destFile -ExitCode 1 -Backup $backupFile -Rollback $true
            return 1
        }
        Move-Item -LiteralPath $SourceFile -Destination (Join-Path $ArchiveDir ((Split-Path -Leaf $SourceFile))) -Force
        Write-Log 'INFO' "已复制到源目录：$destFile"
        Write-State -Stage 'apply' -Result 'ok' -Message '已复制到源目录' -File $destFile -Backup $backupFile
    }

    $jsonPath = Join-Path $ProjectPath 'Assets\ResourcesRaw\TextData\TextTableData.json'
    $jsonBefore = [DateTime]::MinValue
    if (Test-Path -LiteralPath $jsonPath) {
        $jsonBefore = (Get-Item -LiteralPath $jsonPath).LastWriteTime
    }

    $startedAt = Get-Date
    $unityLogPath = Join-Path $LogDir ('unity-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
    $argumentLine = '-batchmode -quit -projectPath "{0}" -executeMethod {1} -logFile "{2}"' -f $ProjectPath, $Method, $unityLogPath

    $exitCode = -1
    $finished = $false
    $bridgeFailure = ''

    if ($useEditorBridge) {
        # 编辑器开着：不再另起 Unity 实例（同工程不允许），把请求交给编辑器进程内的桥接
        Write-Step '触发导表(编辑器内)' '前' ('table={0}；超时={1} 秒' -f (Format-FileState $destFile), $EditorBridgeTimeout)
        $bridgeResult = Invoke-EditorBridgeRun -TablePath $destFile -TimeoutSeconds $EditorBridgeTimeout -LogPath $unityLogPath -SourceFile $SourceFile
        $exitCode = $bridgeResult.ExitCode
        $finished = $true
        if (-not $bridgeResult.Ok) { $bridgeFailure = $bridgeResult.Message }
        Write-Step '触发导表(编辑器内)' '后' ('ok={0}；退出码={1}；耗时={2}ms' -f $bridgeResult.Ok, $exitCode, $bridgeResult.ElapsedMs)
    } else {
    $resolvedUnity = Resolve-UnityExe
    if ([string]::IsNullOrWhiteSpace($resolvedUnity)) {
        Write-Log 'ERROR' "找不到 Unity.exe（工程版本：$ProjectPath）。用 -UnityExe 指定，或设置环境变量 UNITY_EXE"
        Write-State -Stage 'resolve-unity' -Result 'failed' -Message '找不到 Unity.exe' -File $SourceFile -ExitCode 1
        return 1
    }

    Write-Step '触发 Unity' '前' ('exe={0}；json={1}（{2}）' -f $resolvedUnity, $jsonPath, (Format-FileState $jsonPath))
    Write-Log 'INFO' "启动 Unity 批处理：$resolvedUnity"
    Write-Log 'INFO' "参数：$argumentLine"

    try {
        # 不用 Start-Process：PowerShell 5.1 在环境变量存在「仅大小写不同」的重复项
        # （本机 HTTP_PROXY/http_proxy、HTTPS_PROXY/https_proxy）时会抛
        # 「已添加项。字典中的关键字…」，导致 Unity 根本没被启动。
        # .NET Process.Start 直接走 Win32 CreateProcess，不受这个字典问题影响。
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $resolvedUnity
        $psi.Arguments = $argumentLine
        $psi.WorkingDirectory = $ProjectPath
        $psi.CreateNoWindow = $true
        # 自测用的假 Unity 是 .cmd/.bat，必须走 shell 关联；真实 Unity.exe 直接 CreateProcess
        $psi.UseShellExecute = ($resolvedUnity -notmatch '\.exe$')
        $process = [System.Diagnostics.Process]::Start($psi)
        # Unity 批处理可能跑很久：轮询等待，每 30 秒刷新一次心跳，
        # 避免侧边栏把「正在导表」误判成「进程没在跑」
        $deadline = (Get-Date).AddSeconds($UnityTimeoutSeconds)
        $nextUnityHeartbeat = (Get-Date).AddSeconds(30)
        while (-not $process.HasExited) {
            if ((Get-Date) -ge $deadline) { break }
            Start-Sleep -Seconds 2
            if ((Get-Date) -ge $nextUnityHeartbeat) {
                $nextUnityHeartbeat = (Get-Date).AddSeconds(30)
                Write-Heartbeat -Event 'processing-unity' -File $SourceFile
            }
        }
        $finished = $process.HasExited
        if ($finished) { $process.WaitForExit(); $exitCode = $process.ExitCode }
    } catch {
        Write-Log 'ERROR' "启动 Unity 失败：$($_.Exception.Message)"
        Write-State -Stage 'unity' -Result 'failed' -Message ('启动 Unity 失败：' + $_.Exception.Message) -File $destFile -ExitCode 1 -UnityLog $unityLogPath -Backup $backupFile -Rollback $false
        if ($ApplyFlow) { Move-FailedSource -SourceFile $SourceFile -Stamp $stamp }
        return 1
    }
    Write-Step '触发 Unity' '后' ('finished={0}；exitCode={1}；unityLog={2}' -f $finished, $exitCode, $unityLogPath)
    }

    if (-not $finished) {
        Write-Log 'ERROR' "Unity 超过 $UnityTimeoutSeconds 秒未结束，强制结束进程"
        try { if ($process) { $process.Kill() } } catch { }
    }

    $errorReason = ''
    if (-not [string]::IsNullOrWhiteSpace($bridgeFailure)) {
        $errorReason = '编辑器内导表失败：' + $bridgeFailure
    } elseif (-not $finished) {
        $errorReason = "Unity 超过 $UnityTimeoutSeconds 秒未结束（已强制结束）"
    } elseif ($exitCode -ne 0) {
        $errorReason = "Unity 退出码 $exitCode"
    } elseif (-not (Test-Path -LiteralPath $jsonPath)) {
        $errorReason = '没有生成 TextTableData.json'
    } elseif (Test-UnityLogHasError -Path $unityLogPath) {
        $errorReason = 'Unity 日志出现错误关键字'
    }

    if ($errorReason -ne '') {
        $logTail = ''
        if (Test-Path -LiteralPath $unityLogPath) {
            # 只摘真正有用的行：退出前 Unity 会打印一大段 MemoryLeaks 转储，直接取尾部毫无信息量。
            $errorLines = @(Get-Content -LiteralPath $unityLogPath -ErrorAction SilentlyContinue |
                Where-Object { $_ -match 'error CS|Exception|\[Error\]|导表失败' } |
                Where-Object { $_ -notmatch 'Debug:LogError|StackTraceUtility|UnityEngine\.Debug:Log' })
            if ($errorLines.Count -gt 0) {
                $logTail = ($errorLines | Select-Object -Last 2) -join ' | '
            } else {
                $logTail = (Get-Content -LiteralPath $unityLogPath -Tail 3 -ErrorAction SilentlyContinue) -join ' | '
            }
            if ($logTail.Length -gt 600) { $logTail = $logTail.Substring(0, 600) + '…' }
            Write-Log 'ERROR' "Unity 错误摘要：$logTail"
            Write-Log 'ERROR' "完整日志：$unityLogPath"
        }
        Write-Log 'ERROR' "导表失败：$errorReason"

        $rollbackMessage = '未回滚'
        if ($ApplyFlow) {
            $rollbackMessage = Restore-FromBackup -DestFile $destFile -BackupFile $backupFile
            Move-FailedSource -SourceFile $SourceFile -Stamp $stamp
        }

        $message = $errorReason + '；' + $rollbackMessage
        if ($logTail) { $message += '；错误摘要：' + $logTail }
        Write-State -Stage 'rollback' -Result 'failed' -Message $message -File $destFile -ExitCode 1 -UnityLog $unityLogPath -Backup $backupFile -Rollback ([bool]$ApplyFlow) -SourceHash $sourceHash
        return 1
    }

    $jsonAfter = Get-Item -LiteralPath $jsonPath
    if ($jsonAfter.LastWriteTime -lt $startedAt) {
        Write-Log 'WARN' "TextTableData.json 时间戳没有刷新（{0}），但 Unity 退出码为 0，按成功处理" -f $jsonAfter.LastWriteTime
    }

    if ($ApplyFlow) {
        Write-Step '清理 .incoming' '前' ('{0}（{1}）；目标={2}（{3}）' -f $SourceFile, (Format-FileState $SourceFile), $destFile, (Format-FileState $destFile))
        Remove-Item -LiteralPath $SourceFile -Force -ErrorAction SilentlyContinue
        Write-Step '清理 .incoming' '后' ('文件是否还在={0}；备份保留在 {1}' -f (Test-Path -LiteralPath $SourceFile), $BackupDir)
    }

    Write-Log 'INFO' ('更新完成：{0}（{1:N0} 字节）' -f $jsonPath, $jsonAfter.Length)
    Write-State -Stage 'done' -Result 'ok' -Message '文本表已更新' -File $destFile -ExitCode 0 -UnityLog $unityLogPath -Backup $backupFile -SourceHash $sourceHash
    return 0
}

function Invoke-PendingIfAny {
    if (-not (Test-Path -LiteralPath $PendingFile)) { return $null }

    try {
        $pendingPath = [string](Get-Content -LiteralPath $PendingFile -Raw | ConvertFrom-Json)
    } catch {
        Write-Log 'WARN' 'pending.json 解析失败，已清理'
        Remove-Item -LiteralPath $PendingFile -Force -ErrorAction SilentlyContinue
        return $null
    }

    if ([string]::IsNullOrWhiteSpace($pendingPath) -or -not (Test-Path -LiteralPath $pendingPath)) {
        Remove-Item -LiteralPath $PendingFile -Force -ErrorAction SilentlyContinue
        return $null
    }

    if (Test-EditorRunning) { return $null }

    Write-Log 'INFO' "发现上次跳过的文件，先补跑：$pendingPath"
    Remove-Item -LiteralPath $PendingFile -Force
    return (Invoke-PipelineForFile -SourceFile $pendingPath)
}

$modeText = $(if ($DownloadsMode) {
        'Downloads（默认下载目录 -> 搬进 .incoming -> 备份 -> 覆盖 -> 导表，失败回滚）'
    } elseif ($Apply) {
        'Apply（.incoming -> 备份 -> 覆盖 -> 导表，失败回滚）'
    } else {
        '缓冲（_downloads -> 复制到源目录 -> 导表）'
    })
Write-Log 'INFO' ('运行模式：' + $modeText)
Write-Log 'INFO' "监听目录：$WatchDir"
Write-Log 'INFO' "目标目录：$TargetDir"
Write-Log 'INFO' "备份目录（实际路径）：$BackupDir"
Write-Log 'INFO' "归档目录（实际路径）：$ArchiveDir"
Write-Log 'INFO' "下载归档目录（实际路径）：$DownloadsArchiveDir"
Write-Log 'INFO' "暂存目录（实际路径）：$IncomingDir"
Write-Log 'INFO' "日志目录（实际路径）：$LogDir"
Write-Log 'INFO' "Unity 工程：$ProjectPath"
Write-Log 'INFO' "心跳文件：$HeartbeatFile"
if ($ExactSource) { Write-Log 'INFO' "精确来源文件：$SourceFile" }
if ($SkipSiblingCleanup) { Write-Log 'INFO' '触发来源：扩展 Native Messaging 桥接（一次性处理，无需常驻监听）' }
Write-Heartbeat -Event 'start'

$pendingCode = Invoke-PendingIfAny

if ($Once) {
    Write-Heartbeat -Event 'once-idle'
    if ($null -ne $pendingCode) {
        Write-Log 'INFO' "补跑退出码：$pendingCode"
        Write-Heartbeat -Event 'once-done' -Code ([int]$pendingCode)
        exit [int]$pendingCode
    }

    $candidateFile = ''
    if ($ExactSource) {
        # native 桥接：一次下载对应一个 staging 文件，跳过候选挑选，避免挑到上一次的缓存
        $candidateFile = (Resolve-Path -LiteralPath $SourceFile).ProviderPath
        Write-Log 'INFO' "精确来源（-SourceFile）：$candidateFile"
    } else {
        $candidate = Select-CandidateFile
        if (-not $candidate) {
            Write-Heartbeat -Event 'once-no-candidate' -Code 2
            exit 2
        }
        $candidateFile = $candidate.FullName
    }
    Write-Heartbeat -Event 'once-processing' -File $candidateFile
    $code = Invoke-PipelineForFile -SourceFile $candidateFile
    Write-Heartbeat -Event 'once-done' -Code $code -File $candidateFile
    Write-Log 'INFO' "退出码：$code"
    exit $code
}

$watcher = New-Object System.IO.FileSystemWatcher
$watcher.Path = $WatchDir
$watcher.Filter = $FileNamePattern
$watcher.IncludeSubdirectories = $false
$watcher.NotifyFilter = [System.IO.NotifyFilters]'FileName, LastWrite, Size'
$watcher.EnableRaisingEvents = $true

$queue = New-Object System.Collections.Queue
$onChange = {
    param($sender, $eventArgs)
    $queue.Enqueue($eventArgs.FullPath)
}
$subscriptions = @(
    Register-ObjectEvent -InputObject $watcher -EventName Created -Action $onChange
    Register-ObjectEvent -InputObject $watcher -EventName Changed -Action $onChange
    Register-ObjectEvent -InputObject $watcher -EventName Renamed -Action $onChange
)

function Stop-Watching {
    foreach ($subscription in $subscriptions) {
        Unregister-Event -SubscriptionId $subscription.Id -ErrorAction SilentlyContinue
    }
    $watcher.EnableRaisingEvents = $false
    $watcher.Dispose()
}

Write-Log 'INFO' '开始监听（Ctrl+C 结束）'

$lastSignature = ''
$lastRunAt = [DateTime]::MinValue
$nextPendingCheck = Get-Date
$nextHeartbeatAt = (Get-Date).AddSeconds(30)
Write-Heartbeat -Event 'watching'

try {
    while ($true) {
        Start-Sleep -Milliseconds 1000

        # 常驻时每 30 秒刷新一次心跳，侧边栏据此判断进程还在不在（读不到进程，只能看心跳时间）
        if ((Get-Date) -ge $nextHeartbeatAt) {
            $nextHeartbeatAt = (Get-Date).AddSeconds(30)
            Write-Heartbeat -Event 'idle'
        }

        if ((Get-Date) -ge $nextPendingCheck) {
            $nextPendingCheck = (Get-Date).AddSeconds(5)
            if (Test-Path -LiteralPath $PendingFile) { Invoke-PendingIfAny }
        }

        if ($queue.Count -eq 0) { continue }
        while ($queue.Count -gt 0) { [void]$queue.Dequeue() }

        $candidate = Select-CandidateFile -Quiet
        if (-not $candidate) { continue }

        $signature = '{0}|{1}|{2}' -f $candidate.FullName, $candidate.LastWriteTimeUtc.Ticks, $candidate.Length
        if ($signature -eq $lastSignature) {
            Write-Log 'INFO' '文件没有变化，跳过重复事件'
            continue
        }

        # 5 秒最小间隔：把一阵突发事件合并成最后一次
        $elapsed = ((Get-Date) - $lastRunAt).TotalSeconds
        if ($lastRunAt -ne [DateTime]::MinValue -and $elapsed -lt $MinApplyIntervalSeconds) {
            $waitSeconds = [math]::Ceiling($MinApplyIntervalSeconds - $elapsed)
            Write-Log 'INFO' "距上次处理不足 $MinApplyIntervalSeconds 秒，等待 $waitSeconds 秒后只处理最后一次"
            Start-Sleep -Seconds $waitSeconds
            while ($queue.Count -gt 0) { [void]$queue.Dequeue() }
            $candidate = Select-CandidateFile -Quiet
            if (-not $candidate) { continue }
            $signature = '{0}|{1}|{2}' -f $candidate.FullName, $candidate.LastWriteTimeUtc.Ticks, $candidate.Length
            if ($signature -eq $lastSignature) { continue }
        }

        $lastSignature = $signature
        $lastRunAt = Get-Date
        Write-Heartbeat -Event 'processing' -File $candidate.FullName
        $code = Invoke-PipelineForFile -SourceFile $candidate.FullName
        Write-Heartbeat -Event 'done' -Code $code -File $candidate.FullName
        Write-Log 'INFO' "本次退出码：$code"
    }
} finally {
    Write-Heartbeat -Event 'stopped'
    Stop-Watching
}
