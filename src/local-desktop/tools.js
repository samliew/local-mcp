// @ts-check
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import clipboard from 'clipboardy';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);

/**
 * Default OS active-window query (returns `{ supported: false }` if unavailable).
 *
 * @returns {Promise<{ supported: boolean, title?: string, processName?: string }>}
 */
export async function queryActiveWindow() {
  try {
    if (process.platform === 'win32') {
      const ps = [
        'Add-Type -TypeDefinition @"',
        'using System; using System.Runtime.InteropServices; using System.Text;',
        'public class Win32Fg {',
        '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
        '  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
        '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
        '}',
        '"@',
        '$h=[Win32Fg]::GetForegroundWindow();',
        '$sb=New-Object System.Text.StringBuilder 512;',
        '[void][Win32Fg]::GetWindowText($h,$sb,512);',
        '$p=0; [void][Win32Fg]::GetWindowThreadProcessId($h,[ref]$p);',
        '$proc=Get-Process -Id $p -ErrorAction SilentlyContinue;',
        '@{title=$sb.ToString();processName=if($proc){$proc.ProcessName}else{""}}|ConvertTo-Json -Compress',
      ].join(' ');
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        timeout: 4_000,
        windowsHide: true,
      });
      const parsed = JSON.parse(stdout.trim() || '{}');
      return {
        supported: true,
        title: String(parsed.title ?? ''),
        processName: String(parsed.processName ?? ''),
      };
    }
    if (process.platform === 'darwin') {
      const script =
        'tell application "System Events" to get {name, title} of (first application process whose frontmost is true)';
      const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: 3_000 });
      const parts = stdout.trim().split(',');
      return {
        supported: true,
        processName: (parts[0] ?? '').trim(),
        title: (parts[1] ?? '').trim(),
      };
    }
    const { stdout } = await execFileAsync('xdotool', ['getactivewindow', 'getwindowname'], { timeout: 3_000 });
    return { supported: true, title: stdout.trim(), processName: '' };
  } catch {
    return { supported: false };
  }
}

/**
 * Dynamically loads `screenshot-desktop` to capture a display or list displays.
 *
 * @returns {Promise<{ capture: (opts?: Record<string, unknown>) => Promise<Buffer>, listDisplays: () => Promise<unknown[]> }>}
 */
async function loadScreenshotDesktop() {
  const mod = await import('screenshot-desktop');
  const fn = /** @type {any} */ (mod.default ?? mod);
  return {
    capture: (opts) => fn(opts),
    listDisplays: () => (typeof fn.listDisplays === 'function' ? fn.listDisplays() : Promise.resolve([])),
  };
}

/**
 * Creates the MCP tool definitions for `LocalDesktopService`.
 *
 * @param {{
 *   clipboard?: { read: () => Promise<string>, write: (text: string) => Promise<void> },
 *   screenshot?: { capture: (opts?: Record<string, unknown>) => Promise<Buffer>, listDisplays: () => Promise<unknown[]> },
 *   activeWindow?: () => Promise<{ supported: boolean, title?: string, processName?: string }>,
 * }} [providers]
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createDesktopTools(providers = {}) {
  const clip = providers.clipboard ?? clipboard;
  const getScreen = async () => providers.screenshot ?? (await loadScreenshotDesktop());
  const getActiveWin = providers.activeWindow ?? queryActiveWindow;

  return [
    {
      name: 'clipboard_read',
      category: 'read',
      requiredScope: 'desktop:read',
      description: 'Read plain text from the local system clipboard.',
      inputSchema: {
        type: 'object',
        properties: { maxChars: { type: 'number' } },
      },
      outputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          length: { type: 'integer' },
          truncated: { type: 'boolean' },
        },
        required: ['text', 'length', 'truncated'],
      },
      handler: async (args) => {
        const raw = await clip.read();
        const maxChars = Math.min(128_000, Math.max(100, Number(args.maxChars) || 32_000));
        return {
          text: raw.slice(0, maxChars),
          length: raw.length,
          truncated: raw.length > maxChars,
        };
      },
    },
    {
      name: 'clipboard_write',
      category: 'write',
      requiredScope: 'desktop:write',
      description: 'Write plain text to the local system clipboard (requires desktop:write and allowClipboardWrite).',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, length: { type: 'integer' } },
        required: ['ok', 'length'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (!sec.allowClipboardWrite) {
          throw new Error('Clipboard write is disabled in Local Desktop settings.');
        }
        const text = String(args.text ?? '');
        if (text.length > 256_000) {
          throw new Error('Clipboard text exceeds 256,000 character limit.');
        }
        await clip.write(text);
        return { ok: true, length: text.length };
      },
    },
    {
      name: 'screen_displays',
      category: 'read',
      requiredScope: 'desktop:read',
      description: 'List connected displays available for screen capture.',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: {
        type: 'object',
        properties: { displays: { type: 'array' } },
        required: ['displays'],
      },
      handler: async (_args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (!sec.allowScreenCapture) {
          throw new Error('Screen capture is disabled in Local Desktop settings.');
        }
        const scr = await getScreen();
        const displays = await scr.listDisplays();
        return { displays };
      },
    },
    {
      name: 'screen_capture',
      category: 'read',
      requiredScope: 'desktop:read',
      description: 'Capture a display screenshot, resized and compressed via sharp, returning an image block.',
      inputSchema: {
        type: 'object',
        properties: {
          screen: { type: 'string', description: 'Optional display ID from screen_displays.' },
          format: { type: 'string', enum: ['jpeg', 'png'] },
          maxWidth: { type: 'number' },
          quality: { type: 'number' },
        },
      },
      outputSchema: {
        type: 'object',
        properties: {
          width: { type: 'integer' },
          height: { type: 'integer' },
          format: { type: 'string' },
          bytes: { type: 'integer' },
        },
        required: ['width', 'height', 'format', 'bytes'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getDesktopSecurity();
        if (!sec.allowScreenCapture) {
          throw new Error('Screen capture is disabled in Local Desktop settings.');
        }
        const scr = await getScreen();
        const rawBuf = await scr.capture(
          args.screen !== undefined ? { screen: args.screen, format: 'png' } : { format: 'png' }
        );
        const fmt = args.format === 'png' ? 'png' : 'jpeg';
        const maxWidth = Math.min(3840, Math.max(320, Number(args.maxWidth) || sec.maxImageWidth || 1280));
        const quality = Math.min(100, Math.max(20, Number(args.quality) || sec.imageQuality || 80));

        let pipeline = sharp(rawBuf).resize({ width: maxWidth, withoutEnlargement: true });
        pipeline = fmt === 'png' ? pipeline.png() : pipeline.jpeg({ quality, mozjpeg: true });
        const { data: outBuf, info } = await pipeline.toBuffer({ resolveWithObject: true });

        return {
          __imageBlock: {
            data: outBuf.toString('base64'),
            mimeType: fmt === 'png' ? 'image/png' : 'image/jpeg',
          },
          width: info.width,
          height: info.height,
          format: fmt,
          bytes: outBuf.length,
        };
      },
    },
    {
      name: 'active_window',
      category: 'read',
      requiredScope: 'desktop:read',
      description: 'Inspect the currently focused desktop window title and process name.',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: {
        type: 'object',
        properties: {
          supported: { type: 'boolean' },
          title: { type: 'string' },
          processName: { type: 'string' },
        },
        required: ['supported'],
      },
      handler: async () => {
        return getActiveWin();
      },
    },
  ];
}
