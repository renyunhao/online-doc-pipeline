#Requires -Version 5.1
<#
.SYNOPSIS
    一次性安装「浏览器 → 本机管线」桥接（Chrome / Edge Native Messaging Host）。

.DESCRIPTION
    这是唯一需要手动执行的一步（双击 Install-NativeHost.cmd 也可以）。装完之后：
      用户只要在在线文档页面点一次「文件 → 下载 → 导出为 Excel」
        → 扩展的 downloads.onChanged 直接通知本机宿主
        → 宿主把文件搬进队列并拉起一次性 worker
        → 备份 / 覆盖 / Unity 导表 / 失败回滚全部自动完成。
    不需要常驻监听进程、不需要登录自启计划任务、不需要每次手动跑 -Once。

    原理：浏览器的沙箱不允许扩展启动本机进程，Chrome 只允许通过 Native Messaging 调用
    一个已注册的本机宿主。注册信息写 HKCU（当前用户，通常不需要管理员）：
      HKCU\Software\Google\Chrome\NativeMessagingHosts\com.ryh.online_doc_pipeline
      HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.ryh.online_doc_pipeline
      HKCU\Software\Chromium\NativeMessagingHosts\com.ryh.online_doc_pipeline
    allowed_origins 不能写通配符，所以扩展 manifest.json 里固定了 key，
    扩展 ID 恒为 jnfcbiapoinbmdlmpnamlbbnjpgpbaec。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\Install-NativeHost.ps1
    powershell -ExecutionPolicy Bypass -File .\Install-NativeHost.ps1 -Check
    powershell -ExecutionPolicy Bypass -File .\Install-NativeHost.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    # manifest.json 里固定 key 推导出的扩展 ID；换 key 时才需要覆盖
    [string]$ExtensionId = 'jnfcbiapoinbmdlmpnamlbbnjpgpbaec',

    [switch]$Uninstall,
    [switch]$Check
)

$ErrorActionPreference = 'Stop'

$HostName    = 'com.ryh.online_doc_pipeline'
$LocalDir    = $PSScriptRoot
$NativeDir   = Join-Path $LocalDir 'native-host'
$HostCmd     = Join-Path $NativeDir 'doc-native-host.cmd'
$HostScript  = Join-Path $NativeDir 'DocNativeHost.ps1'
$Worker      = Join-Path $NativeDir 'Invoke-DocQueue.ps1'
$Manifest    = Join-Path $NativeDir ($HostName + '.json')
$HostNamePattern = '^[a-z0-9_]+(\.[a-z0-9_]+)*$'

$RegistryKeys = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName"
)

if ($HostName -notmatch $HostNamePattern) { throw "宿主名不合法：$HostName" }
if ($ExtensionId -notmatch '^[a-p]{32}$') { throw "扩展 ID 不合法：$ExtensionId" }

if ($Uninstall) {
    foreach ($key in $RegistryKeys) {
        if (Test-Path -LiteralPath $key) {
            Remove-Item -LiteralPath $key -Recurse -Force
            Write-Host "已删除注册表项：$key"
        }
    }
    Write-Host ''
    Write-Host '桥接已卸载（脚本文件保留）。之后导出会退回「只下载不导表」，需要手动跑：'
    Write-Host ('  powershell -ExecutionPolicy Bypass -File "' + (Join-Path $LocalDir 'Run-Pipeline.ps1') + '" -File "<下载文件路径>"')
    exit 0
}

foreach ($path in @($HostCmd, $HostScript, $Worker)) {
    if (-not (Test-Path -LiteralPath $path)) { throw "缺少桥接文件：$path" }
}

# Chrome 要求 host manifest 是严格 JSON，不能带 UTF-8 BOM；用无 BOM 的 UTF8 写。
$manifestData = [ordered]@{
    name            = $HostName
    description     = '在线文档生产线 文本表自动导表桥接（下载完成即触发一次本机管线）'
    path            = $HostCmd
    type            = 'stdio'
    allowed_origins = @('chrome-extension://' + $ExtensionId + '/')
}
$manifestJson = $manifestData | ConvertTo-Json -Depth 4
[IO.File]::WriteAllText($Manifest, $manifestJson, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "已写入宿主清单：$Manifest"
Write-Host ("  allowed_origins: chrome-extension://$ExtensionId/")

# 历史包名只保留注册项没有任何好处，还会让浏览器缓存到已废弃的宿主名。
# 安装时顺手删掉，避免换机器/改名后留下指向不存在目录的僵尸键。
$legacyHostNames = @('com.hg4.kdocs_pipeline', 'com.hg4.doc_pipeline')
foreach ($browser in @('Google\Chrome', 'Microsoft\Edge', 'Chromium')) {
    foreach ($legacy in $legacyHostNames) {
        $legacyKey = "HKCU:\Software\$browser\NativeMessagingHosts\$legacy"
        if (Test-Path -LiteralPath $legacyKey) {
            Remove-Item -LiteralPath $legacyKey -Recurse -Force -ErrorAction SilentlyContinue
            Write-Host "已清理历史注册项：$legacyKey"
        }
    }
}

foreach ($key in $RegistryKeys) {
    $parent = Split-Path -Parent $key
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -Path $parent -Force | Out-Null
    }
    if (-not (Test-Path -LiteralPath $key)) {
        New-Item -Path $key -Force | Out-Null
    }
    Set-Item -Path $key -Value $Manifest
    Write-Host "已注册：$key"
}

Write-Host ''
Write-Host '一次性安装完成。接下来：'
Write-Host '  1) chrome://extensions（或 edge://extensions）里刷新本扩展（manifest 变了必须刷新）'
Write-Host '  2) 完全退出并重启 Chrome/Edge（浏览器只在启动时读注册表/宿主清单）'
Write-Host '  3) 侧边栏点「检测本机桥接」，出现 protocol=1 即通'
Write-Host '  4) 在在线文档页面点「文件 → 下载 → 导出为 Excel」，之后无需再敲任何命令'
Write-Host ''
Write-Host "固定扩展 ID：$ExtensionId（manifest.json 里的 key 保证它不变）"
Write-Host '如果 chrome://extensions 显示的 ID 不是这个，说明扩展没刷新，或 key 被改过。'

if ($Check) {
    Write-Host ''
    Write-Host '--- 自检 ---'
    $parsed = Get-Content -LiteralPath $Manifest -Raw -Encoding UTF8 | ConvertFrom-Json
    Write-Host ("  manifest name : " + $parsed.name)
    Write-Host ("  manifest path : " + $parsed.path)
    Write-Host ("  allowed_origins: " + ($parsed.allowed_origins -join ', '))
    foreach ($key in $RegistryKeys) {
        $value = (Get-Item -LiteralPath $key).GetValue('')
        Write-Host ("  registry      : $key => $value")
    }
    Write-Host ''
    Write-Host '宿主自检（不经过 Chrome，直接跑一次内部 ping）：'
    & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $HostScript -SelfTest
    Write-Host ''
    Write-Host '注意：这里只能验证本机文件与注册表；浏览器侧是否真的连上，用侧边栏「检测本机桥接」确认。'
}
