#Requires -Version 5.1
<#
.SYNOPSIS
    手动执行一个管线（通用入口，不认识任何业务）。

.DESCRIPTION
    正常流程由宿主/worker 自动执行管线；这个是桥接没触发时的手工兜底。
    用法：
      powershell -ExecutionPolicy Bypass -File .\Run-Pipeline.ps1 -PipelineId texttable -File "C:\...\文本表.xlsx"
      powershell -ExecutionPolicy Bypass -File .\Run-Pipeline.ps1 -File "<下载文件>"
    省略 -PipelineId 时用 pipelines\ 下第一个有效管线。
#>
[CmdletBinding()]
param(
    [string]$PipelineId = '',
    [Parameter(Mandatory = $true)][string]$File,
    [string]$DownloadDir = ''
)

$ErrorActionPreference = 'Stop'

$LocalDir = $PSScriptRoot
$Root = Split-Path -Parent $LocalDir
$NativeDir = Join-Path $LocalDir 'native-host'
$PipelinesDir = Join-Path $Root 'pipelines'
$LogDir = Join-Path $Root 'logs'

if (-not (Test-Path -LiteralPath $File -PathType Leaf)) {
    throw ("文件不存在：" + $File)
}

. (Join-Path $NativeDir 'Pipelines.ps1')

$pipeline = $null
if ([string]::IsNullOrWhiteSpace($PipelineId)) {
    $pipeline = @(Get-PipelineList -PipelinesDir $PipelinesDir | Where-Object { $_.valid -and $_.enabled } | Select-Object -First 1)[0]
} else {
    $pipeline = Get-Pipeline -PipelinesDir $PipelinesDir -Id $PipelineId
}
if (-not $pipeline) { throw ('找不到可用管线：' + $PipelineId) }
if (-not $pipeline.valid) { throw ('管线不可用：' + $pipeline.error) }

$entryPath = Join-Path ([string]$pipeline.dir) ([string]$pipeline.entry)
$runtime = Resolve-PipelineRuntime -Pipeline $pipeline
$requestId = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$resultFile = Join-Path $LogDir ('manual-pipeline-result-' + $requestId + '.json')
if (-not (Test-Path -LiteralPath $LogDir)) {
    New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
}

$psi = New-Object System.Diagnostics.ProcessStartInfo
switch ($runtime) {
    'powershell' {
        $psi.FileName = 'powershell.exe'
        $psi.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}"' -f $entryPath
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
$psi.CreateNoWindow = $false
$psi.RedirectStandardOutput = $false
$psi.RedirectStandardError = $false

if ([string]::IsNullOrWhiteSpace($DownloadDir)) {
    $DownloadDir = Split-Path -Parent $File
}

$envBackup = @{}
$envValues = [ordered]@{
    DOC_FILE          = (Resolve-Path -LiteralPath $File).ProviderPath
    DOC_FILE_NAME     = Split-Path -Leaf $File
    DOC_DOWNLOAD_DIR  = $DownloadDir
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

try {
    Write-Host ("执行管线：" + $pipeline.name + "（" + $pipeline.id + "）")
    Write-Host ("输入文件：" + $File)
    $process = [System.Diagnostics.Process]::Start($psi)
    $process.WaitForExit()
    $code = [int]$process.ExitCode
} finally {
    foreach ($key in $envBackup.Keys) {
        [Environment]::SetEnvironmentVariable($key, $envBackup[$key])
    }
}

if (Test-Path -LiteralPath $resultFile) {
    try {
        $result = Get-Content -LiteralPath $resultFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($result -and $result.message) { Write-Host ("结果：" + $result.message) }
    } catch { }
}

Write-Host ("管线退出码：" + $code)
exit $code
