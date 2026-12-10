'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path').win32;

const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const RUNNER_PREAMBLE = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
`;

const SAMPLE_SCRIPT = String.raw`
$os = @(CimCmdlets\Get-CimInstance -Query 'SELECT TotalVisibleMemorySize, FreePhysicalMemory FROM Win32_OperatingSystem')
if ($os.Count -ne 1 -or $null -eq $os[0].TotalVisibleMemorySize -or $null -eq $os[0].FreePhysicalMemory) {
  throw 'Physical memory counters are unavailable.'
}

$commit = $commitLimit = $kernelPool = $null
try {
  $perf = @(CimCmdlets\Get-CimInstance -Query 'SELECT CommittedBytes, CommitLimit, PoolPagedBytes, PoolNonpagedBytes FROM Win32_PerfRawData_PerfOS_Memory')
  if ($perf.Count -eq 1) {
    $commit = $perf[0].CommittedBytes
    $commitLimit = $perf[0].CommitLimit
    if ($null -ne $perf[0].PoolPagedBytes -and $null -ne $perf[0].PoolNonpagedBytes) {
      $kernelPool = $perf[0].PoolPagedBytes + $perf[0].PoolNonpagedBytes
    }
  }
} catch {}

$adapterShared = $null
try {
  $totalShared = [uint64]0
  $hasAdapter = $false
  foreach ($row in (CimCmdlets\Get-CimInstance -Query 'SELECT Name, SharedUsage FROM Win32_PerfRawData_GPUPerformanceCounters_GPUAdapterMemory')) {
    if ($row.Name -eq '_Total') { continue }
    if ([string]::IsNullOrWhiteSpace($row.Name) -or $null -eq $row.SharedUsage) { throw 'Missing adapter counter.' }
    $totalShared += $row.SharedUsage
    $hasAdapter = $true
  }
  if ($hasAdapter) { $adapterShared = $totalShared }
} catch {}

$gpuByPid = @{}
$hasProcessGpu = $false
try {
  foreach ($row in (CimCmdlets\Get-CimInstance -Query 'SELECT Name, SharedUsage FROM Win32_PerfRawData_GPUPerformanceCounters_GPUProcessMemory')) {
    if ($row.Name -eq '_Total') { continue }
    if ($row.Name -notmatch '^pid_([0-9]+)_' -or $null -eq $row.SharedUsage) { throw 'Missing process GPU counter.' }
    $processId = [int]$Matches[1]
    if (-not $gpuByPid.ContainsKey($processId)) { $gpuByPid[$processId] = [uint64]0 }
    $gpuByPid[$processId] += $row.SharedUsage
  }
  $hasProcessGpu = $gpuByPid.Count -gt 0
} catch {}

$invariant = [Globalization.CultureInfo]::InvariantCulture
$processes = @(foreach ($row in (CimCmdlets\Get-CimInstance -Query 'SELECT ProcessId, Name, ExecutablePath, SessionId, CreationDate, PrivatePageCount, WorkingSetSize FROM Win32_Process')) {
  if ($row.ProcessId -eq $PID) { continue }

  # CIM truncates creation times to microseconds. Confirm the live PID matches
  # the snapshot, but use .NET's exact 100ns ticks for the restart identity.
  $started = $null
  if ($null -ne $row.ProcessId -and $null -ne $row.CreationDate) {
    $live = $null
    try {
      $live = [Diagnostics.Process]::GetProcessById($row.ProcessId)
      $ticks = $live.StartTime.ToUniversalTime().Ticks
      $delta = $ticks - $row.CreationDate.ToUniversalTime().Ticks
      if ($delta -ge 0 -and $delta -lt 10) { $started = $ticks.ToString($invariant) }
    } catch {
      # A process may have exited or deny access to its exact start time.
    } finally {
      if ($null -ne $live) { $live.Dispose() }
    }
  }

  $gpuShared = $null
  if ($hasProcessGpu -and $null -ne $row.ProcessId) {
    $processId = [int]$row.ProcessId
    $gpuShared = if ($gpuByPid.ContainsKey($processId)) { $gpuByPid[$processId] } else { [uint64]0 }
  }
  [ordered]@{
    pid = $row.ProcessId
    name = $row.Name
    path = $row.ExecutablePath
    sessionId = $row.SessionId
    started = $started
    privateBytes = $row.PrivatePageCount
    workingSetBytes = $row.WorkingSetSize
    gpuSharedBytes = $gpuShared
  }
})

[ordered]@{
  system = [ordered]@{
    totalBytes = $os[0].TotalVisibleMemorySize * 1024
    availableBytes = $os[0].FreePhysicalMemory * 1024
    commitBytes = $commit
    commitLimitBytes = $commitLimit
    kernelPoolBytes = $kernelPool
    gpuSharedBytes = $adapterShared
  }
  processes = $processes
} | Microsoft.PowerShell.Utility\ConvertTo-Json -Depth 4 -Compress
`;

let powershell;

function getPowerShell() {
  if (powershell) return powershell;

  // kernel32.dll is a Windows KnownDLL already mapped by the OS. Derive the
  // install directory from it instead of trusting PATH, cwd, or SystemRoot.
  try {
    const kernel = process.report.getReport().sharedObjects.find(
      (file) => path.basename(file).toLowerCase() === 'kernel32.dll',
    );
    const systemDir = path.dirname(kernel);
    const systemName = path.basename(systemDir).toLowerCase();
    if (!/^[a-z]:\\/i.test(systemDir) || !['system32', 'syswow64'].includes(systemName)) {
      throw new Error();
    }
    const root = path.dirname(systemDir);
    // Sysnative selects native PowerShell when this app is a WOW64 process.
    const home = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0');
    const exe = path.join(root, systemName === 'syswow64' ? 'Sysnative' : 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    powershell = { root, home, exe };
    return powershell;
  } catch {
    throw new Error('Could not locate the trusted Windows PowerShell executable.');
  }
}

function makeEnvironment(overrides, { root, home }) {
  if (overrides === null || typeof overrides !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(overrides))) {
    throw new TypeError();
  }

  const env = Object.create(null);
  for (const [key, value] of Object.entries(process.env)) {
    const name = key.toUpperCase();
    // Require explicit data from each caller; don't reuse inherited targets.
    if (!name.startsWith('MEMGUARD_')) env[name] = value;
  }
  const descriptors = Object.getOwnPropertyDescriptors(overrides);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== 'string' || !/^MEMGUARD_[A-Z0-9_]+$/i.test(key)) throw new TypeError();
    const name = key.toUpperCase();
    const value = descriptors[key].value;
    if (Object.hasOwn(env, name) || typeof value !== 'string' || value.includes('\0') || value.length > 32_766) {
      throw new TypeError();
    }
    env[name] = value;
  }
  env.SYSTEMROOT = root;
  env.WINDIR = root;
  env.SYSTEMDRIVE = path.parse(root).root.slice(0, 2);
  env.PSMODULEPATH = path.join(home, 'Modules');
  return env;
}

// script is trusted application code; pass all variable data as MEMGUARD_*
// environment strings. Errors must never echo the script, arguments or stderr.
async function executeWindowsPowerShell(script, options = {}) {
  if (process.platform !== 'win32') throw new Error('Windows PowerShell requires Windows.');
  if (typeof script !== 'string' || !script.trim() || script.includes('\0')) {
    throw new Error('Invalid Windows PowerShell script.');
  }
  let timeoutMs;
  let env;
  try {
    if (!isRecord(options)) throw new TypeError();
    ({ timeoutMs = DEFAULT_TIMEOUT_MS, env = {} } = options);
  } catch {
    throw new Error('Invalid Windows PowerShell options.');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error('Invalid Windows PowerShell timeout.');
  }
  const encoded = Buffer.from(RUNNER_PREAMBLE + script, 'utf16le').toString('base64');
  if (encoded.length > 32_000) throw new Error('Windows PowerShell script is too large.');

  const location = getPowerShell();
  let childEnv;
  try {
    childEnv = makeEnvironment(env, location);
  } catch {
    throw new Error('Invalid Windows PowerShell environment.');
  }
  return new Promise((resolve, reject) => {
    try {
      execFile(location.exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        cwd: location.root,
        encoding: 'utf8',
        env: childEnv,
        maxBuffer: MAX_BUFFER_BYTES,
        shell: false,
        timeout: timeoutMs,
        windowsHide: true,
      }, (error, stdout) => {
        if (!error) return resolve(stdout);
        if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          return reject(new Error('Windows PowerShell output exceeded its limit.'));
        }
        return reject(new Error(error.killed ? 'Windows PowerShell timed out.' : 'Windows PowerShell failed.'));
      });
    } catch {
      reject(new Error('Windows PowerShell could not be started.'));
    }
  });
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCounter = (value) => Number.isSafeInteger(value) && value >= 0;
const optionalCounter = (value) => isCounter(value) ? value : null;
const maxDateTimeTicks = '3155378975999999999';

function optionalTicks(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) &&
    (value.length < maxDateTimeTicks.length || value <= maxDateTimeTicks) ? value : null;
}

function invalidSnapshot() {
  return new Error('Windows sampler returned an invalid snapshot.');
}

async function sampleWindows() {
  const stdout = await executeWindowsPowerShell(SAMPLE_SCRIPT);
  const at = Date.now();
  let sample;
  try {
    sample = JSON.parse(stdout.replace(/^\uFEFF/, ''));
  } catch {
    throw invalidSnapshot();
  }
  if (!isRecord(sample) || !isRecord(sample.system) ||
      !Array.isArray(sample.processes) || sample.processes.length === 0) {
    throw invalidSnapshot();
  }

  const { system } = sample;
  if (!isCounter(system.totalBytes) || system.totalBytes === 0 ||
      !isCounter(system.availableBytes) || system.availableBytes > system.totalBytes) {
    throw invalidSnapshot();
  }

  const seen = new Set();
  const processes = sample.processes.map((row) => {
    if (!isRecord(row) || !isCounter(row.pid) || row.pid > 2_147_483_647 || seen.has(row.pid) ||
        typeof row.name !== 'string' || !row.name.trim() || row.name.includes('\0') ||
        !isCounter(row.privateBytes) || !isCounter(row.workingSetBytes)) {
      throw invalidSnapshot();
    }
    seen.add(row.pid);
    return {
      pid: row.pid,
      name: row.name.replace(/\.exe$/i, '') || row.name,
      path: typeof row.path === 'string' && row.path.trim() && !row.path.includes('\0') ? row.path : null,
      sessionId: isCounter(row.sessionId) && row.sessionId < 0xffff_ffff ? row.sessionId : null,
      started: optionalTicks(row.started),
      privateBytes: row.privateBytes,
      workingSetBytes: row.workingSetBytes,
      gpuSharedBytes: optionalCounter(row.gpuSharedBytes),
    };
  });

  return {
    at,
    system: {
      totalBytes: system.totalBytes,
      availableBytes: system.availableBytes,
      commitBytes: optionalCounter(system.commitBytes),
      commitLimitBytes: optionalCounter(system.commitLimitBytes),
      kernelPoolBytes: optionalCounter(system.kernelPoolBytes),
      gpuSharedBytes: optionalCounter(system.gpuSharedBytes),
    },
    processes,
  };
}

module.exports = { sampleWindows, executeWindowsPowerShell };
