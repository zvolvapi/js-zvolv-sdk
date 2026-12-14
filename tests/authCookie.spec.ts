import 'mocha';
import { expect } from 'chai';
import axios from 'axios';

import {
  ZvolvClient,
  applyCookieAuth,
  fromStoredSession,
  getAuthCookieMode,
  headerCarriesRealToken,
  isAuthCookieMode,
  isLoginSuccess,
  isOwnHostUrl,
  isSessionGoneCode,
  needsCsrfHeader,
  readCsrfToken,
  realToken,
  sessionSwitchNeeded,
  setAuthCookieMode,
  toStoredSession,
  COOKIE_SESSION_MARKER,
} from '../src/index';

const API = 'https://acme.zvolv.in';

/** Sends one request through a real axios instance with the cookie step and returns what would go out. */
async function outgoing(cfg: { url: string; method?: string; headers?: Record<string, any> }, defaults: Record<string, any> = {}) {
  const http = axios.create({ baseURL: API });
  Object.assign(http.defaults.headers.common, defaults);
  http.interceptors.request.use((c) => applyCookieAuth(c, API));
  let sent: any;
  http.defaults.adapter = async (config: any) => {
    sent = config;
    return { data: { error: false }, status: 200, statusText: 'OK', headers: {}, config };
  };
  await http.request({ method: cfg.method || 'get', url: cfg.url, headers: cfg.headers });
  const h = sent.headers;
  return {
    get: (n: string) => (typeof h.get === 'function' ? h.get(n) : h[n]),
    withCredentials: sent.withCredentials,
  };
}

describe('11955 cookie login: helpers', () => {
  afterEach(() => {
    setAuthCookieMode(false);
    delete (globalThis as any).document;
  });

  it('reads the flag from config.json (true / "true" only)', () => {
    expect(isAuthCookieMode({ AUTH_COOKIE_ENABLED: true })).to.equal(true);
    expect(isAuthCookieMode({ AUTH_COOKIE_ENABLED: 'true' })).to.equal(true);
    expect(isAuthCookieMode({ AUTH_COOKIE_ENABLED: ' TRUE ' })).to.equal(true);
    expect(isAuthCookieMode({ AUTH_COOKIE_ENABLED: 'false' })).to.equal(false);
    expect(isAuthCookieMode({ AUTH_COOKIE_ENABLED: '$AUTH_COOKIE_ENABLED' })).to.equal(false);
    expect(isAuthCookieMode({ AUTH_COOKIE_ENABLED: '' })).to.equal(false);
    expect(isAuthCookieMode({})).to.equal(false);
    expect(isAuthCookieMode(null)).to.equal(false);
  });

  it('fromConfig sets the mode per client, never for other clients or the page (issue 7)', () => {
    const on = ZvolvClient.fromConfig({ HOST: 'acme.zvolv.in', AUTH_COOKIE_ENABLED: 'true' });
    const off = ZvolvClient.fromConfig({ HOST: 'acme.zvolv.in' });
    expect(on.authCookieMode).to.equal(true);
    expect(off.authCookieMode).to.equal(false);
    expect(getAuthCookieMode()).to.equal(false);
    // a client without its own setting follows the page-wide one
    const plain = new ZvolvClient('acme.zvolv.in');
    ZvolvClient.setAuthCookieMode(true);
    expect(plain.authCookieMode).to.equal(true);
    expect(off.authCookieMode).to.equal(false);
    plain.setAuthCookieMode(false);
    expect(plain.authCookieMode).to.equal(false);
  });

  it('a client with cookie mode off sends its token even when another client is on (issue 7)', async () => {
    const on = ZvolvClient.fromConfig({ HOST: 'acme.zvolv.in', AUTH_COOKIE_ENABLED: 'true' });
    const off = ZvolvClient.fromConfig({ HOST: 'acme.zvolv.in' });
    const sent: Record<string, any> = {};
    for (const [name, c] of [['on', on], ['off', off]] as const) {
      const http = (c as any).httpClient;
      http.defaults.adapter = async (config: any) => {
        const h = config.headers;
        sent[name] = { headers: typeof h.toJSON === 'function' ? h.toJSON() : { ...h }, withCredentials: config.withCredentials };
        return { data: {}, status: 200, statusText: 'OK', headers: {}, config };
      };
      await http.get('/api/v1/x', { headers: { Authorization: 'Bearer undefined' } });
    }
    expect(sent.on.headers.Authorization).to.equal(undefined);
    expect(sent.on.withCredentials).to.equal(true);
    expect(sent.off.headers.Authorization).to.equal('Bearer undefined');
  });

  it('reads the CSRF cookie', () => {
    expect(readCsrfToken('a=1; __Host-zv_csrf=abc123; b=2')).to.equal('abc123');
    expect(readCsrfToken('__Host-zv_csrf=a%20b')).to.equal('a b');
    expect(readCsrfToken('x__Host-zv_csrf=no')).to.equal(null);
    expect(readCsrfToken('other=1')).to.equal(null);
    expect(readCsrfToken('')).to.equal(null);
  });

  it('needs the CSRF header only on writes', () => {
    for (const m of ['POST', 'put', 'Patch', 'delete']) expect(needsCsrfHeader(m)).to.equal(true);
    for (const m of ['GET', 'head', 'OPTIONS', '', undefined]) expect(needsCsrfHeader(m as any)).to.equal(false);
  });

  it('own host: relative URLs and the API host only', () => {
    expect(isOwnHostUrl('/rest/v17/x', API)).to.equal(true);
    expect(isOwnHostUrl('api/v1/x', API)).to.equal(true);
    expect(isOwnHostUrl('https://acme.zvolv.in/api/v1/x', API)).to.equal(true);
    expect(isOwnHostUrl('https://ACME.zvolv.in/media/x', API)).to.equal(true);
    expect(isOwnHostUrl('https://evil.com/rest', API)).to.equal(false);
    expect(isOwnHostUrl('//evil.com/rest', API)).to.equal(false);
    expect(isOwnHostUrl('https://acme.zvolv.in.evil.com/x', API)).to.equal(false);
    expect(isOwnHostUrl('https://acme.zvolv.in/x', '')).to.equal(false);
    expect(isOwnHostUrl(undefined, API)).to.equal(false);
  });

  it('login success: token body as before, profile body in cookie mode, OTP step is not a login', () => {
    expect(isLoginSuccess({ error: false, loginToken: 't', profile: {} }, false)).to.equal(true);
    expect(isLoginSuccess({ error: false, loginToken: 't' }, true)).to.equal(true);
    expect(isLoginSuccess({ error: false, profile: { email: 'a' } }, true)).to.equal(true);
    expect(isLoginSuccess({ error: false, profile: { email: 'a' } }, false)).to.equal(false);
    expect(isLoginSuccess({ error: false, otp_valid_time: 120, email: 'a' }, true)).to.equal(false);
    expect(isLoginSuccess({ error: true, profile: {} }, true)).to.equal(false);
    expect(isLoginSuccess(null, true)).to.equal(false);
  });

  it('realToken / headerCarriesRealToken never accept placeholders', () => {
    expect(realToken('abc.def')).to.equal('abc.def');
    for (const v of [COOKIE_SESSION_MARKER, '', ' ', 'undefined', 'null', 'true', 'enc::d::x', null, undefined, 5])
      expect(realToken(v)).to.equal(null);
    expect(headerCarriesRealToken('Bearer abc')).to.equal(true);
    expect(headerCarriesRealToken('abc')).to.equal(true);
    expect(headerCarriesRealToken('Bearer undefined')).to.equal(false);
    expect(headerCarriesRealToken('Bearer null')).to.equal(false);
    expect(headerCarriesRealToken('Bearer ')).to.equal(false);
    expect(headerCarriesRealToken(`Bearer ${COOKIE_SESSION_MARKER}`)).to.equal(false);
  });

  it('stores the marker under cs and reads it back', () => {
    const enc = (o: any) => ({ ...o, loginToken: 'ENC(' + o.loginToken + ')' });
    const stored = toStoredSession({ loginToken: COOKIE_SESSION_MARKER, sharedToken: 's', email: 'a' }, enc);
    expect(stored).to.deep.equal({ cs: 'ENC(cookie-session)', email: 'a' });
    expect(fromStoredSession(stored)).to.deep.equal({ loginToken: 'ENC(cookie-session)', email: 'a' });
    expect(toStoredSession({ loginToken: 'real', email: 'a' }, enc)).to.deep.equal({ loginToken: 'ENC(real)', email: 'a' });
    expect(fromStoredSession({ loginToken: 'x' })).to.deep.equal({ loginToken: 'x' });
  });

  it('isSessionGoneCode: flag off only error_code 3 (as before); cookie mode 3 and 11', () => {
    setAuthCookieMode(false);
    expect(isSessionGoneCode(3)).to.equal(true);
    expect(isSessionGoneCode('3')).to.equal(false);
    expect(isSessionGoneCode(11)).to.equal(false);
    expect(isSessionGoneCode(12)).to.equal(false);
    setAuthCookieMode(true);
    expect(isSessionGoneCode(3)).to.equal(true);
    expect(isSessionGoneCode('3')).to.equal(true);
    expect(isSessionGoneCode(11)).to.equal(true);
    expect(isSessionGoneCode(12)).to.equal(false);
    expect(isSessionGoneCode(undefined)).to.equal(false);
  });

  describe('sessionSwitchNeeded', () => {
    it('no session -> none', () => {
      expect(sessionSwitchNeeded(true, undefined, false)).to.equal('none');
      expect(sessionSwitchNeeded(false, '', false)).to.equal('none');
    });
    it('marker with flag on -> none', () => expect(sessionSwitchNeeded(true, COOKIE_SESSION_MARKER, false)).to.equal('none'));
    it('real token with flag on -> to-cookie', () => expect(sessionSwitchNeeded(true, 'tok', false)).to.equal('to-cookie'));
    it('real token + fallback note with flag on -> none', () => expect(sessionSwitchNeeded(true, 'tok', true)).to.equal('none'));
    it('marker with flag off -> to-token (note ignored)', () => {
      expect(sessionSwitchNeeded(false, COOKIE_SESSION_MARKER, false)).to.equal('to-token');
      expect(sessionSwitchNeeded(false, COOKIE_SESSION_MARKER, true)).to.equal('to-token');
    });
    it('real token with flag off -> none', () => expect(sessionSwitchNeeded(false, 'tok', false)).to.equal('none'));
  });

  describe('request step (applyCookieAuth)', () => {
    it('flag off: requests are unchanged', async () => {
      const r = await outgoing({ url: '/api/v1/x', method: 'post' }, { Authorization: 'Bearer undefined' });
      expect(r.get('Authorization')).to.equal('Bearer undefined');
      expect(r.withCredentials).to.not.equal(true);
      expect(r.get('X-CSRF-Token')).to.equal(undefined);
    });

    it('removes "Bearer undefined" / marker headers, jwt becomes "true" on /rest, adds CSRF on writes', async () => {
      setAuthCookieMode(true);
      (globalThis as any).document = { cookie: '__Host-zv_csrf=c5rf' };
      const api = await outgoing({ url: '/api/v1/x', method: 'post', headers: { jwt: 'undefined' } }, { Authorization: 'Bearer undefined' });
      expect(api.get('Authorization')).to.equal(undefined);
      expect(api.get('jwt')).to.equal(undefined);
      expect(api.get('X-CSRF-Token')).to.equal('c5rf');
      expect(api.withCredentials).to.equal(true);

      const rest = await outgoing({ url: '/rest/v17/user/data', headers: { jwt: COOKIE_SESSION_MARKER, logintoken: 'null' } });
      expect(rest.get('jwt')).to.equal('true');
      expect(rest.get('logintoken')).to.equal(undefined);
      expect(rest.get('X-CSRF-Token')).to.equal(undefined); // GET
      expect(rest.withCredentials).to.equal(true);
    });

    it('leaves a real token header alone (fallback session, revoke call)', async () => {
      setAuthCookieMode(true);
      const r = await outgoing({ url: '/rest/v17/user/logout', method: 'post', headers: { jwt: 'real.tok' } }, { Authorization: 'Bearer real.tok' });
      expect(r.get('jwt')).to.equal('real.tok');
      expect(r.get('Authorization')).to.equal('Bearer real.tok');
    });

    it('never sends credentials or CSRF to another host', async () => {
      setAuthCookieMode(true);
      (globalThis as any).document = { cookie: '__Host-zv_csrf=c5rf' };
      const r = await outgoing({ url: 'https://other.example.com/hook', method: 'post' });
      expect(r.withCredentials).to.not.equal(true);
      expect(r.get('X-CSRF-Token')).to.equal(undefined);
    });
  });
});
