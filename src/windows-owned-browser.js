import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const ps = script =>
  exec('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    timeout: 15000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const rootBrowser = /^(chrome|chromium|chrome-headless-shell)\.exe$/i;
const profileArgument =
  /(?:^|\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir="([^"]+)"|--user-data-dir=([^\s"]+)|--user-data-dir\s+"([^"]+)"|--user-data-dir\s+([^\s"]+))/g;

export const markerArgument = id => `--fgc-browser-owner=${id}`;

// Called only after taking the cooperative lock of the dedicated Windows
// Chromium profile. A filename or a PID alone is never authority to stop a browser.
export const closeMarkedOrphan = async (profile, id) => {
  if (process.platform !== 'win32' || typeof id !== 'string' || !uuid.test(id)) return false;
  const { stdout } = await ps(
    "$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' OR Name='chromium.exe' OR Name='chrome-headless-shell.exe'\" | Select-Object ProcessId,Name,CommandLine,@{n='Ticks';e={$_.CreationDate.ToUniversalTime().Ticks.ToString()}}) | ConvertTo-Json -Compress",
  );
  const data = stdout.trim() ? JSON.parse(stdout) : [];
  const roots = [];
  const canonical = (await realpath(profile)).toLowerCase();
  for (const process of Array.isArray(data) ? data : [data]) {
    const command = process.CommandLine;
    if (typeof command !== 'string' || !command || !rootBrowser.test(process.Name)) continue;
    if (/(?:^|\s)"?--type(?:=|\s)/.test(command)) continue;
    const matches = [...command.matchAll(profileArgument)];
    if (matches.length !== 1) continue;
    const supplied = matches[0].slice(1).find(Boolean);
    const resolved = await realpath(supplied).catch(() => path.resolve(supplied));
    if (resolved.toLowerCase() === canonical) roots.push(process);
  }
  if (roots.length !== 1) return false;
  const { CommandLine, ProcessId, Ticks } = roots[0];
  const marker = new RegExp(`(?:^|\\s)"?${markerArgument(id)}"?(?=\\s|$)`);
  if (!marker.test(CommandLine) || !Number.isSafeInteger(ProcessId) || ProcessId <= 0 || !/^\d{17,19}$/.test(Ticks))
    return false;
  const hash = createHash('sha256').update(CommandLine).digest('hex');
  // Open the process handle and re-check creation time and the full command line
  // immediately before closing. A reused PID is not the selected process.
  const result = await ps(
    `$ErrorActionPreference='Stop'; $p=Get-Process -Id ${ProcessId} -ErrorAction SilentlyContinue; if (!$p) { 'released'; exit }; $null=$p.Handle; if ([Math]::Abs($p.StartTime.ToUniversalTime().Ticks-[long]'${Ticks}') -gt 10) { 'different'; exit }; $w=Get-CimInstance Win32_Process -Filter 'ProcessId=${ProcessId}'; if (!$w -or !$w.CommandLine) { 'different'; exit }; $h=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($w.CommandLine))).Replace('-','').ToLowerInvariant(); if ($h -ne '${hash}') { 'different'; exit }; if ($p.CloseMainWindow() -and $p.WaitForExit(1500)) { 'released'; exit }; if (!$p.HasExited) { $p.Kill() }; if ($p.WaitForExit(3000)) { 'released' }`,
  );
  return result.stdout.trim() === 'released';
};
