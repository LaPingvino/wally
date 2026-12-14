import { describe, expect, it } from 'vitest';
import { sanitizeCustomHtml } from '../sanitize';

// Message formatted_body is attacker-controlled: these pin the XSS boundary
// (audit 2026-12-14). The img->a transform is the subtle one: the href it
// creates must still go through the scheme allowlist.
describe('sanitizeCustomHtml', () => {
  it.each([
    '<img src="javascript:alert(1)" alt="click">',
    '<img src="JaVaScRiPt:alert(1)" alt="click">',
    '<img src=" data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==" alt="click">',
    '<img src="//evil.example/x" alt="click">',
    '<img src="vbscript:msgbox" alt="click">',
  ])('drops dangerous img src instead of linkifying it: %s', (html) => {
    const out = sanitizeCustomHtml(html);
    expect(out).not.toContain('href=');
    expect(out).toContain('click');
  });

  it.each([
    '<a href="javascript:alert(1)">x</a>',
    '<a href="&#106;avascript:alert(1)">x</a>',
    '<a href="//evil.example/x">x</a>',
  ])('drops dangerous link href: %s', (html) => {
    expect(sanitizeCustomHtml(html)).not.toContain('href=');
  });

  it('forces rel/target on links and linkifies remote images', () => {
    expect(
      sanitizeCustomHtml('<a href="https://example.com" target="_self" rel="opener">x</a>')
    ).toContain('rel="noreferrer noopener"');
    expect(sanitizeCustomHtml('<img src="https://tracker.example/p.gif" alt="t">')).toBe(
      '<a href="https://tracker.example/p.gif" rel="noreferrer noopener" target="_blank">t</a>'
    );
  });

  it('strips event handlers, scripts and non-text tags', () => {
    expect(sanitizeCustomHtml('<p onclick="alert(1)">x</p><script>alert(1)</script>')).toBe(
      '<p>x</p>'
    );
    expect(
      sanitizeCustomHtml('<img src="mxc://server/abc" onerror="alert(1)" alt="e">')
    ).not.toContain('onerror');
    expect(
      sanitizeCustomHtml('<details open ontoggle="alert(1)"><summary>x</summary>y</details>')
    ).not.toContain('ontoggle');
  });

  it('only allows hex colors through data-mx-color / style', () => {
    const out = sanitizeCustomHtml('<span data-mx-color="#fff; position:fixed; inset:0">x</span>');
    // data-mx-color itself is retained verbatim but inert; the style it
    // generates must contain only the hex color.
    expect(out).toContain('style="color:#fff"');
    expect(out).not.toMatch(/style="[^"]*position/);
    expect(sanitizeCustomHtml('<span style="color:#f00;position:fixed">x</span>')).not.toContain(
      'position'
    );
  });
});
