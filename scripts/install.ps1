# Installs the standalone workler executable (no Node.js needed) from GitHub Releases on Windows:
#   irm https://github.com/YJJosh/Workler/releases/latest/download/install.ps1 | iex
# $env:WORKLER_VERSION pins a release (e.g. 0.6.0); $env:WORKLER_INSTALL_DIR replaces
# %LOCALAPPDATA%\Programs\workler; $env:WORKLER_NO_MODIFY_PATH=1 leaves the user PATH alone.
# Runs in a script block, so `iex` leaves no variables or preferences behind in the caller's session.

& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $repo = 'YJJosh/Workler'
  $archive = 'workler-windows-x64.zip'

  # Windows PowerShell 5.1 can default to TLS 1.0, which GitHub refuses. SystemDefault (0) already allows TLS 1.2
  # and 1.3; adding a flag to it would turn 1.3 off for the rest of the session.
  if ($PSVersionTable.PSVersion.Major -lt 6) {
    $tls = [Net.ServicePointManager]::SecurityProtocol
    if ([int]$tls -ne 0 -and -not ($tls -band [Net.SecurityProtocolType]::Tls12)) {
      [Net.ServicePointManager]::SecurityProtocol = $tls -bor [Net.SecurityProtocolType]::Tls12
    }
  }

  $arch = $env:PROCESSOR_ARCHITEW6432
  if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
  if ($arch -eq 'ARM64') {
    Write-Host 'note: this is the x64 build; Windows on Arm runs it through emulation'
  } elseif ($arch -ne 'AMD64') {
    throw "workler install: no standalone build for $arch; install with npm instead: npm install -g workler"
  }

  $version = "$env:WORKLER_VERSION" -replace '^v', ''
  if ($env:WORKLER_VERSION -and -not $version) { throw "workler install: WORKLER_VERSION=$env:WORKLER_VERSION is not a version such as 0.6.0" }
  if ($env:WORKLER_DOWNLOAD_BASE) {
    $base = $env:WORKLER_DOWNLOAD_BASE.TrimEnd('/')
    # The checksum file comes from the same place, so plain HTTP is only for a test server on this machine.
    if ($base -notmatch '^https://' -and $base -notmatch '^http://(127\.0\.0\.1|localhost)(:[0-9]+)?(/|\z)') {
      throw "workler install: WORKLER_DOWNLOAD_BASE=$base must be an https:// URL"
    }
  } elseif ($version) {
    if ($version -notmatch '^[0-9A-Za-z.-]+\z') { throw "workler install: WORKLER_VERSION=$version is not a version such as 0.6.0" }
    $base = "https://github.com/$repo/releases/download/v$version"
  } else {
    $base = "https://github.com/$repo/releases/latest/download"
  }
  $dir = $env:WORKLER_INSTALL_DIR
  if (-not $dir) { $dir = Join-Path $env:LOCALAPPDATA 'Programs\workler' }
  # Relative to PowerShell's current folder, which .NET's own path functions do not follow.
  $dir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($dir).TrimEnd('\')

  $staged = $null
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('workler-install-' + [Guid]::NewGuid())
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    Write-Host "downloading $base/$archive"
    Invoke-WebRequest -UseBasicParsing -Uri "$base/$archive" -OutFile (Join-Path $tmp $archive)
    Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS" -OutFile (Join-Path $tmp 'SHA256SUMS')

    $entries = @(Get-Content -LiteralPath (Join-Path $tmp 'SHA256SUMS') | ForEach-Object {
        $fields = $_ -split '\s+', 2
        if ($fields.Count -eq 2 -and ($fields[1] -eq $archive -or $fields[1] -eq "*$archive")) { $fields[0] }
      })
    if ($entries.Count -ne 1) { throw "workler install: SHA256SUMS needs exactly one entry for $archive, found $($entries.Count)" }
    # -ErrorAction Stop: Get-FileHash and Expand-Archive are module functions, which $ErrorActionPreference does not reach.
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $tmp $archive) -ErrorAction Stop).Hash
    if ($actual -ne $entries[0]) { throw "workler install: checksum mismatch for ${archive}: expected $($entries[0]), got $actual" }
    Write-Host "verified sha256 $($actual.ToLowerInvariant())"

    Expand-Archive -LiteralPath (Join-Path $tmp $archive) -DestinationPath (Join-Path $tmp 'x') -ErrorAction Stop
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $target = Join-Path $dir 'workler.exe'
    # Staged beside the target and run before the swap, so a build that cannot start here leaves the old one in place.
    # A random name, so Copy-Item cannot write through a link planted under a guessable one.
    $staged = Join-Path $dir ".workler.install.$([Guid]::NewGuid()).exe"
    Copy-Item -LiteralPath (Join-Path $tmp 'x\workler.exe') -Destination $staged
    $installed = $null
    try {
      $installed = & $staged --version
      if ($LASTEXITCODE -ne 0) { $installed = $null }
    } catch {
      # Windows could not start it at all.
    }
    if (-not $installed) {
      throw 'workler install: the downloaded workler does not run on this system; the existing installation, if any, is unchanged'
    }
    # Windows locks a running exe against overwrite but allows a rename, so an old copy moves aside first. Old copies
    # still running from earlier updates cannot be deleted yet; a later update removes them.
    Get-ChildItem -LiteralPath $dir -Filter 'workler.exe.*.old' | Remove-Item -Force -ErrorAction SilentlyContinue
    $old = "$target.$PID.old"
    # finally, not catch: Ctrl+C between the two renames skips catch blocks but runs finally.
    try {
      if (Test-Path -LiteralPath $target) { Move-Item -LiteralPath $target -Destination $old }
      Move-Item -LiteralPath $staged -Destination $target
      $staged = $null
    } finally {
      if ($staged -and (Test-Path -LiteralPath $old) -and -not (Test-Path -LiteralPath $target)) {
        Move-Item -LiteralPath $old -Destination $target
      }
    }
    Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue
    Write-Host "installed workler $installed to $target"

    # The registry value as stored: the .NET getter expands entries such as %USERPROFILE% and the setter would
    # write them back expanded, for good.
    $key = Get-Item -Path 'HKCU:\Environment'
    $userPath = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    $onPath = @($userPath.Split(';') | Where-Object { [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\') -ieq $dir }).Count -gt 0
    if (-not $onPath) {
      if ($env:WORKLER_NO_MODIFY_PATH -eq '1') {
        Write-Host "add $dir to your PATH to run workler by name"
      } elseif ($dir -match '[;%]') {
        # A ; would split the entry in two and a % would expand at logon, since the value is REG_EXPAND_SZ.
        Write-Host "$dir cannot go on PATH (it holds ; or %); run $target, or install into another folder with WORKLER_INSTALL_DIR"
      } else {
        $newPath = if ($userPath) { "$dir;$userPath" } else { $dir }
        Set-ItemProperty -Path 'HKCU:\Environment' -Name 'Path' -Value $newPath -Type ExpandString
        # Setting any user variable through .NET broadcasts WM_SETTINGCHANGE, so new terminals see the new Path.
        [Environment]::SetEnvironmentVariable('WORKLER_INSTALL_REFRESH', '1', 'User')
        [Environment]::SetEnvironmentVariable('WORKLER_INSTALL_REFRESH', $null, 'User')
        $env:Path = "$dir;$env:Path"
        Write-Host "added $dir to your user PATH; open a new terminal to use it there"
      }
    }
    # New terminals search the machine Path, then the user Path. Only a note, so a malformed entry never fails the install.
    try {
      $searchPath = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
      foreach ($folder in $searchPath.Split(';')) {
        if (-not $folder) { continue }
        $found = $null
        try {
          $found = @('workler.exe', 'workler.cmd', 'workler.ps1', 'workler.bat') | ForEach-Object { Join-Path $folder $_ } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
        } catch {
          # An entry on a missing drive or with characters a path cannot hold.
        }
        if ($found) {
          if ($found -ine $target) {
            Write-Host "note: $found comes first on your PATH (an npm install?), so ``workler`` runs that one"
          }
          break
        }
      }
    } catch {
    }
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
      Write-Host 'note: workler needs git, which is not on your PATH'
    }
  } finally {
    if ($staged) { Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
}
