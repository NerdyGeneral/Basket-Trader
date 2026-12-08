import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { win32 } from 'node:path';

// The original Windows launcher used precisely these arguments. Refuse other
// scripts, added arguments, shell commands, and incomplete process information.
export function legacyCommandMatches(commandLine, executablePath) {
  if (typeof commandLine !== 'string' || typeof executablePath !== 'string' || /[\r\n]/.test(commandLine)) return false;
  if (win32.basename(executablePath).toLowerCase() !== 'node.exe' || !win32.isAbsolute(executablePath)) return false;
  const tokens = commandTokens(commandLine);
  return tokens !== null && matches(tokens, executablePath);
}

function commandTokens(commandLine) {
  const tokens = [];
  const pattern = /\s*(?:"([^"\r\n]+)"|([^\s"\r\n]+))/gy;
  let offset = 0;
  while (offset < commandLine.length) {
    pattern.lastIndex = offset;
    const match = pattern.exec(commandLine);
    if (!match) return commandLine.slice(offset).trim() === '' ? tokens : null;
    if (offset > 0 && !/^\s/.test(match[0])) return null;
    tokens.push(match[1] ?? match[2]);
    offset = pattern.lastIndex;
  }
  return tokens;
}

function matches(tokens, executablePath) {
  if (tokens.length !== 3 && tokens.length !== 4) return false;
  const [executable, flag, script, open] = tokens;
  const executableName = executable.toLowerCase();
  if (executableName !== 'node' && executableName !== 'node.exe' && win32.normalize(executable).toLowerCase() !== win32.normalize(executablePath).toLowerCase()) return false;
  if (flag !== '--experimental-strip-types' || (open !== undefined && open !== '--open')) return false;
  const normalizedScript = script.replaceAll('/', '\\');
  if (normalizedScript === 'local\\server.mjs') return true;
  return win32.isAbsolute(normalizedScript) && /^[a-z]:\\/i.test(normalizedScript) &&
    normalizedScript.endsWith('\\local\\server.mjs') &&
    !normalizedScript.split('\\').some(part => part === '.' || part === '..');
}

export function verifyLegacyCandidate(rows) {
  if (!Array.isArray(rows) || rows.length !== 1) throw new Error('Exactly one local Basket Studio listener was not found. Nothing was stopped.');
  const candidate = rows[0];
  if (candidate.localAddress !== '127.0.0.1' || candidate.localPort !== 4179 ||
      !Number.isSafeInteger(candidate.processId) || candidate.processId <= 0 ||
      typeof candidate.creationDate !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(candidate.creationDate) ||
      !legacyCommandMatches(candidate.commandLine, candidate.executablePath)) {
    throw new Error('The old server process could not be identified safely. Nothing was stopped.');
  }
  return candidate;
}

export function legacyAppRoot(candidate) {
  verifyLegacyCandidate([candidate]);
  const script = commandTokens(candidate.commandLine)[2].replaceAll('/', '\\');
  if (win32.isAbsolute(script)) return win32.dirname(win32.dirname(script));
  const runtimeDirectory = win32.dirname(candidate.executablePath);
  if (win32.basename(runtimeDirectory).toLowerCase() === 'runtime') return win32.dirname(runtimeDirectory);
  throw new Error(`The old server is PID ${candidate.processId}, but its app folder could not be verified. Nothing was stopped. In Task Manager, inspect that PID and its command line before ending the process.`);
}

export async function verifyLegacyFiles(candidate, read = readFile) {
  const root = legacyAppRoot(candidate);
  try {
    const [server, page] = await Promise.all([
      read(win32.join(root, 'local', 'server.mjs'), 'utf8'),
      read(win32.join(root, 'local', 'web', 'index.html'), 'utf8'),
    ]);
    if (!server.includes('RobinhoodMCP') || !server.includes('basket_session=') || !server.includes('http.createServer') || !page.includes('Basket Studio')) throw new Error();
  } catch {
    throw new Error('The old server folder could not be verified as Basket Studio. Nothing was stopped.');
  }
}

// These are fixed local OS commands. They do not change execution policy or
// query any remote machine. No credentials or HTTP session cookies are passed.
const LISTENER_QUERY = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$basketListeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.LocalAddress -eq '127.0.0.1' -and $_.LocalPort -eq 4179 })
$basketRows = @($basketListeners | ForEach-Object {
  $basketInfo = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = ' + [int]$_.OwningProcess) -ErrorAction Stop
  if ($null -eq $basketInfo -or $null -eq $basketInfo.CreationDate) { throw 'Process information unavailable.' }
  [pscustomobject]@{
    localAddress = [string]$_.LocalAddress
    localPort = [int]$_.LocalPort
    processId = [int]$basketInfo.ProcessId
    executablePath = [string]$basketInfo.ExecutablePath
    commandLine = [string]$basketInfo.CommandLine
    creationDate = $basketInfo.CreationDate.ToUniversalTime().ToString('o')
  }
})
ConvertTo-Json -InputObject $basketRows -Compress
`;

function powershell(command) {
  return new Promise((resolveResult, reject) => {
    execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
      encoding: 'utf8', timeout: 15_000, maxBuffer: 256 * 1024, windowsHide: true,
    }, (error, stdout) => {
      if (error) reject(new Error('Windows could not inspect or stop the verified old server. No other processes were targeted. Use the same Windows account that started Basket Studio.'));
      else resolveResult(stdout.trim());
    });
  });
}

async function inspectWindowsProcess() {
  let rows;
  try { rows = JSON.parse(await powershell(LISTENER_QUERY)); } catch {
    throw new Error('Windows could not verify which process owns Basket Studio. Nothing was stopped.');
  }
  return verifyLegacyCandidate(rows);
}

export function legacyTerminationCommand(candidate) {
  verifyLegacyCandidate([candidate]);
  // Transport strings as base64 JSON, never interpolate process command lines
  // into PowerShell source. The only target remains the validated single PID.
  const encoded = Buffer.from(JSON.stringify(candidate), 'utf8').toString('base64');
  return `
$ErrorActionPreference = 'Stop'
$basketExpected = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json
$basketHandle = Get-Process -Id ([int]$basketExpected.processId) -ErrorAction Stop
$null = $basketHandle.Handle
try {
  $basketListeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.LocalAddress -eq '127.0.0.1' -and $_.LocalPort -eq 4179 })
  if ($basketListeners.Count -ne 1 -or [int]$basketListeners[0].OwningProcess -ne [int]$basketExpected.processId) { throw 'Listener changed.' }
  $basketCurrent = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = ' + [int]$basketExpected.processId) -ErrorAction Stop
  if ($null -eq $basketCurrent -or $null -eq $basketCurrent.CreationDate -or
      $basketCurrent.CreationDate.ToUniversalTime().ToString('o') -cne $basketExpected.creationDate -or
      [string]$basketCurrent.ExecutablePath -cne $basketExpected.executablePath -or
      [string]$basketCurrent.CommandLine -cne $basketExpected.commandLine -or $basketHandle.HasExited) { throw 'Process changed.' }
  Stop-Process -InputObject $basketHandle -Force -ErrorAction Stop
  if (-not $basketHandle.WaitForExit(5000)) { throw 'Process has not exited.' }
  Write-Output 'BASKET_LEGACY_STOPPED'
} finally { $basketHandle.Dispose() }
`;
}

async function terminateWindowsProcess(candidate) {
  const result = await powershell(legacyTerminationCommand(candidate));
  if (result !== 'BASKET_LEGACY_STOPPED') throw new Error('The old process has not been confirmed stopped.');
}

export async function stopLegacyWindows({ verifyServer, inspect = inspectWindowsProcess, verifyFiles = verifyLegacyFiles, terminate = terminateWindowsProcess }) {
  if (typeof verifyServer !== 'function') throw new Error('The original authenticated server must be verified before stopping a process.');
  const candidate = verifyLegacyCandidate([await inspect()]);
  await verifyFiles(candidate);
  // A new process gets a new random cookie, so a restart invalidates this check.
  await verifyServer();
  await terminate(candidate);
}
