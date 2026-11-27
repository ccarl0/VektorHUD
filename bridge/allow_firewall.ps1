# Lets the Quest reach the VektorHUD bridge through Windows Firewall.
# - allows incoming TCP on the bridge ports, only from the local network (all network profiles)
# - offers to disable inbound rules that BLOCK Python (Windows creates these when the
#   firewall prompt is dismissed, and block rules win over allow rules)

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
    Start-Process powershell -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
    exit
}

$httpPort = 8080
$httpsPort = 8443
try {
    $cfg = Get-Content (Join-Path $PSScriptRoot 'config.json') -Raw | ConvertFrom-Json
    if ($cfg.http_port) { $httpPort = [int]$cfg.http_port }
    if ($cfg.https_port) { $httpsPort = [int]$cfg.https_port }
} catch { }

Write-Host ""
Write-Host "Network connections on this PC:"
Get-NetConnectionProfile | Format-Table InterfaceAlias, Name, NetworkCategory -AutoSize

Remove-NetFirewallRule -DisplayName 'VektorHUD bridge' -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName 'VektorHUD bridge' -Direction Inbound -Action Allow -Protocol TCP `
    -LocalPort $httpPort, $httpsPort -RemoteAddress LocalSubnet -Profile Any | Out-Null
Write-Host "OK: firewall now allows TCP ports $httpPort and $httpsPort from your local network."
Write-Host ""

$blocks = @(Get-NetFirewallApplicationFilter | Where-Object { $_.Program -like '*python*' } | Get-NetFirewallRule |
    Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' -and $_.Enabled -eq 'True' })
if ($blocks.Count -gt 0) {
    Write-Host "These firewall rules BLOCK Python from receiving connections:"
    $blocks | Format-Table DisplayName, Profile -AutoSize
    $answer = Read-Host "Disable them so the Quest can connect? (y/n)"
    if ($answer -eq 'y') {
        $blocks | Disable-NetFirewallRule
        Write-Host "Disabled. (Re-enable them in 'Windows Defender Firewall with Advanced Security' if needed.)"
    }
} else {
    Write-Host "No rules blocking Python were found."
}
Write-Host ""
Read-Host "Done. Restart the bridge, then press Enter to close this window"
