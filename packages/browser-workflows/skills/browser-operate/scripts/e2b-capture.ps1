param(
    [Parameter(Mandatory)][ValidatePattern('^[a-z0-9][a-z0-9-]*$')][string]$Owner,
    [Parameter(Mandatory)][string]$Url,
    [Parameter(Mandatory)][string]$Screenshot,
    [Parameter(Mandatory)][string]$ExpectedText
)
$ErrorActionPreference = 'Stop'
$uri = [Uri]$Url
if (-not $uri.IsAbsoluteUri -or $uri.Scheme -notin @('http', 'https')) { throw 'Url must be an absolute HTTP or HTTPS URL.' }
$destination = [IO.Path]::GetFullPath($Screenshot)
if ($destination.Contains('=')) { throw 'Screenshot path cannot contain =.' }
$source = if ($env:AGENTHUB_SOURCE) { $env:AGENTHUB_SOURCE } else { [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../../../..')) }
$runner = Join-Path $source 'scripts/e2b-run.mjs'
if (-not $env:AGENTHUB_SOURCE -and -not (Test-Path -LiteralPath $runner -PathType Leaf) -and (Test-Path -LiteralPath 'C:/Repos/shmindmaster/agenthub/scripts/e2b-run.mjs' -PathType Leaf)) {
    $source = 'C:/Repos/shmindmaster/agenthub'
    $runner = Join-Path $source 'scripts/e2b-run.mjs'
}
if (-not (Test-Path -LiteralPath $runner -PathType Leaf)) { throw 'Set AGENTHUB_SOURCE to an AgentHub checkout containing scripts/e2b-run.mjs.' }
$wrapper = if ($env:AGENTHUB_E2B_LAUNCHER) { $env:AGENTHUB_E2B_LAUNCHER } else { 'C:/Repos/shmindmaster/agenthub-private/scripts/e2b-run.ps1' }
$encodedUrl = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($uri.AbsoluteUri))
$encodedText = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($ExpectedText))
$command = @"
set -eu
python3 -m pip install --user --quiet websocket-client
export DISPLAY=:0
Xvfb :0 -screen 0 1280x800x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
sleep 2
url=`$(printf %s '$encodedUrl' | base64 -d)
google-chrome --no-sandbox --disable-dev-shm-usage --no-first-run --user-data-dir=/tmp/agenthub-chrome --remote-debugging-port=9222 --remote-allow-origins='*' --window-size=1280,800 "`$url" >/tmp/chrome.log 2>&1 &
python3 - <<'PY'
import base64, json, time, urllib.request
import websocket
expected = base64.b64decode('$encodedText').decode()
deadline = time.monotonic() + 45
last_error = 'page not ready'
while time.monotonic() < deadline:
    try:
        with urllib.request.urlopen('http://127.0.0.1:9222/json', timeout=2) as response:
            pages = json.load(response)
        page = next(p for p in pages if p.get('type') == 'page' and p.get('url', '').startswith(('http://', 'https://')))
        ws = websocket.create_connection(page['webSocketDebuggerUrl'], timeout=2, suppress_origin=True)
        ws.send(json.dumps({'id': 1, 'method': 'Runtime.evaluate', 'params': {'expression': 'JSON.stringify({ready: document.readyState, text: document.body?.innerText || "", url: location.href})', 'returnByValue': True}}))
        result = json.loads(ws.recv())
        ws.close()
        state = json.loads(result['result']['result']['value'])
        if state['ready'] == 'complete' and expected in state['text'] and state['url'].startswith(('http://', 'https://')):
            print('Browser page ready:', state['url'])
            break
    except (OSError, ValueError, KeyError, StopIteration, websocket.WebSocketException) as error:
        last_error = repr(error)
    time.sleep(1)
else:
    raise SystemExit('Browser did not load the expected page text within 45 seconds: ' + last_error)
PY
scrot /tmp/agenthub-browser.png
"@
$runArgs = @('--owner', $Owner, '--repo', $source, '--archive', '--template', 'desktop', '--minutes', '5', '--get', "/tmp/agenthub-browser.png=$destination", '--', $command)
if (Test-Path -LiteralPath $wrapper -PathType Leaf) {
    $hostExe = (Get-Process -Id $PID).Path
    & $hostExe -NoProfile -File $wrapper @runArgs
} else {
    & node $runner @runArgs
}
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$png = [IO.File]::ReadAllBytes($destination)
if ($png.Length -lt 8 -or [BitConverter]::ToString($png[0..7]) -ne '89-50-4E-47-0D-0A-1A-0A') { throw 'Retrieved screenshot is not a PNG.' }
Write-Output "Screenshot saved to $destination"
