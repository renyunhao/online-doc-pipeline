#Requires -Version 5.1
# texttable 管线：业务路径全部来自本管线目录的 config.local.json。
# 宿主/worker 只负责把下载文件通过 DOC_FILE 传进来，不认识 Unity、目标表或工程目录。
$ErrorActionPreference = 'Stop'

$source = [string]$env:DOC_FILE
if ([string]::IsNullOrWhiteSpace($source) -or -not (Test-Path -LiteralPath $source)) {
    Write-Output ('[pipeline:texttable] DOC_FILE 不存在：' + $source)
    exit 1
}

$pipelineDir = [string]$env:DOC_PIPELINE_DIR
if ([string]::IsNullOrWhiteSpace($pipelineDir)) {
    Write-Output '[pipeline:texttable] 缺少 DOC_PIPELINE_DIR'
    exit 1
}

$configPath = Join-Path $pipelineDir 'config.local.json'
if (-not (Test-Path -LiteralPath $configPath)) {
    Write-Output ('[pipeline:texttable] 缺少本机配置：' + $configPath)
    Write-Output '[pipeline:texttable] 请复制 config.example.json 为 config.local.json 并改成你本机的路径'
    exit 1
}

try {
    $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
    Write-Output ('[pipeline:texttable] config.local.json 解析失败：' + $_.Exception.Message)
    exit 1
}

function Resolve-PipelinePath {
    param([string]$Value, [string]$Name)
    if ([string]::IsNullOrWhiteSpace($Value)) {
        throw ('config.local.json 缺少 ' + $Name)
    }
    if ([IO.Path]::IsPathRooted($Value)) {
        $full = $Value
    } else {
        $full = Join-Path $pipelineDir $Value
    }
    if (-not (Test-Path -LiteralPath $full)) {
        throw ($Name + ' 指向的路径不存在：' + $full)
    }
    return (Resolve-Path -LiteralPath $full).ProviderPath
}

$pipelineRoot = Split-Path -Parent (Split-Path -Parent $pipelineDir)

try {
    $unityProjectDir = Resolve-PipelinePath -Value ([string]$config.unityProjectDir) -Name 'unityProjectDir'
    $targetDir       = Resolve-PipelinePath -Value ([string]$config.targetDir) -Name 'targetDir'
    # Watch-DocPipeline.ps1 是本机桥接自带的业务脚本，位于 <仓库根>\local\，不随管线目录走。
    $scriptDir = Join-Path $pipelineRoot 'local\Watch-DocPipeline.ps1'
    if (-not (Test-Path -LiteralPath $scriptDir)) {
        throw ('业务脚本不存在：' + $scriptDir)
    }
} catch {
    Write-Output ('[pipeline:texttable] ' + $_.Exception.Message)
    exit 1
}

$stagingDir = Split-Path -Parent $source
$targetFileName = $(if ($config.targetFileName) { [string]$config.targetFileName } else { '文本表.xlsx' })

Write-Output ('[pipeline:texttable] 输入=' + $source)
Write-Output ('[pipeline:texttable] Unity 工程=' + $unityProjectDir)
Write-Output ('[pipeline:texttable] 目标目录=' + $targetDir)

# 业务脚本仍在 local\ 下，但它是本管线的一部分，由 pipeline.json 的 entry 指定。
# 所有业务路径由这里显式传入；脚本不再从仓库位置猜。
$argList = @(
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', $scriptDir,
    '-FromDownloads', $stagingDir,
    '-Once', '-SkipSiblingCleanup',
    '-SourceFile', $source,
    '-ProjectPath', $unityProjectDir,
    '-TargetDir', $targetDir,
    '-TargetFileName', $targetFileName
)
if ($config.unityExe) { $argList += @('-UnityExe', ([string]$config.unityExe)) }
if ($config.unityMethod) { $argList += @('-Method', ([string]$config.unityMethod)) }

& powershell.exe @argList
$code = $LASTEXITCODE
Write-Output ('[pipeline:texttable] 管线退出码=' + $code)
exit $code
