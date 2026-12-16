import { describe, expect, it } from 'vitest';
import { toMatrixCustomHTML, toPlainText } from './output';
import { BlockType } from './types';

// Outgoing formatted_body must not let attribute values break out of their
// quotes (encodeURI does not escape `"`), and link children are the rendered
// child string, not the raw Slate node array (audit 2026-12-14).
describe('editor output escaping', () => {
  it('escapes quotes in emoticon src', () => {
    const html = toMatrixCustomHTML(
      [
        {
          type: BlockType.Paragraph,
          children: [
            {
              type: BlockType.Emoticon,
              key: 'mxc://server/abc" onerror="alert(1)',
              shortcode: 'wave',
              children: [{ text: '' }],
            },
          ],
        },
      ] as never,
      {}
    );
    expect(html).not.toContain('" onerror="');
    expect(html).toContain('&quot;');
  });

  it('escapes quotes in link href and renders link text', () => {
    const nodes = [
      {
        type: BlockType.Paragraph,
        children: [
          {
            type: BlockType.Link,
            href: 'https://example.com/" onclick="alert(1)',
            children: [{ text: 'click' }],
          },
        ],
      },
    ] as never;
    const html = toMatrixCustomHTML(nodes, {});
    expect(html).not.toContain('" onclick="');
    expect(html).toContain('>click</a>');
    expect(toPlainText(nodes, true)).toContain('[click](');
  });

  it('escapes quotes in mention via servers', () => {
    const html = toMatrixCustomHTML(
      [
        {
          type: BlockType.Paragraph,
          children: [
            {
              type: BlockType.Mention,
              id: '!room:example.com',
              viaServers: ['example.com" onclick="alert(1)'],
              highlight: false,
              name: 'room',
              children: [{ text: '' }],
            },
          ],
        },
      ] as never,
      {}
    );
    expect(html).not.toContain('" onclick="');
  });

  it('clamps heading level from untrusted fragments', () => {
    const heading = (level: unknown) =>
      toMatrixCustomHTML(
        [{ type: BlockType.Heading, level, children: [{ text: 'x' }] }] as never,
        {}
      );
    expect(heading('1><img src=x onerror=alert(1)')).toBe('<h1>x</h1>');
    expect(heading(9)).toBe('<h6>x</h6>');
    expect(heading(0)).toBe('<h1>x</h1>');
    expect(heading(2.7)).toBe('<h2>x</h2>');
    expect(heading(3)).toBe('<h3>x</h3>');
  });
});
