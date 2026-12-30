// @ts-check
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildMinimalSubprocessEnv } from '../shared/subprocess-env.js';

const execFileAsync = promisify(execFile);

/**
 * Opens the native OS folder selection dialog and returns the selected directory path,
 * or `null` if the user cancelled.
 *
 * @param {{ platform?: NodeJS.Platform, execFileFn?: (file: string, args: string[], opts: Record<string, unknown>) => Promise<{ stdout: string }> }} [opts]
 * @returns {Promise<string | null>}
 */
export async function pickFolderNative(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const runExec = opts.execFileFn ?? execFileAsync;
  if (platform === 'win32') {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      'Add-Type -AssemblyName System.Drawing',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$owner.ShowInTaskbar = $false',
      '$owner.Opacity = 0',
      '$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None',
      '$owner.Size = New-Object System.Drawing.Size(1, 1)',
      '$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen',
      '$owner.Show()',
      '$owner.Activate()',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$dlg.Description = "Select a folder to mount in Local Folder MCP"',
      '$dlg.ShowNewFolderButton = $true',
      'try { if ($dlg.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath } } finally { $owner.Close(); $owner.Dispose() }',
    ].join('; ');
    try {
      const { stdout } = await runExec('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
        timeout: 120_000,
        windowsHide: true,
        env: buildMinimalSubprocessEnv(),
      });
      const selected = stdout.trim();
      return selected || null;
    } catch (err) {
      const e = /** @type {NodeJS.ErrnoException & { code?: unknown }} */ (err);
      if (e?.code === 'ENOENT' || e?.code === 'EACCES') throw err;
      return null;
    }
  }

  if (platform === 'darwin') {
    try {
      const { stdout } = await runExec(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "Select a folder to mount in Local Folder MCP")'],
        { timeout: 120_000, env: buildMinimalSubprocessEnv() }
      );
      return stdout.trim() || null;
    } catch (err) {
      const e = /** @type {NodeJS.ErrnoException & { stderr?: string }} */ (err);
      if (e?.code === 'ENOENT' || e?.code === 'EACCES') throw err;
      if (typeof e?.stderr === 'string' && /User canceled|-128/i.test(e.stderr)) return null;
      return null;
    }
  }

  try {
    const { stdout } = await runExec('zenity', ['--file-selection', '--directory', '--title=Select Folder'], {
      timeout: 120_000,
      env: buildMinimalSubprocessEnv(),
    });
    return stdout.trim() || null;
  } catch (err) {
    const e = /** @type {NodeJS.ErrnoException & { code?: unknown }} */ (err);
    if (e?.code === 'ENOENT' || e?.code === 'EACCES') throw err;
    if (Number(e?.code) === 1) return null; // User clicked Cancel in zenity
    throw err;
  }
}
