#Requires -Version 5.1
# texttable 管线自检：业务检查放在管线里。
# 约定：把检查行写进 $env:DOC_CHECK_FILE（JSON 数组），字段 id/name/status/detail/fix。
# 通用体检脚本只负责运行它并合并结果，不认识 Unity 或目标表。
$ErrorActionPreference = 'Stop'

$pipelineDir = [string]$env:DOC_PIPELINE_DIR
$outFile = [string]$env:DOC_CHECK_FILE
if (-not $outFile) {
    Write-Output '[check] 缺少 DOC_CHECK_FILE'
    exit 1
}

$checks = New-Object System.Collections.ArrayList
function Add-CheckRow {
    param([string]$Id, [string]$Name, [string]$Status, [string]$Detail = '', [string]$Fix = '')
    [void]$checks.Add([ordered]@{
        id     = $Id
        name   = $Name
        status = $Status
        detail = $Detail
        fix    = $Fix
    })
}

function Resolve-LocalPath {
    param([string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) { return '' }
    if ([IO.Path]::IsPathRooted($Value)) { return $Value }
    return (Join-Path $pipelineDir $Value)
}

$configPath = Join-Path $pipelineDir 'config.local.json'
if (-not (Test-Path -LiteralPath $configPath)) {
    Add-CheckRow -Id 'pipeline-config' -Name '文本表管线配置' -Status 'fail' `
        -Detail ('缺少本机配置：' + $configPath) `
        -Fix '复制 config.example.json 为 config.local.json，改成你本机的 Unity 工程与目标表目录'
    $json = $checks | ConvertTo-Json -Depth 5
    [IO.File]::WriteAllText($outFile, $json, (New-Object System.Text.UTF8Encoding($false)))
    exit 0
}

try {
    $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
    Add-CheckRow -Id 'pipeline-config' -Name '文本表管线配置' -Status 'fail' `
        -Detail ('解析失败：' + $_.Exception.Message) -Fix '检查 JSON 格式'
    $json = $checks | ConvertTo-Json -Depth 5
    [IO.File]::WriteAllText($outFile, $json, (New-Object System.Text.UTF8Encoding($false)))
    exit 0
}

$targetDir = Resolve-LocalPath -Value ([string]$config.targetDir)
$targetName = $(if ($config.targetFileName) { [string]$config.targetFileName } else { '文本表.xlsx' })
$targetFile = Join-Path $targetDir $targetName
$projectDir = Resolve-LocalPath -Value ([string]$config.unityProjectDir)

if (-not (Test-Path -LiteralPath $targetDir)) {
    Add-CheckRow -Id 'pipeline-target-dir' -Name '目标表目录' -Status 'fail' `
        -Detail ('不存在：' + $targetDir) -Fix '在 config.local.json 里改 targetDir'
} elseif (-not (Test-Path -LiteralPath $targetFile)) {
    Add-CheckRow -Id 'pipeline-target' -Name '正式文本表' -Status 'fail' `
        -Detail ('不存在：' + $targetFile) -Fix '从版本库恢复目标表，或改 config.local.json'
} else {
    $size = (Get-Item -LiteralPath $targetFile).Length
    Add-CheckRow -Id 'pipeline-target' -Name '正式文本表' -Status 'pass' `
        -Detail ("$targetFile · $size 字节")
}

$batchEntry = Join-Path $projectDir 'Assets\GameFramework\Editor\ExcelPipeline\TextTableBatchPipeline.cs'
if (Test-Path -LiteralPath $batchEntry) {
    Add-CheckRow -Id 'pipeline-unity-entry' -Name 'Unity 批处理入口' -Status 'pass' `
        -Detail 'TextTableBatchPipeline.cs 存在'
} else {
    Add-CheckRow -Id 'pipeline-unity-entry' -Name 'Unity 批处理入口' -Status 'fail' `
        -Detail ('不存在：' + $batchEntry) -Fix '检查 config.local.json 的 unityProjectDir'
}

$lockFile = Join-Path $projectDir 'Temp\UnityLockfile'
$bridgeHeartbeat = Join-Path ([string]$env:DOC_PIPELINE_ROOT) 'bridge\editor-heartbeat.json'
if (Test-Path -LiteralPath $lockFile) {
    $bridgeOk = $false
    if (Test-Path -LiteralPath $bridgeHeartbeat) {
        try {
            $state = Get-Content -LiteralPath $bridgeHeartbeat -Raw -Encoding UTF8 | ConvertFrom-Json
            $timeMs = [double]$state.timeMs
            $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            $age = ($nowMs - $timeMs) / 1000
            $bridgeOk = ($age -ge -5 -and $age -le 15 -and -not $state.playMode)
        } catch { }
    }
    if ($bridgeOk) {
        Add-CheckRow -Id 'pipeline-editor' -Name '编辑器状态' -Status 'pass' `
            -Detail '编辑器开着，但进程内桥接在线'
    } else {
        Add-CheckRow -Id 'pipeline-editor' -Name '编辑器状态' -Status 'warn' `
            -Detail '编辑器开着且桥接不可用；本次导出会暂缓，等编辑器关闭后自动补跑' `
            -Fix '让 Unity 重新编译桥接脚本，或关闭编辑器'
    }
} else {
    Add-CheckRow -Id 'pipeline-editor' -Name '编辑器状态' -Status 'pass' -Detail '编辑器未占用'
}

$json = $checks | ConvertTo-Json -Depth 5
[IO.File]::WriteAllText($outFile, $json, (New-Object System.Text.UTF8Encoding($false)))
exit 0
