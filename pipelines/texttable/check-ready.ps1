#Requires -Version 5.1
# texttable 管线的「就绪检查」：worker 只认退出码，不认识 Unity。
# 退出 0 = 可以继续补跑；退出 3 = 仍然忙，稍后再查；其它 = 配置有问题，停止重试。
$ErrorActionPreference = 'Stop'

$pipelineDir = [string]$env:DOC_PIPELINE_DIR
$configPath = Join-Path $pipelineDir 'config.local.json'
if (-not (Test-Path -LiteralPath $configPath)) {
    Write-Output ('[check-ready] 缺少配置：' + $configPath)
    exit 1
}

try {
    $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
    Write-Output ('[check-ready] 配置解析失败：' + $_.Exception.Message)
    exit 1
}

function Resolve-LocalPath {
    param([string]$Value)
    if ([string]::IsNullOrWhiteSpace($Value)) { return '' }
    if ([IO.Path]::IsPathRooted($Value)) { return $Value }
    return (Join-Path $pipelineDir $Value)
}

$projectDir = Resolve-LocalPath -Value ([string]$config.unityProjectDir)
if (-not $projectDir -or -not (Test-Path -LiteralPath $projectDir)) {
    Write-Output ('[check-ready] unityProjectDir 不存在：' + $projectDir)
    exit 1
}

# 编辑器开着不一定代表不能导表：编辑器进程内的桥接心跳是新的就说明它能处理。
$lockFile = Join-Path $projectDir 'Temp\UnityLockfile'
$editorOpen = Test-Path -LiteralPath $lockFile

if ($editorOpen) {
    $pipelineRoot = [string]$env:DOC_PIPELINE_ROOT
    $heartbeat = Join-Path $pipelineRoot 'bridge\editor-heartbeat.json'
    if (Test-Path -LiteralPath $heartbeat) {
        try {
            $state = Get-Content -LiteralPath $heartbeat -Raw -Encoding UTF8 | ConvertFrom-Json
            $timeMs = [double]$state.timeMs
            if ($timeMs -gt 0) {
                $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
                $age = ($nowMs - $timeMs) / 1000
                if ($age -ge -5 -and $age -le 15 -and -not $state.playMode) {
                    Write-Output '[check-ready] 编辑器在线且桥接心跳有效，可以补跑'
                    exit 0
                }
            }
        } catch { }
    }
    Write-Output '[check-ready] 编辑器占用且桥接不可用，继续等待'
    exit 3
}

Write-Output '[check-ready] 编辑器未占用，可以补跑'
exit 0
