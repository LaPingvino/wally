/**
 * Clickjacking guard for the app page that works on every host.
 *
 * X-Frame-Options / CSP frame-ancestors only exist where the web server sets
 * headers: GitHub Pages cannot, and on Netlify a `/*` header rule cannot be
 * lifted for /widget.html (Netlify documents no override for the same header
 * from a more specific rule), while widget.html must stay embeddable by other Matrix
 * clients. So the app page refuses to run when framed by another origin;
 * same-origin framing (Wally's own pages) stays allowed. widget.html has its
 * own entry point and does not call this.
 */
export const isFramedCrossOrigin = (win: Window): boolean => {
  if (win.top === win.self) return false;
  try {
    // Reading another origin's location throws.
    return win.top?.location.origin !== win.location.origin;
  } catch {
    return true;
  }
};

export const renderFramedNotice = (doc: Document, url: string): void => {
  const p = doc.createElement('p');
  p.style.cssText = 'font-family:sans-serif;padding:1rem';
  const a = doc.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = 'Open Wally in its own window';
  p.append('Wally cannot be used inside another site. ', a);
  doc.body.replaceChildren(p);
};
