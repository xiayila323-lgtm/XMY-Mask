param(
    [ValidateSet('a','b')][string]$Pilot = 'a',
    [ValidateSet('prepare','validate','inspect','skills','gateway','login','enroll','model-onboard','status','audit')][string]$Action = 'validate',
    [string]$OpenClawEntry = (Join-Path $env:LOCALAPPDATA 'XMY-Mask\runtime-2026.11.8\node_modules\openclaw\openclaw.mjs'),
    [string]$WeixinPackage = (Join-Path $env:LOCALAPPDATA 'XMY-Mask\runtime-2026.11.8\node_modules\@tencent-weixin\openclaw-weixin'),
    [string]$Node = 'node'
)
$ErrorActionPreference = 'Stop'
$project = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$state = Join-Path $env:LOCALAPPDATA "XMY-Mask\pilot\$Pilot"
$workspace = Join-Path $state 'workspace'
$configPath = Join-Path $state 'openclaw.json'
$port = @{a=19621;b=19741}[$Pilot]
$nodePath = (Get-Command $Node -CommandType Application | Select-Object -First 1).Source
$OpenClawEntry = (Resolve-Path -LiteralPath $OpenClawEntry).Path
$WeixinPackage = (Resolve-Path -LiteralPath $WeixinPackage).Path
function Save-Config($Config, [bool]$Replace = $false) {
    $temp = $configPath + "." + [guid]::NewGuid().ToString('N') + ".tmp"
    [IO.File]::WriteAllText($temp, ($Config | ConvertTo-Json -Depth 30), [Text.UTF8Encoding]::new($false))
    if ($Replace) {
        $backup = $configPath + '.before-enroll-' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff')
        [IO.File]::Replace($temp,$configPath,$backup)
    } else {
        [IO.File]::Move($temp,$configPath)
    }
}
if ($Action -eq 'prepare') {
    if (!(Test-Path -LiteralPath $configPath)) {
        $config = Get-Content -Raw -LiteralPath (Join-Path $project 'configs\openclaw.mask.json') | ConvertFrom-Json -AsHashtable
        $config.gateway.port = $port
        $config.gateway.auth = @{mode='token';token=[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()}
        $config.agents.defaults.workspace = $workspace
        $config.agents.entries.mask.workspace = $workspace
        $config.plugins.load.paths = @($WeixinPackage, (Join-Path $project 'plugins\xmy-mask-native'))
        New-Item -ItemType Directory -Path $workspace -Force | Out-Null
        foreach ($file in @('AGENTS.md','BOOTSTRAP.md','CAPABILITIES.md','IDENTITY.md','SOUL.md')) {
            Copy-Item -LiteralPath (Join-Path $project "agent\$file") -Destination $workspace
        }
        foreach ($skill in @('xmy-office','xmy-professional')) {
            $destination = Join-Path $workspace "skills\$skill"
            New-Item -ItemType Directory -Path $destination -Force | Out-Null
            Copy-Item -LiteralPath (Join-Path $project "agent\skills\$skill\SKILL.md") -Destination $destination
        }
        Save-Config $config
    }
    [pscustomobject]@{Pilot=$Pilot;Workspace=$workspace;GatewayPort=$port;Config=$configPath}
    return
}
if (!(Test-Path -LiteralPath $configPath)) { throw 'Prepare the isolated Mask pilot first.' }
if ($Action -eq 'enroll') {
    $indexPath = Join-Path $state 'openclaw-weixin\accounts.json'
    if (!(Test-Path -LiteralPath $indexPath)) { throw 'Scan a new WeChat test account in this pilot first.' }
    $ids = @(Get-Content -Raw -LiteralPath $indexPath | ConvertFrom-Json)
    if ($ids.Count -ne 1 -or $ids[0] -notmatch '^[A-Za-z0-9_.@-]+$' -or $ids[0] -in @('.','..')) {
        throw 'Each isolated Mask instance must have exactly one provider account.'
    }
    $accountId = $ids[0]
    $accountFile = Join-Path $state "openclaw-weixin\accounts\$accountId.json"
    $account = Get-Content -Raw -LiteralPath $accountFile | ConvertFrom-Json -AsHashtable
    if (!$account.userId -or !$account.token) { throw 'No trusted WeChat owner is present in the authorization record.' }
    $config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json -AsHashtable
    $existing = $config.plugins.entries.'xmy-mask-native'.config.binding
    if ($existing -and ($existing.accountId -ne $accountId -or $existing.peerId -ne $account.userId)) {
        throw 'Use a fresh state and workspace for a different owner.'
    }
    if (!$existing) {
        $config.plugins.entries.'xmy-mask-native'.config.binding = @{accountId=$accountId;peerId=$account.userId}
        $config.bindings = @(@{agentId='mask';match=@{channel='openclaw-weixin';accountId=$accountId;peer=@{kind='direct';id=$account.userId}}})
        Save-Config $config $true
    }
    Write-Output 'Enrollment recorded for this pilot. Start its dedicated Gateway after validation.'
    return
}
$config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json -AsHashtable
if ($config.gateway.port -ne $port -or $config.gateway.bind -ne 'loopback' -or $config.agents.entries.mask.workspace -ne $workspace) {
    throw 'The pilot configuration no longer matches its isolated workspace and port.'
}
$arguments = switch ($Action) {
    'validate' { @('config','validate') }
    'inspect' { @('plugins','inspect','xmy-mask-native','--runtime') }
    'skills' { @('skills','list') }
    'gateway' { @('gateway','run') }
    'login' { @('channels','login','--channel','openclaw-weixin') }
    'model-onboard' { @('configure','--section','model') }
    'status' { @('channels','status','--probe') }
    'audit' { @('security','audit') }
}
$names = @(
    'OPENCLAW_HOME','OPENCLAW_STATE_DIR','OPENCLAW_CONFIG_PATH','OPENCLAW_CONFIG_DIR',
    'OPENCLAW_AGENT_DIR','OPENCLAW_WORKSPACE_DIR','OPENCLAW_PROFILE','OPENCLAW_GATEWAY_PORT',
    'OPENCLAW_GATEWAY_URL','OPENCLAW_GATEWAY_TOKEN','OPENCLAW_GATEWAY_PASSWORD'
)
$previous = @{}
foreach ($name in $names) { $previous[$name] = [Environment]::GetEnvironmentVariable($name,'Process') }
try {
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name,$null,'Process') }
    $env:OPENCLAW_HOME = $state
    $env:OPENCLAW_STATE_DIR = $state
    $env:OPENCLAW_CONFIG_PATH = $configPath
    & $nodePath $OpenClawEntry @arguments
    if ($LASTEXITCODE -ne 0) { throw "OpenClaw pilot command exited with code $LASTEXITCODE" }
} finally {
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name,$previous[$name],'Process') }
}
