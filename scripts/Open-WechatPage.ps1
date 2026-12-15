param(
    [string]$ConfigPath = $env:OPENCLAW_CONFIG_PATH,
    [ValidateRange(1,65535)][int]$Port = 18790,
    [switch]$NoBrowser
)
$ErrorActionPreference = 'Stop'
$url = "http://127.0.0.1:$Port/"
$directory = Join-Path $PSScriptRoot '..\services\wechat-page'
function Test-MaskPage {
    try {
        $page = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 2 -MaximumRedirection 0
        return ($page.StatusCode -eq 200 -and $page.Content.Contains('id="generate"') -and $page.Content.Contains('/page.mjs'))
    } catch { return $false }
}
if (-not (Test-MaskPage)) {
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    if ($ConfigPath) { $env:OPENCLAW_CONFIG_PATH = $ConfigPath }
    $env:MASK_WECHAT_PAGE_PORT = "$Port"
    $server = Start-Process -FilePath $node -ArgumentList 'server.mjs' -WorkingDirectory $directory -WindowStyle Hidden -PassThru
    for ($i=0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 250
        if ((Test-MaskPage) -or $server.HasExited) { break }
    }
    if (-not (Test-MaskPage)) { throw "Mask page unavailable. Check the local configuration and port $Port." }
}
if ($NoBrowser) { Write-Output $url } else { Start-Process -FilePath $url }
