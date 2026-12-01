#Requires -Version 5.1
<#
.SYNOPSIS
    管线（pipeline）发现与校验 —— 宿主和队列 worker 共用。

.DESCRIPTION
    一个管线 = pipelines\<目录>\ 下的 pipeline.json + 入口脚本。
    这里只做「读描述、判有效性、判文件名是否被接受」，不执行任何脚本。
#>

function Get-PipelineList {
    param([string]$PipelinesDir)

    $list = @()
    if ([string]::IsNullOrWhiteSpace($PipelinesDir) -or -not (Test-Path -LiteralPath $PipelinesDir)) {
        return $list
    }

    foreach ($dir in @(Get-ChildItem -LiteralPath $PipelinesDir -Directory -ErrorAction SilentlyContinue)) {
        $item = [ordered]@{
            id             = $dir.Name
            name           = $dir.Name
            description    = ''
            accept         = @()
            entry          = ''
            runtime        = ''
            timeoutSeconds = 1200
            enabled        = $true
            retryCode      = 0
            retryMax       = 0
            retryInterval  = 20
            readyCheck     = ''
            checkEntry     = ''
            valid          = $false
            error          = ''
            dir            = $dir.FullName
        }

        $manifestPath = Join-Path $dir.FullName 'pipeline.json'
        if (-not (Test-Path -LiteralPath $manifestPath)) {
            $item.error = '缺少 pipeline.json'
            $list += [pscustomobject]$item
            continue
        }

        $json = $null
        try {
            $json = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        } catch {
            $item.error = ('pipeline.json 解析失败：' + $_.Exception.Message)
            $list += [pscustomobject]$item
            continue
        }
        if (-not $json) {
            $item.error = 'pipeline.json 是空的'
            $list += [pscustomobject]$item
            continue
        }

        if ($json.id) { $item.id = [string]$json.id }
        if ($json.name) { $item.name = [string]$json.name }
        if ($json.description) { $item.description = [string]$json.description }
        if ($json.accept) { $item.accept = @($json.accept) }
        $item.entry = [string]$json.entry
        $item.runtime = [string]$json.runtime
        if ($json.timeoutSeconds) {
            try { $item.timeoutSeconds = [int]$json.timeoutSeconds } catch { }
        }
        if ($null -ne $json.enabled) { $item.enabled = [bool]$json.enabled }
        if ($json.retry) {
            if ($null -ne $json.retry.onExitCode) {
                try { $item.retryCode = [int]$json.retry.onExitCode } catch { }
            }
            if ($null -ne $json.retry.maxAttempts) {
                try { $item.retryMax = [int]$json.retry.maxAttempts } catch { }
            }
            if ($null -ne $json.retry.intervalSeconds) {
                try { $item.retryInterval = [int]$json.retry.intervalSeconds } catch { }
            }
            if ($json.retry.readyCheck) { $item.readyCheck = [string]$json.retry.readyCheck }
        }
        if ($json.checkEntry) { $item.checkEntry = [string]$json.checkEntry }

        if ([string]::IsNullOrWhiteSpace($item.entry)) {
            $item.error = 'pipeline.json 缺少 entry'
        } elseif (-not (Test-Path -LiteralPath (Join-Path $dir.FullName $item.entry))) {
            $item.error = ('入口脚本不存在：' + $item.entry)
        } else {
            $item.valid = $true
        }

        # 入口是 .ps1 时检查编码（见 Test-PowerShellScriptEncoding 的说明）
        if ($item.valid) {
            $entryPath = Join-Path $dir.FullName $item.entry
            $runtime = Resolve-PipelineRuntime -Pipeline ([pscustomobject]$item)
            if ($runtime -eq 'powershell') {
                $encodingIssue = Test-PowerShellScriptEncoding -Path $entryPath
                if (-not [string]::IsNullOrWhiteSpace($encodingIssue)) {
                    $item.valid = $false
                    $item.error = $encodingIssue
                }
            }
        }

        # 可选脚本：就绪检查 / 自检。只是路径校验，不在这里执行。
        foreach ($optionalEntry in @($item.readyCheck, $item.checkEntry)) {
            if ([string]::IsNullOrWhiteSpace($optionalEntry)) { continue }
            $optionalPath = Join-Path $dir.FullName $optionalEntry
            if (-not (Test-Path -LiteralPath $optionalPath)) {
                $item.valid = $false
                if ($item.error) { $item.error += '；' }
                $item.error += ('声明的脚本不存在：' + $optionalEntry)
            }
        }

        $list += [pscustomobject]$item
    }

    return $list
}

function Get-Pipeline {
    param([string]$PipelinesDir, [string]$Id)

    $target = [string]$Id
    if ([string]::IsNullOrWhiteSpace($target)) { $target = 'texttable' }
    foreach ($pipeline in @(Get-PipelineList -PipelinesDir $PipelinesDir)) {
        if ([string]$pipeline.id -ieq $target) { return $pipeline }
    }
    return $null
}

# 文件名是否被该管线接受；管线没写 accept 就接受一切（临时文件除外）
function Test-PipelineAccepts {
    param($Pipeline, [string]$FileName)

    $leaf = Split-Path -Leaf ([string]$FileName)
    if ([string]::IsNullOrWhiteSpace($leaf)) { return $false }
    if ($leaf -like '~$*' -or $leaf -like '*.crdownload' -or $leaf -like '*.tmp') { return $false }

    $patterns = @()
    if ($Pipeline -and $Pipeline.accept) { $patterns = @($Pipeline.accept) }
    if ($patterns.Count -eq 0) { return $true }

    foreach ($pattern in $patterns) {
        if ([string]::IsNullOrWhiteSpace([string]$pattern)) { continue }
        if ($leaf -like [string]$pattern) { return $true }
    }
    return $false
}

# 入口脚本用哪种运行时：优先 pipeline.json 的 runtime，否则按扩展名推断
function Resolve-PipelineRuntime {
    param($Pipeline, [string]$Entry = '')

    $runtime = [string]$Pipeline.runtime
    if (-not [string]::IsNullOrWhiteSpace($runtime)) { return $runtime.ToLowerInvariant() }

    $entryFile = $Entry
    if ([string]::IsNullOrWhiteSpace($entryFile)) { $entryFile = [string]$Pipeline.entry }
    $ext = [IO.Path]::GetExtension((Join-Path $Pipeline.dir $entryFile)).ToLowerInvariant()
    switch ($ext) {
        '.ps1' { return 'powershell' }
        '.cmd' { return 'cmd' }
        '.bat' { return 'cmd' }
        default { return 'exe' }
    }
}

# PowerShell 5.1 读 .ps1 时：有 BOM 按 UTF-8，没 BOM 按 ANSI(GBK)。
# 所以「UTF-8 无 BOM + 中文」的脚本会被读成乱码，报一堆莫名其妙的语法错误。
# 这是用户自己写管线时最容易踩的坑，提前判出来，给一句人能看懂的话。
function Test-PowerShellScriptEncoding {
    param([string]$Path)

    try {
        $bytes = [IO.File]::ReadAllBytes($Path)
        if ($bytes.Length -eq 0) { return '' }
        if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
            return ''
        }
        $hasNonAscii = $false
        foreach ($b in $bytes) {
            if ($b -gt 0x7F) { $hasNonAscii = $true; break }
        }
        if (-not $hasNonAscii) { return '' }

        # 能按严格 UTF-8 解出来 = 这是 UTF-8 文件（但没有 BOM，会被当成 GBK 读）
        # 解不出来 = 多半本来就是 GBK，PowerShell 反而读得对
        $strict = New-Object System.Text.UTF8Encoding($false, $true)
        try { $null = $strict.GetString($bytes) } catch { return '' }

        return ('入口脚本是「UTF-8 无 BOM」且含非 ASCII 字符：PowerShell 5.1 会按 ANSI(GBK) 解析，' +
            '中文会变乱码甚至报语法错误。请用「UTF-8 with BOM」保存，或把脚本改成纯 ASCII。')
    } catch {
        return ''
    }
}

