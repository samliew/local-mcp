// @ts-check
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Opens the native OS folder selection dialog and returns the selected directory path,
 * or `null` if the user cancelled.
 *
 * @returns {Promise<string | null>}
 */
export async function pickFolderNative() {
  if (process.platform === 'win32') {
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      '$dlg.Description = "Select a folder to mount in Local Folder MCP"',
      '$dlg.UseDescriptionForTitle = $true',
      'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }',
    ].join('; ');
    try {
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
        windowsHide: true,
        timeout: 120_000,
      });
      const selected = stdout.trim();
      return selected || null;
    } catch {
      return null;
    }
  }

  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "Select a folder to mount in Local Folder MCP")'],
        { timeout: 120_000 }
      );
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  try {
    const { stdout } = await execFileAsync('zenity', ['--file-selection', '--directory', '--title=Select Folder'], {
      timeout: 120_000,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}
