// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ICONS,
  renderFormModalErrorHtml,
  renderIconButton,
  renderSwitchHtml,
  renderTableWrapHtml,
} from '../../src/shared/dashboard-icons.js';

describe('dashboard-icons', () => {
  it('exports a frozen registry of accessible 14x14 inline SVG icons', () => {
    assert.equal(Object.isFrozen(ICONS), true);
    const entries = Object.entries(ICONS);
    assert.ok(entries.length >= 20);
    for (const [name, markup] of entries) {
      assert.match(markup, /^<svg class="lmcp-ico" width="14" height="14" /, `Icon ${name} has wrong prefix`);
      assert.match(markup, /aria-hidden="true"/, `Icon ${name} must be aria-hidden="true"`);
      assert.match(markup, /<\/svg>$/, `Icon ${name} must close </svg>`);
    }
  });

  it('renders icon buttons across default, iconOnly, hideLabelSm, and escaped attributes', () => {
    const standard = renderIconButton({ icon: 'refresh', label: 'Refresh' });
    assert.match(standard, /^<button type="button" class="btn" aria-label="Refresh" data-tooltip="Refresh">/);
    assert.ok(standard.includes(ICONS.refresh));
    assert.ok(standard.includes('<span>Refresh</span></button>'));

    const iconOnly = renderIconButton({
      icon: 'trash',
      label: 'Delete "item" & <more>',
      tooltip: 'Remove item',
      className: 'danger btn-sm',
      attrs: ' data-id="42" ',
      iconOnly: true,
    });
    assert.match(iconOnly, /class="btn btn-icon danger btn-sm"/);
    assert.match(iconOnly, /aria-label="Delete &quot;item&quot; &amp; &lt;more&gt;"/);
    assert.match(iconOnly, /data-tooltip="Remove item"/);
    assert.match(iconOnly, /data-id="42"/);
    assert.equal(iconOnly.includes('<span>'), false);

    const responsive = renderIconButton({ icon: 'copy', label: 'Copy', hideLabelSm: true });
    assert.ok(responsive.includes('<span class="btn-label-hide-sm">Copy</span></button>'));

    const unknownIcon = renderIconButton({
      icon: /** @type {any} */ ('nonexistent'),
      label: 'Fallback',
    });
    assert.ok(unknownIcon.includes('<span>Fallback</span></button>'));
  });

  it('renders accessible role="switch" controls for default and small variants', () => {
    const basic = renderSwitchHtml();
    assert.equal(
      basic,
      '<span class="switch"><input type="checkbox" role="switch" /><span class="slider"></span></span>'
    );

    const full = renderSwitchHtml({
      id: 'sw-ro',
      name: 'readOnly',
      className: 'ro-toggle',
      size: 'sm',
      ariaLabel: 'Toggle "Read-Only" & Safety',
      attrs: 'data-key="ro"',
      checked: true,
      disabled: true,
    });
    assert.match(full, /^<span class="switch switch-sm"><input /);
    assert.match(full, /id="sw-ro"/);
    assert.match(full, /name="readOnly"/);
    assert.match(full, /class="ro-toggle"/);
    assert.match(full, /aria-label="Toggle &quot;Read-Only&quot; &amp; Safety"/);
    assert.match(full, /data-key="ro"/);
    assert.match(full, /\bchecked\b/);
    assert.match(full, /\bdisabled\b/);
  });

  it('renders scrollable table wrappers and assertive modal error banners with escaped attributes', () => {
    const wrap = renderTableWrapHtml({
      label: 'Active <sessions> & "mounts"',
      className: 'mt-8',
      tableHtml: '<table aria-label="Sessions"></table>',
    });
    assert.equal(
      wrap,
      '<div class="table-wrap mt-8" tabindex="0" role="region" aria-label="Active &lt;sessions&gt; &amp; &quot;mounts&quot;"><table aria-label="Sessions"></table></div>'
    );

    const errBanner = renderFormModalErrorHtml('modal-err-"1"');
    assert.equal(
      errBanner,
      '<div id="modal-err-&quot;1&quot;" class="svc-note svc-note-error mt-10 hidden" role="alert" aria-live="assertive"></div>'
    );
  });
});
