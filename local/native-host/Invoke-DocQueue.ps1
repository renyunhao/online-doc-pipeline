#Requires -Version 5.1
<#
.SYNOPSIS
    在线文档生产线的本机管线队列 worker（由 DocNativeHost.ps1 拉起，不需要用户手动运行）。

.DESCRIPTION
    每次浏览器下载完成，宿主会在 queue\ 里放一条请求。本 worker：
      1) 用命名 Mutex 保证只有一个实例，严格串行处理，避免两个 Unity 批处理同时改表；
      2) 按请求里的 pipelineId 找管线（pipelines\<id>\pipeline.json），在受控环境变量下执行入口脚本；
      3) 把退出码 + state.json 写成 logs\native-runs.jsonl / native-last-run.json，供扩展查询；
      4) 管线返回 3（暂缓）时自动等待并补跑：texttable 管线等编辑器关闭，其它管线按固定间隔重试；
      5) 队列空闲 60 秒后自行退出；下次下载会由宿主重新拉起。

    它只在「有下载事件」期间存在，不是常驻监听进程，也不注册任何计划任务。
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Continue'

$NativeDir     = $PSScriptRoot
$LocalDir      = Split-Path -Parent $NativeDir
$Root          = Split-Path -Parent $LocalDir
$LogDir        = Join-Path $Root 'logs'
$QueueDir      = Join-Path $NativeDir 'queue'
$FailedDir     = Join-Path $NativeDir 'failed'
$StagingDir    = Join-Path $NativeDir 'staging'
$PipelineScript = Join-Path $LocalDir 'Watch-DocPipeline.ps1'
$PipelinesDir    = Join-Path $Root 'pipelines'
$StateFile     = Join-Path $Root 'state.json'
$RunsFile      = Join-Path $LogDir 'native-runs.jsonl'
$LastRunFile   = Join-Path $LogDir 'native-last-run.json'
$LockFile      = Join-Path $NativeDir 'worker.lock.json'
$HeartbeatFile = Join-Path $LogDir 'native-worker-heartbeat.json'
$PipelineOut   = Join-Path $LogDir 'native-pipeline.out.log'
$PipelineErr   = Join-Path $LogDir 'native-pipeline.err.log'

function Ensure-Dir {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) {
        New-Item -ItemType Directory -Force -Path $Path | Out-Null
    }
}

function Write-JsonFile {
    param([string]$Path, $Data, [switch]$Append)
    $line = $Data | ConvertTo-Json -Compress -Depth 8
    if ($Append) {
        Add-Content -LiteralPath $Path -Value $line -Encoding UTF8
    } else {
        Set-Content -LiteralPath $Path -Value $line -Encoding UTF8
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

# worker 是被 Chrome 间接拉起的，stdout 可能就是 native messaging 管道：
# 一律不写控制台，只写文件，避免污染协议。
function Write-WorkerLog {
    param([string]$Text)
    $line = '{0} [pid={1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $PID, $Text
    Add-Content -LiteralPath (Join-Path $LogDir 'native-worker.log') -Value $line -Encoding UTF8
}

function Write-WorkerLock {
    param([string]$Event, [string]$RequestId = '', [int]$ExitCode = -1)
    Write-JsonFile -Path $LockFile -Data ([ordered]@{
        pid        = $PID
        startedAt  = $script:StartedAt
        lastSeen   = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
        event      = $Event
        requestId  = $RequestId
        lastExitCode = $ExitCode
    })
}

function Write-Heartbeat {
    param([string]$Event, [string]$RequestId = '', [int]$ExitCode = -1, [int]$QueueCount = 0)
    Write-JsonFile -Path $HeartbeatFile -Data ([ordered]@{
        time       = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
        pid        = $PID
        event      = $Event
        requestId  = $RequestId
        lastExitCode = $ExitCode
        queueCount = $QueueCount
        script     = $PSCommandPath
    })
}

function Write-RunRecord {
    param($Request, [int]$ExitCode, [string]$Phase, [string]$Note = '')
    $record = [ordered]@{
        requestId   = [string]$Request.requestId
        pipelineId    = [string]$Request.pipelineId
        mode        = [string]$Request.mode
        downloadId  = [int]$Request.downloadId
        fileName    = [string]$Request.fileName
        sourceFile  = [string]$Request.sourceFile
        downloadDir = [string]$Request.downloadDir
        phase       = $Phase
        exitCode    = $ExitCode
        note        = $Note
        finishedAt  = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
        state       = (Read-JsonFile -Path $StateFile)
    }
    Write-JsonFile -Path $LastRunFile -Data $record
    Write-JsonFile -Path $RunsFile -Data $record -Append
    return $record
}

# ---------------------------------------------------------------------------
# 管线发现/校验与宿主共用同一份实现
. (Join-Path $NativeDir 'Pipelines.ps1')

function Invoke-PipelineReadyCheck {
    param($Pipeline, $Request)

    if ([string]::IsNullOrWhiteSpace([string]$Pipeline.readyCheck)) { return $true }

    $entry = [string]$Pipeline.readyCheck
    $entryPath = Join-Path ([string]$Pipeline.dir) $entry
    $runtime = Resolve-PipelineRuntime -Pipeline $Pipeline -Entry $entry
    $requestId = [string]$Request.requestId

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    switch ($runtime) {
        'powershell' {
            $psi.FileName = 'powershell.exe'
            $psi.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $entryPath
        }
        'cmd' {
            $psi.FileName = 'cmd.exe'
            $psi.Arguments = '/c ""{0}""' -f $entryPath
        }
        default {
            $psi.FileName = $entryPath
            $psi.Arguments = ''
        }
    }
    $psi.WorkingDirectory = [string]$Pipeline.dir
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true

    $envBackup = @{}
    $envValues = [ordered]@{
        DOC_FILE          = [string]$Request.sourceFile
        DOC_FILE_NAME     = [string]$Request.fileName
        DOC_DOWNLOAD_DIR  = [string]$Request.downloadDir
        DOC_REQUEST_ID    = $requestId
        DOC_PIPELINE_ID     = [string]$Pipeline.id
        DOC_PIPELINE_DIR    = [string]$Pipeline.dir
        DOC_PIPELINE_ROOT = [string]$Root
        DOC_LOG_DIR       = [string]$LogDir
    }
    foreach ($key in $envValues.Keys) {
        $envBackup[$key] = [Environment]::GetEnvironmentVariable($key)
        [Environment]::SetEnvironmentVariable($key, [string]$envValues[$key])
    }

    $ready = $false
    try {
        $process = [System.Diagnostics.Process]::Start($psi)
        $null = $process.StandardOutput.ReadToEndAsync()
        $null = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(60000)) {
            try { $process.Kill() } catch { }
            Write-WorkerLog ('就绪检查超时：' + $entry)
        } else {
            $ready = ([int]$process.ExitCode -eq 0)
        }
    } catch {
        Write-WorkerLog ('就绪检查失败：' + $_.Exception.Message)
    } finally {
        foreach ($key in $envBackup.Keys) {
            [Environment]::SetEnvironmentVariable($key, $envBackup[$key])
        }
    }
    return $ready
}

function Invoke-PipelineOnce {
    param($Request, [switch]$PendingRetry)

    $pipelineId = [string]$Request.pipelineId
    if ([string]::IsNullOrWhiteSpace($pipelineId)) { $pipelineId = 'texttable' }
    $pipeline = Get-Pipeline -PipelinesDir $PipelinesDir -Id $pipelineId
    if (-not $pipeline) { throw ('找不到管线：' + $pipelineId) }
    if (-not $pipeline.valid) { throw ('管线「' + $pipelineId + '」不可用：' + $pipeline.error) }

    $entryPath = Join-Path $pipeline.dir ([string]$pipeline.entry)
    $runtime = Resolve-PipelineRuntime -Pipeline $pipeline
    $requestId = [string]$Request.requestId
    $resultFile = Join-Path $LogDir ('native-pipeline-result-' + $requestId + '.json')
    Remove-Item -LiteralPath $resultFile -Force -ErrorAction SilentlyContinue

    Write-WorkerLog ('pipeline ' + $pipeline.id + ' runtime=' + $runtime + ' entry=' + $pipeline.entry)

    # 不用 Start-Process：PowerShell 5.1 遇到 HTTP_PROXY/http_proxy 这类「仅大小写不同」的
    # 重复环境变量会在构造子进程环境字典时抛异常，管线根本不会启动。
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    switch ($runtime) {
        'powershell' {
            $psi.FileName = 'powershell.exe'
            $psi.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $entryPath
        }
        'cmd' {
            $psi.FileName = 'cmd.exe'
            $psi.Arguments = '/c ""{0}""' -f $entryPath
        }
        default {
            $psi.FileName = $entryPath
            $psi.Arguments = ''
        }
    }
    $psi.WorkingDirectory = [string]$pipeline.dir
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true

    # 环境变量靠「父进程设置 + 子进程继承」传递。
    # 绝对不能碰 $psi.EnvironmentVariables —— 那正是上面那个字典重复键异常的触发点。
    $envBackup = @{}
    $envValues = [ordered]@{
        DOC_FILE          = [string]$Request.sourceFile
        DOC_FILE_NAME     = [string]$Request.fileName
        DOC_DOWNLOAD_DIR  = [string]$Request.downloadDir
        DOC_REQUEST_ID    = $requestId
        DOC_PIPELINE_ID     = [string]$pipeline.id
        DOC_PIPELINE_DIR    = [string]$pipeline.dir
        DOC_PIPELINE_ROOT = [string]$Root
        DOC_LOG_DIR       = [string]$LogDir
        DOC_RESULT_FILE   = $resultFile
    }
    foreach ($key in $envValues.Keys) {
        $envBackup[$key] = [Environment]::GetEnvironmentVariable($key)
        [Environment]::SetEnvironmentVariable($key, [string]$envValues[$key])
    }

    $timeoutSeconds = 1200
    try { if ([int]$pipeline.timeoutSeconds -gt 0) { $timeoutSeconds = [int]$pipeline.timeoutSeconds } } catch { }
    # 「暂缓重试」时需要稍微放宽：脚本本身已经等了一轮，这里不该再被同一个超时卡死
    if ($PendingRetry) { $timeoutSeconds = $timeoutSeconds + 300 }

    Write-Heartbeat -Event 'processing' -RequestId $requestId
    Write-WorkerLock -Event 'processing' -RequestId $requestId

    $exitCode = -1
    try {
        $process = [System.Diagnostics.Process]::Start($psi)
        $outTask = $process.StandardOutput.ReadToEndAsync()
        $errTask = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit($timeoutSeconds * 1000)) {
            try { $process.Kill() } catch { }
            $exitCode = 124
            Write-WorkerLog ('管线超时（' + $timeoutSeconds + ' 秒）已强制结束：' + $pipelineId)
        } else {
            $exitCode = [int]$process.ExitCode
        }
        $utf8 = New-Object System.Text.UTF8Encoding($false)
        try { [IO.File]::WriteAllText($PipelineOut, [string]$outTask.Result, $utf8) } catch { }
        try { [IO.File]::WriteAllText($PipelineErr, [string]$errTask.Result, $utf8) } catch { }
    } finally {
        foreach ($key in $envBackup.Keys) {
            [Environment]::SetEnvironmentVariable($key, $envBackup[$key])
        }
    }

    # 管线可选：把人类可读结果写进 DOC_RESULT_FILE
    $script:LastPipelineMessage = ''
    if (Test-Path -LiteralPath $resultFile) {
        try {
            $parsed = Get-Content -LiteralPath $resultFile -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($parsed -and $parsed.message) { $script:LastPipelineMessage = [string]$parsed.message }
        } catch {
            Write-WorkerLog ('管线结果文件解析失败：' + $_.Exception.Message)
        }
    }

    return $exitCode
}

function Move-ToFailed {
    param([string]$Path, [string]$Reason)
    Ensure-Dir -Path $FailedDir
    try {
        Move-Item -LiteralPath $Path -Destination (Join-Path $FailedDir (Split-Path -Leaf $Path)) -Force
    } catch { }
    Write-JsonFile -Path (Join-Path $LogDir 'native-worker-errors.jsonl') -Data ([ordered]@{
        time   = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
        file   = $Path
        reason = $Reason
    }) -Append
}

foreach ($dir in @($LogDir, $QueueDir, $FailedDir, $StagingDir)) { Ensure-Dir -Path $dir }

# 单实例：宿主可能因为竞态拉起第二个进程，第二个会在这里立刻退出。
$createdNew = $false
$mutex = $null
try {
    $mutex = [System.Threading.Mutex]::new($true, 'Local\HG4DocQueueWorker', [ref]$createdNew)
} catch {
    $createdNew = $false
}
if (-not $createdNew) {
    if ($mutex) { $mutex.Dispose() }
    exit 0
}

$script:StartedAt = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
$script:LastPipelineMessage = ''
Write-WorkerLog ('start pid=' + $PID)
Write-WorkerLock -Event 'running'
Write-Heartbeat -Event 'running'

$idleLoops = 0
$maxIdleLoops = 30          # 每轮 2 秒 → 空闲 60 秒后退出

try {
    while ($true) {
        $queueFiles = @(Get-ChildItem -LiteralPath $QueueDir -Filter '*.json' -File -ErrorAction SilentlyContinue |
            Sort-Object Name)
        $queueCount = $queueFiles.Count

        if ($queueCount -eq 0) {
            $idleLoops++
            Write-WorkerLock -Event 'idle'
            Write-Heartbeat -Event 'idle' -QueueCount 0
            if ($idleLoops -ge $maxIdleLoops) {
                Write-WorkerLog 'queue idle, exit'
                break
            }
            Start-Sleep -Seconds 2
            continue
        }

        $idleLoops = 0
        $requestPath = $queueFiles[0].FullName
        $request = Read-JsonFile -Path $requestPath
        if (-not $request -or [string]::IsNullOrWhiteSpace([string]$request.requestId)) {
            Move-ToFailed -Path $requestPath -Reason '请求文件不是合法 JSON'
            continue
        }

        $requestId = [string]$request.requestId
        $receivedAt = [datetime]::MinValue
        try { $receivedAt = [datetime]::ParseExact([string]$request.receivedAt, 'yyyy-MM-dd HH:mm:ss', $null) } catch { }
        if ($receivedAt -ne [datetime]::MinValue -and ((Get-Date) - $receivedAt).TotalHours -gt 2) {
            Write-RunRecord -Request $request -ExitCode 1 -Phase 'expired' -Note '请求超过 2 小时未处理，已丢弃' | Out-Null
            Move-ToFailed -Path $requestPath -Reason '超过 2 小时'
            continue
        }

        Write-WorkerLog ('run ' + $requestId + ' pipeline=' + [string]$request.pipelineId + ' mode=' + $request.mode)
        $exitCode = -1
        try {
            $exitCode = Invoke-PipelineOnce -Request $request
        } catch {
            Write-RunRecord -Request $request -ExitCode 1 -Phase 'spawn-failed' -Note $_.Exception.Message | Out-Null
            Move-ToFailed -Path $requestPath -Reason ('启动管线失败：' + $_.Exception.Message)
            continue
        }
        Write-WorkerLog ('done ' + $requestId + ' exit=' + $exitCode)

        # 管线在 pipeline.json 的 retry 里声明：哪个退出码要重试、最多几次、间隔多久、就绪检查脚本是什么。
        # worker 不认识任何具体业务；是不是"忙"，由管线自己的 check-ready.ps1 说了算。
        $pipeline = Get-Pipeline -PipelinesDir $PipelinesDir -Id ([string]$request.pipelineId)
        $retryCode = 0
        $retryMax = 0
        $retryInterval = 20
        if ($pipeline) {
            try { $retryCode = [int]$pipeline.retryCode } catch { }
            try { $retryMax = [int]$pipeline.retryMax } catch { }
            try { $retryInterval = [int]$pipeline.retryInterval } catch { }
            if ($retryInterval -le 0) { $retryInterval = 20 }
        }

        if ($retryCode -gt 0 -and $retryMax -gt 0 -and $exitCode -eq $retryCode) {
            Write-RunRecord -Request $request -ExitCode $exitCode -Phase 'deferred' `
                -Note "管线请求暂缓（退出码 $exitCode），按管线策略等待就绪后重试" | Out-Null

            $retryLoops = 0
            while ($retryLoops -lt $retryMax) {
                $retryLoops++
                Write-WorkerLock -Event 'deferred' -RequestId $requestId -ExitCode $exitCode
                Write-Heartbeat -Event 'deferred' -RequestId $requestId -ExitCode $exitCode

                if (-not [string]::IsNullOrWhiteSpace([string]$pipeline.readyCheck)) {
                    if (Invoke-PipelineReadyCheck -Pipeline $pipeline -Request $request) { break }
                } else {
                    # 没声明就绪检查的管线：固定间隔后直接重试一次
                    break
                }
                Start-Sleep -Seconds $retryInterval
            }
            if ($retryLoops -ge $retryMax) {                Write-RunRecord -Request $request -ExitCode $exitCode -Phase 'deferred-timeout' `
                    -Note ('管线在 ' + ($retryMax * $retryInterval) + ' 秒内未就绪，暂不补跑') | Out-Null
                Remove-Item -LiteralPath $requestPath -Force -ErrorAction SilentlyContinue
                continue
            }
            try {
                $exitCode = Invoke-PipelineOnce -Request $request -PendingRetry
                Write-RunRecord -Request $request -ExitCode $exitCode -Phase 'pending-retry' -Note $script:LastPipelineMessage | Out-Null
            } catch {
                Write-RunRecord -Request $request -ExitCode 1 -Phase 'pending-retry-failed' -Note $_.Exception.Message | Out-Null
            }
        } else {
            Write-RunRecord -Request $request -ExitCode $exitCode -Phase 'done' -Note $script:LastPipelineMessage | Out-Null
        }

        Write-WorkerLock -Event 'done' -RequestId $requestId -ExitCode $exitCode
        Write-Heartbeat -Event 'done' -RequestId $requestId -ExitCode $exitCode
        try { Remove-Item -LiteralPath $requestPath -Force -ErrorAction SilentlyContinue } catch { }

        # 只清理空目录；处理失败时留在 staging 里的 xlsx 必须保留，方便人工排查
        try {
            $stageDir = Join-Path $StagingDir $requestId
            if (Test-Path -LiteralPath $stageDir) {
                $left = @(Get-ChildItem -LiteralPath $stageDir -Force -ErrorAction SilentlyContinue)
                if ($left.Count -eq 0) {
                    Remove-Item -LiteralPath $stageDir -Force -ErrorAction SilentlyContinue
                }
            }
        } catch { }
    }
} finally {
    try { Remove-Item -LiteralPath $LockFile -Force -ErrorAction SilentlyContinue } catch { }
    Write-Heartbeat -Event 'stopped'
    if ($mutex) {
        try { $mutex.ReleaseMutex() } catch { }
        $mutex.Dispose()
    }
}
exit 0
