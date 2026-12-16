import { describe, expect, it } from 'vitest';
import { isFramedCrossOrigin, renderFramedNotice } from '../frameGuard';

const fakeWin = (top: unknown, origin = 'https://wally.example'): Window => {
  const self = { location: { origin } } as unknown as Window;
  return Object.assign(self, { self, top: top === 'self' ? self : top }) as Window;
};

describe('frameGuard', () => {
  it('top-level window is not framed', () => {
    expect(isFramedCrossOrigin(fakeWin('self'))).toBe(false);
  });
  it('same-origin parent is allowed', () => {
    expect(isFramedCrossOrigin(fakeWin({ location: { origin: 'https://wally.example' } }))).toBe(false);
  });
  it('cross-origin parent (location access throws) is blocked', () => {
    const top = {
      get location(): Location {
        throw new DOMException('cross-origin', 'SecurityError');
      },
    };
    expect(isFramedCrossOrigin(fakeWin(top))).toBe(true);
  });
  it('notice replaces the page with a link out', () => {
    document.body.innerHTML = '<div id="root"></div>';
    renderFramedNotice(document, 'https://wally.example/home/');
    const a = document.querySelector('a');
    expect(document.getElementById('root')).toBeNull();
    expect(a?.getAttribute('href')).toBe('https://wally.example/home/');
    expect(a?.getAttribute('rel')).toBe('noopener noreferrer');
  });
});
