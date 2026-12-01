#Requires -Version 5.1
<#
.SYNOPSIS
    HG4 在线文档生产线的 Chrome / Edge Native Messaging 宿主（stdio 协议）。

.DESCRIPTION
    浏览器扩展本身不能启动本机进程，所以「点一次下载就自动导表」必须经过这一层桥接：
      extension --sendNativeMessage--> 本宿主（每次消息一个新进程，回一条响应就退出）
        run    把下载文件搬进 staging、写一条队列请求、拉起唯一的队列 worker，立刻回 ack；
               Unity 批处理由 worker 在后台跑，不占用 Chrome 的 native port。
        status 读 state.json / native-runs.jsonl / worker.lock.json，把真实导表结果回给扩展。
        ping   自检：桥接是否装好、扩展 ID 是否匹配、worker 是否在跑。

    为什么不在宿主里直接跑 Unity：sendNativeMessage 只取宿主的第一条消息作为响应，
    MV3 service worker 可能在 Unity 跑完前就被回收；宿主必须先回 ack，把长任务交给独立进程。

    协议：每条消息 = 4 字节小端长度 + UTF-8 JSON。stdout 只允许写这种格式，调试信息写 stderr。
#>
[CmdletBinding()]
param(
    # 不读 Chrome 的 stdin，直接用假 ping 跑一遍内部逻辑并打印人类可读结果（安装器自检用）
    [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'

$HostName       = 'com.ryh.online_doc_pipeline'
$NativeDir      = $PSScriptRoot
$LocalDir       = Split-Path -Parent $NativeDir          # ...\online-doc-pipeline\local
$Root           = Split-Path -Parent $LocalDir          # ...\online-doc-pipeline
$LogDir         = Join-Path $Root 'logs'
$HostManifest   = Join-Path $NativeDir ($HostName + '.json')
$QueueDir       = Join-Path $NativeDir 'queue'
$StagingDir     = Join-Path $NativeDir 'staging'
$FailedDir      = Join-Path $NativeDir 'failed'
$WorkerScript   = Join-Path $NativeDir 'Invoke-DocQueue.ps1'
$WorkerLockFile = Join-Path $NativeDir 'worker.lock.json'
$PipelinesDir     = Join-Path $Root 'pipelines'          # 下载后要跑什么，全在这里描述
$RunsFile       = Join-Path $LogDir 'native-runs.jsonl'
$LastRunFile    = Join-Path $LogDir 'native-last-run.json'
$StateFile      = Join-Path $Root 'state.json'

# 管线发现/校验由宿主和队列 worker 共用一份实现，避免两边规则漂移
. (Join-Path $NativeDir 'Pipelines.ps1')

function Ensure-Dir {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) {
        New-Item -ItemType Directory -Force -Path $Path | Out-Null
    }
}

function Write-DebugLine {
    param([string]$Text)
    try { [Console]::Error.WriteLine('[doc-host] ' + $Text) } catch { }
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

function New-RequestId {
    return ((Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
}

function Get-AllowedOrigins {
    $manifest = Read-JsonFile -Path $HostManifest
    if ($manifest -and $manifest.allowed_origins) { return @($manifest.allowed_origins) }
    return @()
}

function Get-WorkerState {
    $info = [ordered]@{
        alive     = $false
        pid       = 0
        startedAt = ''
        event     = ''
        queueCount = 0
    }
    $lock = Read-JsonFile -Path $WorkerLockFile
    if ($lock) {
        $info.pid       = [int]$lock.pid
        $info.startedAt = [string]$lock.startedAt
        $info.event     = [string]$lock.event
        $processId      = [int]$lock.pid
        if ($processId -gt 0) {
            try {
                $process = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $processId" -ErrorAction Stop
                if ($process -and $process.CommandLine -like '*Invoke-DocQueue*') {
                    $info.alive = $true
                }
            } catch {
                $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
                $info.alive = ($null -ne $process)
            }
        }
    }
    if (Test-Path -LiteralPath $QueueDir) {
        $info.queueCount = @(Get-ChildItem -LiteralPath $QueueDir -Filter '*.json' -File -ErrorAction SilentlyContinue).Count
    }
    return $info
}

function Get-RecentRuns {
    param([int]$Count = 8)
    if (-not (Test-Path -LiteralPath $RunsFile)) { return @() }
    $lines = @(Get-Content -LiteralPath $RunsFile -Tail $Count -Encoding UTF8 -ErrorAction SilentlyContinue)
    $runs = @()
    foreach ($line in $lines) {
        $text = ([string]$line).Trim([char]0xFEFF).Trim()
        if ([string]::IsNullOrWhiteSpace($text)) { continue }
        try { $runs += ,($text | ConvertFrom-Json) } catch { }
    }
    return ,$runs
}

function Get-StatusPayload {
    $worker = Get-WorkerState
    return [ordered]@{
        ok         = $true
        type       = 'status'
        host       = $HostName
        time       = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
        root       = $Root
        state      = (Read-JsonFile -Path $StateFile)
        lastRun    = (Read-JsonFile -Path $LastRunFile)
        runs       = (Get-RecentRuns -Count 8)
        worker     = $worker
        queueCount = $worker.queueCount
    }
}

function Move-ToStaging {
    param([string]$File, [string]$RequestId)

    if ([string]::IsNullOrWhiteSpace($File)) { throw '缺少下载文件绝对路径' }
    if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { throw ('下载文件不存在：' + $File) }

    $leaf = Split-Path -Leaf $File
    # 具体格式由管线的 accept 决定，这里只挡明确的临时/半成品文件
    if ($leaf -like '~$*' -or $leaf -like '*.crdownload' -or $leaf -like '*.tmp') {
        throw ('临时或未完成的文件，拒绝处理：' + $leaf)
    }

    # 先搬出浏览器下载目录：既避免 Chrome 撞名生成「文本表 (n).xlsx」，
    # 也让「两次导出间隔很短」时第二次的文件不会被第一次的候选清理误归档。
    $dir = Join-Path $StagingDir $RequestId
    Ensure-Dir -Path $dir
    $dest = Join-Path $dir $leaf
    try {
        Move-Item -LiteralPath $File -Destination $dest -Force
    } catch {
        Copy-Item -LiteralPath $File -Destination $dest -Force
        Remove-Item -LiteralPath $File -Force -ErrorAction SilentlyContinue
        Write-DebugLine ('跨卷或占用，已退化为复制+删源：' + $_.Exception.Message)
    }
    return $dest
}

function Start-QueueWorker {
    $argLine = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $WorkerScript
    # 不用 Start-Process：见 Watch-DocPipeline.ps1 里的说明（环境变量大小写重复会让 5.1 抛异常）。
    # worker 自身不写 stdout，所有日志走文件，所以继承 Chrome 的 stdio 管道也不会污染协议。
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'powershell.exe'
    $psi.Arguments = $argLine
    $psi.WorkingDirectory = $NativeDir
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $process = [System.Diagnostics.Process]::Start($psi)
    # 先落一份锁，缩小「worker 还没写锁时又来一条 run」的竞态窗口；
    # 真正的单实例保证在 worker 里的命名 Mutex。
    Write-JsonFile -Path $WorkerLockFile -Data ([ordered]@{
        pid       = $process.Id
        startedAt = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
        event     = 'spawned'
    })
    return $process.Id
}

function Invoke-NativeMessage {
    param($Message)

    $type = [string]($Message.type)
    switch ($type) {
        'ping' {
            return [ordered]@{
                ok             = $true
                type           = 'ping'
                host           = $HostName
                time           = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
                root           = $Root
                allowedOrigins = @(Get-AllowedOrigins)
                worker         = (Get-WorkerState)
                protocol       = 1
            }
        }
        'status' {
            return (Get-StatusPayload)
        }
        'diagnose' {
            # 一键体检：跑一次只读的 Test-DocPipeline.ps1，把 JSON 报告原样回给扩展。
            # 报告走临时文件而不是 stdout —— 子进程控制台编码是 GBK，管道读回来中文会乱码。
            $healthScript = Join-Path $LocalDir 'Test-DocPipeline.ps1'
            if (-not (Test-Path -LiteralPath $healthScript)) {
                return [ordered]@{
                    ok     = $false
                    type   = 'diagnose'
                    error  = ('缺少体检脚本：' + $healthScript)
                    host   = $HostName
                }
            }

            Ensure-Dir -Path $LogDir
            $stamp      = Get-Date -Format 'yyyyMMdd-HHmmss'
            $reportFile = Join-Path $LogDir ('health-' + $stamp + '.json')
            $argLine    = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -Quiet -OutFile "{1}"' -f $healthScript, $reportFile
            $downloadsDir = [string]($Message.dir)
            if (-not [string]::IsNullOrWhiteSpace($downloadsDir)) {
                $argLine += ' -DownloadsDir "{0}"' -f $downloadsDir
            }

            $psi = New-Object System.Diagnostics.ProcessStartInfo
            $psi.FileName = 'powershell.exe'
            $psi.Arguments = $argLine
            $psi.WorkingDirectory = $LocalDir
            $psi.UseShellExecute = $false
            $psi.CreateNoWindow = $true
            $psi.RedirectStandardOutput = $true
            $psi.RedirectStandardError = $true
            $process = [System.Diagnostics.Process]::Start($psi)
            $outTask = $process.StandardOutput.ReadToEndAsync()
            $errTask = $process.StandardError.ReadToEndAsync()
            if (-not $process.WaitForExit(45000)) {
                try { $process.Kill() } catch { }
                Write-DebugLine 'diagnose 超时（45 秒）'
            }
            $stdErrText = ''
            try { $stdErrText = [string]$errTask.Result } catch { }

            $report = Read-JsonFile -Path $reportFile
            if (-not $report) {
                return [ordered]@{
                    ok        = $false
                    type      = 'diagnose'
                    error     = '体检脚本没有产出报告（可能被执行策略或杀软拦截）'
                    stderr    = $stdErrText.Trim()
                    host      = $HostName
                }
            }

            return [ordered]@{
                ok         = [bool]$report.ok
                type       = 'diagnose'
                host       = $HostName
                time       = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
                reportFile = $reportFile
                report     = $report
            }
        }
        'list-pipelines' {
            $list = @(Get-PipelineList -PipelinesDir $PipelinesDir)
            return [ordered]@{
                ok         = $true
                type       = 'list-pipelines'
                pipelinesDir = $PipelinesDir
                pipelines    = $list
                count      = $list.Count
                validCount = @($list | Where-Object { $_.valid }).Count
                host       = $HostName
                time       = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
            }
        }
        'run' {
            $mode       = [string]($Message.mode)
            $requestId  = [string]($Message.requestId)
            if ([string]::IsNullOrWhiteSpace($requestId)) { $requestId = New-RequestId }
            if ($mode -ne 'downloads' -and $mode -ne 'apply') {
                throw ('未知的管线模式：' + $mode)
            }

            # 选哪个管线由扩展决定；老版本扩展不带 pipeline 字段时退回内置的 texttable
            $pipelineId = [string]($Message.pipeline)
            if ([string]::IsNullOrWhiteSpace($pipelineId)) { $pipelineId = 'texttable' }
            $pipeline = Get-Pipeline -PipelinesDir $PipelinesDir -Id $pipelineId
            if (-not $pipeline) {
                throw ('找不到管线「' + $pipelineId + '」，请检查 ' + $PipelinesDir + ' 下的 pipeline.json')
            }
            if (-not $pipeline.valid) {
                throw ('管线「' + $pipelineId + '」不可用：' + $pipeline.error)
            }

            $sourceFile = ''
            $downloadDir = [string]($Message.dir)
            if ($mode -eq 'downloads') {
                $file = [string]($Message.file)
                # 双保险：扩展侧已按管线的 accept 过滤，宿主再按同一套规则挡一次，
                # 避免任何来源的下载被当成目标文件覆盖掉。
                if (-not (Test-PipelineAccepts -Pipeline $pipeline -FileName $file)) {
                    throw ('文件不被管线「' + $pipelineId + '」接受，拒绝处理：' + (Split-Path -Leaf $file))
                }
                # 先校验参数再动文件，避免「文件已经搬进 staging、请求却没排进队列」的孤儿文件。
                if ([string]::IsNullOrWhiteSpace($downloadDir)) {
                    $downloadDir = Split-Path -Parent $file
                }
                $sourceFile = Move-ToStaging -File $file -RequestId $requestId
            }

            Ensure-Dir -Path $QueueDir
            Ensure-Dir -Path $FailedDir
            $request = [ordered]@{
                requestId   = $requestId
                mode        = $mode
                pipelineId    = [string]$pipeline.id
                sourceFile  = $sourceFile
                downloadDir = $downloadDir
                fileName    = [string]($Message.fileName)
                downloadId  = [int]($Message.downloadId)
                receivedAt  = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
                trigger     = 'extension'
            }
            Write-JsonFile -Path (Join-Path $QueueDir ($requestId + '.json')) -Data $request

            $worker = Get-WorkerState
            $workerPid = [int]$worker.pid
            $spawned = $false
            if (-not $worker.alive) {
                $workerPid = Start-QueueWorker
                $spawned = $true
            }

            Write-DebugLine ('run 已排队：requestId=' + $requestId + ' pipeline=' + $pipeline.id + ' mode=' + $mode + ' workerPid=' + $workerPid)
            return [ordered]@{
                ok         = $true
                type       = 'run'
                queued     = $true
                requestId  = $requestId
                mode       = $mode
                pipelineId   = [string]$pipeline.id
                pipelineName = [string]$pipeline.name
                stagedFile = $sourceFile
                workerPid  = $workerPid
                workerNew  = $spawned
                host       = $HostName
                time       = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
            }
        }
        default {
            return [ordered]@{
                ok    = $false
                error = ('未知消息类型：' + $type)
                host  = $HostName
            }
        }
    }
}

foreach ($dir in @($LogDir, $QueueDir, $StagingDir, $FailedDir)) { Ensure-Dir -Path $dir }

if ($SelfTest) {
    $reply = Invoke-NativeMessage -Message ([pscustomobject]@{ type = 'ping' })
    Write-Host ($reply | ConvertTo-Json -Depth 8)
    exit 0
}

$stdin  = [Console]::OpenStandardInput()
$stdout = [Console]::OpenStandardOutput()

function Read-ExactBytes {
    param([System.IO.Stream]$Stream, [int]$Count)
    $buffer = New-Object 'byte[]' $Count
    $offset = 0
    while ($offset -lt $Count) {
        $read = $Stream.Read($buffer, $offset, $Count - $offset)
        if ($read -le 0) { throw 'Chrome 关闭了 stdin，没有收到完整消息' }
        $offset += $read
    }
    return ,$buffer
}

function Send-Native {
    param($Payload)
    $json  = $Payload | ConvertTo-Json -Compress -Depth 10
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $head  = [BitConverter]::GetBytes([uint32]$bytes.Length)
    $stdout.Write($head, 0, 4)
    $stdout.Write($bytes, 0, $bytes.Length)
    $stdout.Flush()
}

try {
    $header = Read-ExactBytes -Stream $stdin -Count 4
    $length = [BitConverter]::ToUInt32($header, 0)
    if ($length -eq 0 -or $length -gt 1048576) {
        throw ('消息长度不合法：' + $length)
    }
    $body = Read-ExactBytes -Stream $stdin -Count ([int]$length)
    $text = [Text.Encoding]::UTF8.GetString($body)
    $message = $text | ConvertFrom-Json
    $reply = Invoke-NativeMessage -Message $message
    Send-Native -Payload $reply
} catch {
    Write-DebugLine ('宿主异常：' + $_.Exception.Message)
    try {
        Send-Native -Payload ([ordered]@{
            ok    = $false
            error = $_.Exception.Message
            host  = $HostName
            time  = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
        })
    } catch { }
    exit 1
}
exit 0
