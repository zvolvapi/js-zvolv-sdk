// Minimal browser globals for the cookie-session flow tests (loaded before any SDK module, so
// helpers/client.ts sees a browser). Run by .mocharc.browser.json, separately from the node tests.
class MemoryStorage {
  private data = new Map<string, string>();
  get length() { return this.data.size; }
  key(i: number) { return Array.from(this.data.keys())[i] ?? null; }
  getItem(k: string) { return this.data.has(k) ? (this.data.get(k) as string) : null; }
  setItem(k: string, v: string) { this.data.set(k, String(v)); }
  removeItem(k: string) { this.data.delete(k); }
  clear() { this.data.clear(); }
}
const g: any = globalThis;
g.localStorage = new MemoryStorage();
g.sessionStorage = new MemoryStorage();
// axios (browser build path) parses URLs with an <a> element and reads window.location.
function anchor() {
  const a: any = {
    setAttribute(_k: string, v: string) {
      const u = new URL(v, 'https://acme.zvolv.in/v5/');
      Object.assign(a, { href: u.href, protocol: u.protocol, host: u.host, search: u.search, hash: u.hash,
        hostname: u.hostname, port: u.port, pathname: u.pathname });
    },
  };
  return a;
}
g.document = { cookie: '', title: '', querySelector: () => null, createElement: anchor, head: { appendChild() {} } };
g.location = { href: 'https://acme.zvolv.in/v5/', protocol: 'https:', host: 'acme.zvolv.in', reload() {} };
g.window = g;
// axios's browser check also reads navigator: built into Node 21+, missing on Node 20 (CI).
if (typeof g.navigator === 'undefined') {
  Object.defineProperty(g, 'navigator', { value: { product: '', userAgent: 'node' }, configurable: true, writable: true });
}
