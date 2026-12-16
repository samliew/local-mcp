// @ts-check

/**
 * Shared client-side clipboard helper injected by `dashboard-shell.js` so every
 * dashboard view (`Shared`, `Browser`, `Folder`, `Terminal`, `Desktop`, `Download`,
 * `Developer Hub`, and the Audit Log payload modal) uses one consistent copy path.
 *
 * Uses `navigator.clipboard.writeText()` on secure contexts and automatically
 * falls back to an off-screen `<textarea>` + `document.execCommand('copy')`
 * (mounted inside an active `<dialog open>` if one is present so top-layer focus
 * traps do not block selection) when the Clipboard API is unavailable or rejected.
 *
 * @returns {string} JavaScript snippet safe to embed inside a `<script>` tag.
 */
export function getClipboardClientScript() {
  return `
      window.lmcpCopyText = async function (text) {
        const str = String(text ?? '');
        if (!str) return false;
        const copyViaExecCommand = () => {
          const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          const activeDialog = typeof document.querySelector === 'function' ? document.querySelector('dialog[open]') : null;
          const host = activeDialog || document.body;
          if (!host) return false;
          const ta = document.createElement('textarea');
          ta.value = str;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.top = '0';
          ta.style.left = '-9999px';
          ta.style.opacity = '0';
          ta.style.pointerEvents = 'none';
          host.appendChild(ta);
          let ok = false;
          try {
            if (typeof ta.focus === 'function') ta.focus({ preventScroll: true });
            if (typeof ta.select === 'function') ta.select();
            if (typeof ta.setSelectionRange === 'function') ta.setSelectionRange(0, str.length);
            ok = Boolean(document.execCommand && document.execCommand('copy'));
          } catch {
            ok = false;
          } finally {
            if (typeof ta.remove === 'function') ta.remove();
            else if (ta.parentNode) ta.parentNode.removeChild(ta);
            if (prevFocus && document.contains(prevFocus)) {
              try {
                prevFocus.focus({ preventScroll: true });
              } catch {
                // ignore focus restoration errors
              }
            }
          }
          return ok;
        };

        if (
          window.isSecureContext !== false &&
          typeof navigator !== 'undefined' &&
          navigator.clipboard &&
          typeof navigator.clipboard.writeText === 'function'
        ) {
          try {
            await navigator.clipboard.writeText(str);
            return true;
          } catch {
            // Fall through to execCommand fallback (e.g. NotAllowedError or restricted iframe/webview)
          }
        }
        return copyViaExecCommand();
      };

      window.lmcpCopyWithToast = async function (text, opts) {
        const options = opts && typeof opts === 'object' ? opts : {};
        const successMessage = options.successMessage || 'Copied to clipboard';
        const errorMessage = options.errorMessage || 'Failed to copy to clipboard';
        const copied = await window.lmcpCopyText(text);
        if (typeof window.showToast === 'function') {
          window.showToast(copied ? successMessage : errorMessage, { type: copied ? 'success' : 'error' });
        }
        return copied;
      };`;
}
