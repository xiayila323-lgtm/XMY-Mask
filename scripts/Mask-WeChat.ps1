param(
    [ValidateSet('a','b')][string]$Pilot = 'a',
    [ValidateSet('prepare','validate','inspect','skills','gateway','login','enroll','model-onboard','status','audit','schedule')][string]$Action = 'validate',
    [switch]$Experience,
    [string]$OpenClawEntry = (Join-Path $env:LOCALAPPDATA 'XMY-Mask\runtime-2026.11.8\node_modules\openclaw\openclaw.mjs'),
    [string]$WeixinPackage = (Join-Path $env:LOCALAPPDATA 'XMY-Mask\runtime-2026.11.8\node_modules\@tencent-weixin\openclaw-weixin'),
    [string]$Node = 'node'
)
$ErrorActionPreference = 'Stop'
$project = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$scope = if ($Experience) { 'experience' } else { 'pilot' }
$state = Join-Path $env:LOCALAPPDATA "XMY-Mask\$scope\$Pilot"
$workspace = Join-Path $state 'workspace'
$configPath = Join-Path $state 'openclaw.json'
$port = if ($Experience) { @{a=19821;b=19841}[$Pilot] } else { @{a=19621;b=19741}[$Pilot] }
$release = (Get-Content -LiteralPath (Join-Path $project 'package.json') -Raw | ConvertFrom-Json).version
$isolatedWeixin = Join-Path $state "vendor-$release"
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
function Assert-ExperienceAdapter($Config) {
    if ($Experience -and ($isolatedWeixin -notin $Config.plugins.load.paths -or
        !(Test-Path -LiteralPath (Join-Path $isolatedWeixin 'mask-output.mjs') -PathType Leaf))) {
        throw 'Use a newly prepared experience profile for this adapter version.'
    }
}
if ($Action -eq 'prepare') {
    if (Test-Path -LiteralPath $configPath) {
        Assert-ExperienceAdapter (Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json -AsHashtable)
    } else {
        $config = Get-Content -Raw -LiteralPath (Join-Path $project 'configs\openclaw.mask.json') | ConvertFrom-Json -AsHashtable
        $config.gateway.port = $port
        $config.gateway.auth = @{mode='token';token=[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()}
        $config.agents.defaults.workspace = $workspace
        $config.agents.entries.mask.workspace = $workspace
        $config.plugins.load.paths = @($WeixinPackage, (Join-Path $project 'plugins\xmy-mask-native'))
        if ($Experience) {
            if (!(Test-Path -LiteralPath $isolatedWeixin)) {
                & $nodePath (Join-Path $project 'scripts\prepare-mask-weixin.mjs') $WeixinPackage $isolatedWeixin $OpenClawEntry
                if ($LASTEXITCODE -ne 0) { throw 'The isolated Tencent adapter could not be prepared.' }
            }
            $config.plugins.load.paths[0] = $isolatedWeixin
            $config.plugins.entries.'xmy-mask-native'.config.proactive = @{directory=(Join-Path $state 'proactive');workspace=$workspace}
            $config.plugins.entries.'xmy-mask-native'.config.outputGuard = @{directory=(Join-Path $state 'private-output')}
            $config.agents.defaults.blockStreamingDefault = 'on'
            $config.agents.defaults.blockStreamingBreak = 'text_end'
            $config.agents.defaults.blockStreamingChunk = @{minChars=42;maxChars=260;breakPreference='sentence'}
            $config.agents.defaults.blockStreamingCoalesce = @{minChars=42;maxChars=260;idleMs=180}
            $config.agents.defaults.typingMode = 'instant'
            $config.agents.entries.mask.humanDelay = @{mode='off'}
            $config.agents.entries.mask.reasoningDefault = 'off'
            $config.messages = @{queue=@{mode='steer'};inbound=@{debounceMs=450}}
            $config.tools.alsoAllow += 'xmy_mask_notifications'
            $config.tools.gatewayPolicy.allow += 'xmy_mask_notifications'
            $config.tools.gatewayPolicy.actions.automations = @('status','list','get','runs')
            $config.commands.restart = $false
        }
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
        Assert-ExperienceAdapter $config
    }
    [pscustomobject]@{Pilot=$Pilot;Workspace=$workspace;GatewayPort=$port;Config=$configPath}
    return
}
if (!(Test-Path -LiteralPath $configPath)) { throw 'Prepare the isolated Mask pilot first.' }
$config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json -AsHashtable
Assert-ExperienceAdapter $config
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
    $existing = $config.plugins.entries.'xmy-mask-native'.config.binding
    if ($existing -and ($existing.accountId -ne $accountId -or $existing.peerId -ne $account.userId)) {
        throw 'Use a fresh state and workspace for a different owner.'
    }
    if (!$existing) {
        $config.plugins.entries.'xmy-mask-native'.config.binding = @{accountId=$accountId;peerId=$account.userId}
        $config.bindings = @(@{agentId='mask';match=@{channel='openclaw-weixin';accountId=$accountId;peer=@{kind='direct';id=$account.userId}}})
        if ($Experience) {
            $config.commands.text = $true
            $config.commands.allowFrom.'openclaw-weixin' = @($account.userId)
        }
        Save-Config $config $true
    }
    Write-Output 'Enrollment recorded for this pilot. Start its dedicated Gateway after validation.'
    return
}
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
    'schedule' { @('gateway','call','cron.list','--params','{"includeDisabled":true}','--expect-url',"ws://127.0.0.1:$port",'--json') }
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
    if ($Action -eq 'schedule') {
        if (!$Experience -or !$config.plugins.entries.'xmy-mask-native'.config.binding) {
            throw 'This job requires an enrolled isolated experience profile.'
        }
        $json = & $nodePath $OpenClawEntry @arguments | Out-String
        if ($LASTEXITCODE -ne 0) { throw 'Could not read the isolated scheduler.' }
        $rows = $json | ConvertFrom-Json
        $existingJobs = @($rows.jobs | Where-Object name -eq 'Mask proactive notifications')
        if ($existingJobs.Count -ne 0) {
            if ($existingJobs.Count -ne 1 -or !$existingJobs[0].enabled -or
                $existingJobs[0].agentId -ne 'mask' -or $existingJobs[0].delivery.mode -ne 'none' -or
                $existingJobs[0].failureAlert -ne $false) {
                throw 'An existing notification job needs review in the isolated scheduler.'
            }
            Write-Output 'The isolated Mask notification job is already registered.'
            return
        }
        $job = @{
            name='Mask proactive notifications'; agentId='mask'; enabled=$true
            schedule=@{kind='every';everyMs=60000}; sessionTarget='isolated'; wakeMode='now'
            payload=@{
                kind='command'; timeoutSeconds=90
                argv=@($nodePath, (Join-Path $project 'scripts\run-mask-proactive.mjs'), $state, $OpenClawEntry)
            }
            delivery=@{mode='none'}; failureAlert=$false
        } | ConvertTo-Json -Depth 10 -Compress
        $arguments = @('gateway','call','cron.add','--params',$job,'--expect-url',"ws://127.0.0.1:$port",'--json')
    }
    & $nodePath $OpenClawEntry @arguments
    if ($LASTEXITCODE -ne 0) { throw "OpenClaw pilot command exited with code $LASTEXITCODE" }
} finally {
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name,$previous[$name],'Process') }
}
