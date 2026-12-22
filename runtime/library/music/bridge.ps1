param(
	[int]$Port = 24813,
	[switch]$Install,
	[switch]$Uninstall,
	[switch]$Yes,
	[string]$BaseUrl = "https://raw.githubusercontent.com/jashxn/Ethos/main/runtime/library/music"
)

$ErrorActionPreference = "Stop"
$MaxFrame = 262144
$Text = [System.Net.WebSockets.WebSocketMessageType]::Text
$None = [System.Threading.CancellationToken]::None

function Write-Step([string]$message, [string]$color = "Gray") {
	Write-Host ("  {0}  {1}" -f (Get-Date -Format "HH:mm:ss"), $message) -ForegroundColor $color
}

function Find-Spicetify {
	$command = Get-Command spicetify -ErrorAction SilentlyContinue
	if ($command) {
		return $command.Source
	}
	$candidate = Join-Path $env:LOCALAPPDATA "spicetify\spicetify.exe"
	if (Test-Path $candidate) {
		return $candidate
	}
	return $null
}

function Find-ExtensionsFolder([string]$exe) {
	$userdata = & $exe path userdata 2>$null | Select-Object -Last 1
	if ($userdata -and (Test-Path $userdata.Trim())) {
		return Join-Path $userdata.Trim() "Extensions"
	}
	$listed = & $exe path -e 2>$null | Select-Object -Last 1
	if ($listed -and (Test-Path $listed.Trim())) {
		$item = Get-Item $listed.Trim()
		if ($item.PSIsContainer) {
			return $item.FullName
		}
		return $item.DirectoryName
	}
	return $null
}

$InstallDir = Join-Path $env:LOCALAPPDATA "Ethos\music"
$Installed = Join-Path $InstallDir "bridge.ps1"
$RunKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$RunName = "EthosMusicBridge"
$SpicetifyDir = Join-Path $env:LOCALAPPDATA "spicetify"
$UndoCommand = "powershell -ExecutionPolicy Bypass -File `"$Installed`" -Uninstall"

function Use-Tls12 {
	[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}

function Test-Elevated {
	$identity = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
	return $identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# $null when it can't tell (Get-AppxPackage is missing in some PowerShell 7 setups).
function Test-Spotify {
	if (Test-Path (Join-Path $env:APPDATA "Spotify\Spotify.exe")) {
		return $true
	}
	try {
		return [bool](Get-AppxPackage -Name "SpotifyAB.SpotifyMusic" -ErrorAction Stop)
	} catch {
		return $null
	}
}

# The same steps as Spicetify's own installer (latest release zip from its GitHub into
# %LOCALAPPDATA%\spicetify, then onto PATH), without its questions.
function Install-Spicetify {
	Use-Tls12
	$arch = switch ($env:PROCESSOR_ARCHITECTURE) { "AMD64" { "x64" } "ARM64" { "arm64" } default { "x32" } }
	$version = (Invoke-RestMethod -Uri "https://api.github.com/repos/spicetify/cli/releases/latest").tag_name -replace "^v", ""
	if ($version -notmatch '^\d+\.\d+\.\d+$') {
		throw "Couldn't read Spicetify's latest version from GitHub. Try again in a minute."
	}
	$zip = Join-Path ([IO.Path]::GetTempPath()) "spicetify-$version.zip"
	Write-Step "Downloading Spicetify $version from github.com/spicetify/cli"
	Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/spicetify/cli/releases/download/v$version/spicetify-$version-windows-$arch.zip" -OutFile $zip
	New-Item -ItemType Directory -Force -Path $SpicetifyDir | Out-Null
	Expand-Archive -Path $zip -DestinationPath $SpicetifyDir -Force
	Remove-Item -Force $zip
	$userPath = [Environment]::GetEnvironmentVariable("PATH", "User")
	if (-not $userPath) {
		$userPath = ""
	}
	if (($userPath -split ";") -notcontains $SpicetifyDir) {
		[Environment]::SetEnvironmentVariable("PATH", (@($userPath.TrimEnd(";"), $SpicetifyDir) | Where-Object { $_ }) -join ";", "User")
	}
	if (($env:PATH -split ";") -notcontains $SpicetifyDir) {
		$env:PATH = "$env:PATH;$SpicetifyDir"
	}
	Write-Step "Installed Spicetify to $SpicetifyDir and added it to your PATH" "Green"
	return Join-Path $SpicetifyDir "spicetify.exe"
}

# A first run must back up Spotify before patching it, and a Spotify update leaves an old
# backup behind; both need more than a plain apply.
function Invoke-SpicetifyApply([string]$exe, [string]$extensions) {
	$backup = Join-Path (Split-Path $extensions) "Backup"
	$backedUp = (Test-Path $backup) -and (Get-ChildItem $backup -ErrorAction SilentlyContinue | Select-Object -First 1)
	$steps = [System.Collections.Generic.List[string[]]]::new()
	if ($backedUp) {
		$steps.Add(@("apply"))
		$steps.Add(@("restore", "backup", "apply"))
	} else {
		$steps.Add(@("backup", "apply"))
	}
	foreach ($step in $steps) {
		& $exe @step | Out-Host
		if ($LASTEXITCODE -eq 0) {
			return
		}
	}
	throw "Spicetify couldn't patch Spotify. Run 'spicetify backup apply' yourself to see why, then run this installer again."
}

function Install-Extension([string]$exe) {
	$folder = Find-ExtensionsFolder $exe
	if (-not $folder) {
		throw "Couldn't find Spicetify's Extensions folder. Open Spotify once, then run this again."
	}
	New-Item -ItemType Directory -Force -Path $folder | Out-Null
	$target = Join-Path $folder "ethos-music.js"
	$local = if ($PSScriptRoot) { Join-Path $PSScriptRoot "ethos-music.js" } else { $null }
	$fresh = Join-Path ([IO.Path]::GetTempPath()) "ethos-music.js"
	if ($local -and (Test-Path $local)) {
		Copy-Item -Force $local $fresh
	} else {
		Use-Tls12
		Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/ethos-music.js" -OutFile $fresh
	}
	$same = (Test-Path $target) -and ((Get-FileHash $fresh).Hash -eq (Get-FileHash $target).Hash)
	$listed = (& $exe config extensions 2>$null | Out-String) -match "ethos-music\.js"
	if ($same -and $listed) {
		Remove-Item -Force $fresh
		Write-Step "The Ethos extension is already installed and up to date" "Green"
		return $target
	}
	Move-Item -Force $fresh $target
	Write-Step "Put ethos-music.js in $folder"
	if (-not $listed) {
		& $exe config extensions ethos-music.js | Out-Null
		if ($LASTEXITCODE -ne 0) {
			throw "'spicetify config extensions ethos-music.js' failed. Run it yourself to see why."
		}
	}
	Write-Step "Patching Spotify with Spicetify (Spotify restarts once)"
	Invoke-SpicetifyApply $exe $folder
	Write-Step "Spotify now has the Ethos button in its top bar" "Green"
	return $target
}

function Test-Bridge {
	try {
		$status = Invoke-RestMethod -Uri "http://localhost:$Port/" -TimeoutSec 2
		return $status.name -eq "ethos-music-bridge"
	} catch {
		return $false
	}
}

function Stop-InstalledBridge {
	Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" |
		Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($Installed) } |
		ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

# Copies this script to %LOCALAPPDATA% and starts it hidden at every sign-in, so nothing stays open.
function Install-Autostart {
	New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
	$local = if ($PSCommandPath) { $PSCommandPath } else { $null }
	if ($local -and ((Resolve-Path $local).Path -ne $Installed)) {
		Copy-Item -Force $local $Installed
	} elseif (-not $local) {
		Use-Tls12
		Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/bridge.ps1" -OutFile $Installed
	}
	$shell = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Installed`" -Port $Port"
	# conhost --headless keeps even the brief console flash away; older Windows just ignores it.
	$conhost = Join-Path $env:SystemRoot "System32\conhost.exe"
	$command = if (Test-Path $conhost) { "`"$conhost`" --headless $shell" } else { $shell }
	Set-ItemProperty -Path $RunKey -Name $RunName -Value $command
	Write-Step "Added the startup entry, so the bridge starts when you sign in to Windows"
	Stop-InstalledBridge
	if (Test-Bridge) {
		Write-Step "A bridge is already running on port $Port; the installed one takes over next sign-in" "Yellow"
		return
	}
	if (Test-Path $conhost) {
		Start-Process -FilePath $conhost -ArgumentList "--headless $shell" -WindowStyle Hidden
	} else {
		Start-Process -FilePath "powershell.exe" -ArgumentList $shell.Substring("powershell.exe ".Length) -WindowStyle Hidden
	}
	for ($try = 0; $try -lt 20 -and -not (Test-Bridge); $try++) {
		Start-Sleep -Milliseconds 250
	}
	if (-not (Test-Bridge)) {
		throw "The bridge didn't start. Run '$Installed' yourself to see why."
	}
	Write-Step "Bridge running in the background on port $Port" "Green"
}

function Write-Line([string]$label, [string]$text, [string]$color = "Gray") {
	Write-Host ("    {0,-16}{1}" -f $label, $text) -ForegroundColor $color
}

function Show-Plan([string]$spicetify) {
	Write-Host ""
	Write-Host "  Ethos Music setup" -ForegroundColor White
	Write-Host "  Links the Spotify app on this PC to Ethos in Roblox, so you can see and control" -ForegroundColor Gray
	Write-Host "  what's playing from inside the game. Everything stays on your Windows account:" -ForegroundColor Gray
	Write-Host "  no admin rights, no services, nothing in Program Files." -ForegroundColor Gray
	Write-Host ""
	Write-Host "  What this will do" -ForegroundColor White
	if ($spicetify) {
		Write-Line "1. Spicetify" "Already installed at $spicetify. Left as it is."
	} else {
		Write-Line "1. Spicetify" "Download the open-source Spicetify (spicetify.app) from its GitHub"
		Write-Line "" "releases into $SpicetifyDir and add it to your PATH."
		Write-Line "" "It lets Spotify load extensions by patching Spotify's app files."
	}
	Write-Line "2. Extension" "Put ethos-music.js in Spicetify's Extensions folder"
	Write-Line "" "($env:APPDATA\spicetify\Extensions) and re-patch Spotify."
	Write-Line "" "Spotify closes and reopens once."
	Write-Line "3. Bridge" "Copy this script to $Installed,"
	Write-Line "" "start it hidden now, and add a startup entry so it runs at sign-in:"
	Write-Line "" "HKCU\...\CurrentVersion\Run -> $RunName"
	Write-Host ""
	Write-Host "  What the bridge and extension do, and don't do" -ForegroundColor White
	Write-Host ("    - " + "The bridge listens on localhost:$Port only. Other PCs and websites can't reach it.") -ForegroundColor Gray
	Write-Host ("    - " + "It passes messages between Spotify and Roblox: what's playing, your queue and") -ForegroundColor Gray
	Write-Host ("      " + "playlists, and the play, skip, seek and volume buttons you press in Ethos.") -ForegroundColor Gray
	Write-Host ("    - " + "It sends nothing to Ethos servers, and reads no files, passwords or account details.") -ForegroundColor Gray
	Write-Host ("    - " + "Lyrics come from Spotify, or from lrclib.net (a free lyrics site), which is sent") -ForegroundColor Gray
	Write-Host ("      " + "the song's name and artist.") -ForegroundColor Gray
	Write-Host ("    - " + "It's plain PowerShell and JavaScript. Read both any time; the paths are above.") -ForegroundColor Gray
	Write-Host ""
	Write-Host "  Undo it all later with:" -ForegroundColor White
	Write-Line "" $UndoCommand "Cyan"
	Write-Host ""
}

function Show-Done([string]$spicetify, [bool]$installedSpicetify, [string]$extension) {
	Write-Host ""
	Write-Host "  Done. Here's what changed on this PC:" -ForegroundColor Green
	Write-Line "Spicetify" ($(if ($installedSpicetify) { "$spicetify (new)" } else { "$spicetify (already there)" }))
	Write-Line "Extension" $extension
	Write-Line "Bridge" "$Installed (running now)"
	Write-Line "Startup entry" "HKCU\Software\Microsoft\Windows\CurrentVersion\Run\$RunName"
	Write-Host ""
	Write-Host "  To undo:" -ForegroundColor White
	Write-Line "" $UndoCommand "Cyan"
	Write-Host ""
	Write-Host "  Open the Music page in Ethos. You can close this window." -ForegroundColor White
}

function Uninstall-All {
	Write-Host ""
	Write-Host "  Removing Ethos Music" -ForegroundColor White
	Remove-ItemProperty -Path $RunKey -Name $RunName -ErrorAction SilentlyContinue
	Write-Step "Removed the startup entry $RunName"
	Stop-InstalledBridge
	Remove-Item -Recurse -Force $InstallDir -ErrorAction SilentlyContinue
	Write-Step "Stopped the bridge and deleted $InstallDir"
	$exe = Find-Spicetify
	if ($exe) {
		$folder = Find-ExtensionsFolder $exe
		& $exe config extensions ethos-music.js- | Out-Null
		if ($folder) {
			Remove-Item -Force (Join-Path $folder "ethos-music.js") -ErrorAction SilentlyContinue
			Invoke-SpicetifyApply $exe $folder
		}
		Write-Step "Took the Ethos extension out of Spotify (Spotify restarts once)"
		Write-Host ""
		Write-Host "  Spicetify itself is still installed. To remove it too, run 'spicetify restore'," -ForegroundColor Gray
		Write-Host "  then delete $SpicetifyDir and $env:APPDATA\spicetify." -ForegroundColor Gray
	}
	Write-Host ""
	Write-Host "  Ethos Music is gone." -ForegroundColor Green
}

if ($Uninstall) {
	try {
		Uninstall-All
	} catch {
		Write-Host ""
		Write-Host "  $($_.Exception.Message)" -ForegroundColor Red
		exit 1
	}
	exit 0
}

if ($Install) {
	try {
		if (Test-Elevated) {
			throw "Run this in a normal PowerShell window, not as administrator. Everything installs to your own account, and Spicetify refuses to patch Spotify as admin."
		}
		if ((Test-Spotify) -eq $false) {
			throw "The Spotify desktop app isn't installed. Get it from spotify.com/download or the Microsoft Store, sign in once, then run this again."
		}
		$spicetify = Find-Spicetify
		Show-Plan $spicetify
		if (-not $Yes) {
			$answer = Read-Host "  Go ahead? [Y/n]"
			if ($answer -match '^\s*n') {
				Write-Host ""
				Write-Host "  Nothing was changed." -ForegroundColor Yellow
				exit 0
			}
		}
		Write-Host ""
		$installedSpicetify = $false
		if (-not $spicetify) {
			$spicetify = Install-Spicetify
			$installedSpicetify = $true
		}
		$extension = Install-Extension $spicetify
		Install-Autostart
		Show-Done $spicetify $installedSpicetify $extension
	} catch {
		Write-Host ""
		Write-Host "  $($_.Exception.Message)" -ForegroundColor Red
		Write-Host "  Anything already done stays in place; running this again picks up where it stopped." -ForegroundColor Gray
		exit 1
	}
	exit 0
}

$listener = [System.Net.HttpListener]::new()
$listener.Prefixes.Add("http://localhost:$Port/")
try {
	$listener.Start()
} catch {
	$running = $null
	try {
		$running = Invoke-RestMethod -Uri "http://localhost:$Port/" -TimeoutSec 2
	} catch {
	}
	Write-Host ""
	if ($running -and $running.name -eq "ethos-music-bridge") {
		Write-Host "  An Ethos bridge is already running on port $Port. Leave that one open." -ForegroundColor Yellow
	} else {
		Write-Host "  Port $Port is taken by another program. Pick another with -Port <number> and set the same port in Spotify and Ethos." -ForegroundColor Red
	}
	exit 1
}

$peers = [System.Collections.Generic.List[object]]::new()
$script:spotify = $null

function Get-RobloxPeers {
	return @($peers | Where-Object { $_.Role -eq "roblox" })
}

function Send-Text($peer, [string]$message) {
	$bytes = [System.Text.Encoding]::UTF8.GetBytes($message)
	try {
		$sent = $peer.Socket.SendAsync([System.ArraySegment[byte]]::new($bytes), $Text, $true, $None).Wait(2000)
		if (-not $sent) {
			Remove-Peer $peer
		}
	} catch {
		Remove-Peer $peer
	}
}

function Send-Bridge($peer) {
	Send-Text $peer ('{"type":"bridge","spotify":' + ($(if ($script:spotify) { "true" } else { "false" })) + '}')
}

function Send-Peers {
	if ($script:spotify) {
		Send-Text $script:spotify ('{"type":"peers","roblox":' + @(Get-RobloxPeers).Count + '}')
	}
}

function Remove-Peer($peer, [switch]$Quiet) {
	if (-not $peers.Remove($peer)) {
		return
	}
	try {
		if ($peer.Socket.State -eq [System.Net.WebSockets.WebSocketState]::Open) {
			$null = $peer.Socket.CloseOutputAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, "", $None).Wait(500)
		}
	} catch {
	}
	$peer.Socket.Dispose()
	if ($Quiet) {
		return
	}
	if ($peer.Role -eq "spotify") {
		if ($script:spotify -eq $peer) {
			$script:spotify = $null
		}
		Write-Step "Spotify disconnected" "Yellow"
		foreach ($other in Get-RobloxPeers) {
			Send-Bridge $other
		}
	} else {
		Write-Step "Roblox client left ($(@(Get-RobloxPeers).Count) linked)" "Yellow"
		Send-Peers
	}
}

function Start-Receive($peer) {
	$peer.Task = $peer.Socket.ReceiveAsync([System.ArraySegment[byte]]::new($peer.Buffer), $None)
}

function Send-Route($peer, [string]$message) {
	if ($peer.Role -eq "spotify") {
		foreach ($other in Get-RobloxPeers) {
			Send-Text $other $message
		}
	} elseif ($script:spotify) {
		Send-Text $script:spotify $message
	}
}

function Receive-Frame($peer) {
	$task = $peer.Task
	if ($task.IsFaulted -or $task.IsCanceled) {
		Remove-Peer $peer
		return
	}
	$result = $task.Result
	if ($result.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) {
		Remove-Peer $peer
		return
	}
	if (-not $peer.Oversize) {
		if ($peer.Data.Length + $result.Count -gt $MaxFrame) {
			$peer.Oversize = $true
			$peer.Data.SetLength(0)
		} else {
			$peer.Data.Write($peer.Buffer, 0, $result.Count)
		}
	}
	if ($result.EndOfMessage) {
		if (-not $peer.Oversize -and $result.MessageType -eq $Text) {
			Send-Route $peer ([System.Text.Encoding]::UTF8.GetString($peer.Data.ToArray()))
		}
		$peer.Data.SetLength(0)
		$peer.Oversize = $false
	}
	if ($peers.Contains($peer)) {
		Start-Receive $peer
	}
}

function Close-Response($context, [int]$status, [string]$body = "") {
	$response = $context.Response
	$response.StatusCode = $status
	if ($body) {
		$bytes = [System.Text.Encoding]::UTF8.GetBytes($body)
		$response.ContentType = "application/json"
		$response.OutputStream.Write($bytes, 0, $bytes.Length)
	}
	$response.Close()
}

function Test-Origin([string]$role, [string]$origin) {
	if (-not $origin) {
		return $true
	}
	if ($role -eq "spotify") {
		return $origin -match '^(https://([a-z0-9-]+\.)*spotify\.com|sp://[a-z0-9-]+)$'
	}
	return -not ($origin -match '^https?://' -or $origin -eq "null")
}

function Receive-Context($context) {
	$request = $context.Request
	$path = $request.Url.AbsolutePath.TrimEnd("/")
	if (-not $request.IsWebSocketRequest) {
		if ($path -eq "" -and $request.HttpMethod -eq "GET") {
			$status = [ordered]@{ name = "ethos-music-bridge"; version = 1; spotify = [bool]$script:spotify; roblox = @(Get-RobloxPeers).Count }
			Close-Response $context 200 ($status | ConvertTo-Json -Compress)
		} else {
			Close-Response $context 404
		}
		return
	}
	$role = switch ($path) { "/spotify" { "spotify" } "/roblox" { "roblox" } default { $null } }
	if (-not $role) {
		Close-Response $context 404
		return
	}
	if (-not (Test-Origin $role $request.Headers["Origin"])) {
		Write-Step "Refused a $role connection from $($request.Headers["Origin"])" "Red"
		Close-Response $context 403
		return
	}
	try {
		$socket = $context.AcceptWebSocketAsync([NullString]::Value).GetAwaiter().GetResult().WebSocket
	} catch {
		return
	}
	$peer = [pscustomobject]@{
		Role = $role
		Socket = $socket
		Buffer = New-Object byte[] 16384
		Data = [System.IO.MemoryStream]::new()
		Oversize = $false
		Task = $null
	}
	$peers.Add($peer)
	Start-Receive $peer
	if ($role -eq "spotify") {
		$previous = $script:spotify
		$script:spotify = $peer
		if ($previous) {
			Remove-Peer $previous -Quiet
		}
		Write-Step "Spotify linked" "Green"
		foreach ($other in Get-RobloxPeers) {
			Send-Bridge $other
		}
		Send-Peers
	} else {
		Write-Step "Roblox client joined ($(@(Get-RobloxPeers).Count) linked)" "Green"
		Send-Bridge $peer
		Send-Peers
	}
}

Write-Host ""
Write-Host "  Ethos music bridge" -ForegroundColor White
Write-Host "  Listening on ws://localhost:$Port  -  Ctrl+C to stop" -ForegroundColor DarkGray
Write-Host ""

$accept = $listener.GetContextAsync()
try {
	while ($listener.IsListening) {
		$tasks = [System.Threading.Tasks.Task[]](@($accept) + @($peers | ForEach-Object { $_.Task }))
		$index = [System.Threading.Tasks.Task]::WaitAny($tasks, 1000)
		if ($index -lt 0) {
			continue
		}
		if ($index -eq 0) {
			$completed = $accept
			$accept = $listener.GetContextAsync()
			if ($completed.Status -eq [System.Threading.Tasks.TaskStatus]::RanToCompletion) {
				Receive-Context $completed.Result
			}
		} else {
			Receive-Frame $peers[$index - 1]
		}
	}
} finally {
	foreach ($peer in @($peers)) {
		Remove-Peer $peer -Quiet
	}
	$listener.Stop()
	$listener.Close()
	Write-Host ""
	Write-Host "  Bridge stopped." -ForegroundColor DarkGray
}
