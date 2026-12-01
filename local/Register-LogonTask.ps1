#Requires -Version 5.1
<#
.SYNOPSIS
    注册 / 注销「登录后自动启动文本表监听脚本」的计划任务（可选兜底）。

.DESCRIPTION
    注意：装了 Native Messaging 桥接（Install-NativeHost.cmd）之后，正常流程是
    「下载完成 → 扩展直接唤起一次性管线」，不需要任何常驻进程，本脚本不再是必需步骤。
    它只作为桥接不可用、或希望额外常驻监听时的兜底方案保留。

    旧模式下 B 路径的后半段（搬运 → 备份 → 覆盖 → 导表 → 清理）必须有常驻进程。
    这个脚本就是把 Watch-DocPipeline.ps1 以「当前用户 + 登录时触发」的方式注册成计划任务，
    常驻监听，不能带 -Once（-Once 跑完一次就退出，等于没有自动化）。

    任务特性：
      - 触发：当前用户登录时（AtLogOn -User <当前用户>），不是开机时；不登录就不会跑
      - 身份：当前用户，交互式会话，受限权限（不需要管理员）
      - 执行时间：不限（默认计划任务是 3 天上限，会把常驻进程杀掉，这里显式设成 0 = 不限）
      - 失败重启：异常退出后 1 分钟重试，最多 3 次
      - 窗口：-WindowStyle Hidden，后台跑，不弹窗
      - 已经开始的任务不会被重复启动（MultipleInstances IgnoreNew）

    权限说明：注册「当前用户的登录任务」通常不需要管理员；如果 Register-ScheduledTask 报
    Access denied，用管理员 PowerShell 再跑一次即可。不需要「无论用户是否登录都运行」（那需要
    管理员 + 账户密码，而且 Unity 批处理需要桌面会话，不适用）。

.EXAMPLE
    # 兜底模式（推荐）：常驻监听浏览器默认下载目录
    powershell -ExecutionPolicy Bypass -File .\Register-LogonTask.ps1 -FromDownloads 'C:\Users\me\Downloads' -Start

.EXAMPLE
    # Apply 模式：扩展写 table/localization\.incoming，脚本备份/覆盖/导表/失败回滚
    powershell -ExecutionPolicy Bypass -File .\Register-LogonTask.ps1 -Apply -Start

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\Register-LogonTask.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [string]$TaskName = 'HG4-DocTextTable',

    # 给 Watch-DocPipeline.ps1 追加 -Apply
    [switch]$Apply,

    # 给 Watch-DocPipeline.ps1 追加 -FromDownloads <目录>（与 -Apply 互斥）
    [string]$FromDownloads,

    # 注册后立刻启动一次，不用等下次登录
    [switch]$Start,

    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

if ($Uninstall) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $existing) {
        Write-Host "没有找到计划任务：$TaskName（无需删除）"
        exit 0
    }
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "已删除计划任务：$TaskName"
    exit 0
}

$scriptPath = Join-Path $PSScriptRoot 'Watch-DocPipeline.ps1'
if (-not (Test-Path -LiteralPath $scriptPath)) {
    throw "找不到 $scriptPath"
}

if ($Apply -and $FromDownloads) {
    throw '-Apply 与 -FromDownloads 互斥，二选一'
}
if (-not $Apply -and [string]::IsNullOrWhiteSpace($FromDownloads)) {
    throw ('必须显式指定 -Apply 或 -FromDownloads <目录>。' +
        '不指定会落到「缓冲模式 _downloads」，它不监听浏览器下载目录，B 路径就不会自动搬运。')
}
if ($FromDownloads -and -not (Test-Path -LiteralPath $FromDownloads)) {
    throw "下载目录不存在：$FromDownloads"
}

# 注意：这里绝不能加 -Once。-Once 是「处理一次就退出」，常驻链路需要一直监听。
$argument = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}"' -f $scriptPath
if ($Apply) {
    $argument += ' -Apply'
}
if ($FromDownloads) {
    $argument += (' -FromDownloads "{0}"' -f $FromDownloads)
}

$currentUser = $env:USERNAME
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argument -WorkingDirectory $PSScriptRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero)

try {
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force `
        -Description '监听 Doc 下载产物，自动备份/覆盖/导表 Unity 文本表（常驻，勿加 -Once）' | Out-Null
} catch {
    Write-Host '注册失败。如果是 Access denied，请用管理员 PowerShell 再执行一次同样的命令。'
    throw
}

Write-Host ''
Write-Host "已注册计划任务：$TaskName"
Write-Host "  触发：用户 $currentUser 登录时（不是开机时）"
Write-Host "  命令：powershell.exe $argument"
Write-Host "  工作目录：$PSScriptRoot"
Write-Host "  执行时间上限：不限；失败重启：1 分钟后重试，最多 3 次；窗口：隐藏"
Write-Host ''
Write-Host '验证方法：'
Write-Host "  1) Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName,State"
Write-Host '     期望：State = Ready（还没跑）或 Running（已经在监听）'
Write-Host "  2) Get-ScheduledTaskInfo -TaskName $TaskName | Select-Object LastRunTime,LastTaskResult,NumberOfMissedRuns"
Write-Host '     期望：LastRunTime 是最近一次登录时间；LastTaskResult = 0 或 267011(任务尚未运行)'
Write-Host "  3) Get-Content '$PSScriptRoot\..\logs\heartbeat.json' -Raw"
Write-Host '     期望：mode = downloads/apply，time 在 90 秒内，event = watching 或 idle'
Write-Host "  4) Get-ChildItem '$PSScriptRoot\..\logs' -Filter 'doc-pipeline-*.log' | Select-Object -Last 1"
Write-Host '     期望：今天日期命名的日志文件里有「开始监听」和候选命中记录'
Write-Host ''
Write-Host '说明：任务只在「当前用户登录后」运行。不登录、或把任务停掉，B 路径就不会搬运，' +
    '这时只能手动跑：powershell -ExecutionPolicy Bypass -File .\Watch-DocPipeline.ps1 -FromDownloads "<目录>" -Once'

if ($Start) {
    Start-ScheduledTask -TaskName $TaskName
    Start-Sleep -Seconds 2
    $state = (Get-ScheduledTask -TaskName $TaskName).State
    Write-Host ''
    Write-Host "已立即启动任务，当前 State = $state"
    Write-Host "如果 5 秒后 heartbeat.json 还是没出现，检查：powershell-ExecutionPolicy / 脚本路径 / 是否有别的实例已在跑"
}
