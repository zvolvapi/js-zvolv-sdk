import 'mocha';
import { expect } from 'chai';
import axios from 'axios';

import {
  ZvolvClient,
  COOKIE_SESSION_MARKER,
  TOKEN_FALLBACK_KEY,
  persistUserToStorage,
  readUserFromStorage,
  setAuthCookieMode,
} from '../../src/index';
import AuthModule from '../../src/modules/auth';
import WorkflowModule from '../../src/modules/workflow';

const workspace: any = { businessDomain: 'acme', businessTagId: 'TAG1' };

interface Call { method: string; url: string; headers: any; data: any; withCredentials?: boolean }

/** axios instance with the SDK's request/response steps and a fake server. */
function fakeServer(respond: (c: Call) => any = () => ({ error: false })) {
  const client = new ZvolvClient('https://acme.zvolv.in');
  const http = (client as any).httpClient;
  const calls: Call[] = [];
  http.defaults.adapter = async (config: any) => {
    const h = config.headers;
    const call: Call = {
      method: String(config.method).toUpperCase(),
      url: config.url,
      headers: typeof h.toJSON === 'function' ? h.toJSON() : { ...h },
      data: typeof config.data === 'string' ? JSON.parse(config.data) : config.data,
      withCredentials: config.withCredentials,
    };
    calls.push(call);
    const data = await respond(call);
    return { data, status: 200, statusText: 'OK', headers: {}, config };
  };
  return { client, http, calls };
}

const raw = (k: string) => localStorage.getItem(k);
/** Everything in Local Storage as one string (to check no token text is anywhere). */
const dump = () => Array.from({ length: localStorage.length }, (_, i) => {
  const k = localStorage.key(i) as string;
  return k + '=' + localStorage.getItem(k);
}).join('\n');

describe('11955 cookie login: session flows (browser storage)', () => {
  let reloads = 0;
  const reload = () => { reloads++; };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    (document as any).cookie = '';
    reloads = 0;
    AuthModule.LOGOUT_TIMEOUT_MS = 5000;
  });
  afterEach(() => setAuthCookieMode(false));

  describe('cookie-mode login', () => {
    it('stores no token: marker under cs, sharedToken dropped, no Authorization header', async () => {
      setAuthCookieMode(true);
      const { http, calls } = fakeServer((c) =>
        c.url.endsWith('/user/login') ? { error: false, email: 'a@b.com', profile: { email: 'a@b.com' }, sharedToken: 'shh' } : { error: false });
      const auth = new AuthModule(http, workspace);
      await auth.login('a@b.com', 'pw');

      expect(String(calls[0].headers.jwt)).to.equal('true');
      expect(calls[0].headers.device).to.equal('browser');
      const stored = JSON.parse(raw('user') as string);
      expect(stored).to.not.have.property('loginToken');
      expect(stored).to.not.have.property('sharedToken');
      expect(stored).to.have.property('cs');
      expect(JSON.parse(raw('AkitaStores') as string).auth).to.have.property('cs');
      expect(dump()).to.not.include('shh');
      expect(readUserFromStorage().loginToken).to.equal(COOKIE_SESSION_MARKER);
      expect(http.defaults.headers.common.Authorization).to.equal(undefined);
      expect(auth.token).to.equal('');
      expect(raw(TOKEN_FALLBACK_KEY)).to.equal(null);

      // next request: no token header at all, cookies included
      await http.get('/api/v1/anything');
      const last = calls[calls.length - 1];
      expect(last.headers.Authorization).to.equal(undefined);
      expect(last.withCredentials).to.equal(true);
    });

    it('OTP step is not a login', () => {
      setAuthCookieMode(true);
      const auth = new AuthModule(fakeServer().http, workspace);
      expect(auth.acceptLoginResponse({ error: false, otp_valid_time: 120, email: 'a@b.com' })).to.equal(false);
    });

    it('issue 1: login() returns the OTP step to the caller and stores nothing', async () => {
      setAuthCookieMode(true);
      const otpStep = { error: false, otp_valid_time: 120, email: 'a@b.com' };
      const { http } = fakeServer(() => otpStep);
      const auth = new AuthModule(http, workspace);
      const res: any = await auth.login('a@b.com', 'pw');
      expect(res).to.deep.equal(otpStep);
      expect(raw('user')).to.equal(null);
      expect(auth.userInstance).to.equal(undefined);
    });

    it('issue 8: a failed login keeps the server message (no "Error: Error:")', async () => {
      for (const mode of [true, false]) {
        setAuthCookieMode(mode);
        const { http } = fakeServer(() => ({ error: true, message: 'Invalid credentials' }));
        let caught: any;
        try { await new AuthModule(http, workspace).login('a@b.com', 'bad'); } catch (e) { caught = e; }
        expect(caught).to.be.instanceOf(Error);
        expect(caught.message).to.equal('Invalid credentials');
        expect(String(caught)).to.equal('Error: Invalid credentials');
      }
    });

    it('server flag off by mistake: uses the token as before and sets the fallback note; no loop', async () => {
      setAuthCookieMode(true);
      const { http } = fakeServer(() => ({ error: false, loginToken: 'real.tok', email: 'a@b.com', profile: {} }));
      const auth = new AuthModule(http, workspace);
      await auth.login('a@b.com', 'pw');
      expect(raw(TOKEN_FALLBACK_KEY)).to.equal('1');
      expect(readUserFromStorage().loginToken).to.equal('real.tok');
      expect(await auth.switchSessionModeIfNeeded({ reload })).to.equal(false);
      expect(reloads).to.equal(0);
    });

    it('a cookie-mode login removes an old fallback note', () => {
      setAuthCookieMode(true);
      localStorage.setItem(TOKEN_FALLBACK_KEY, '1');
      const auth = new AuthModule(fakeServer().http, workspace);
      expect(auth.acceptLoginResponse({ error: false, profile: {} })).to.equal(true);
      expect(raw(TOKEN_FALLBACK_KEY)).to.equal(null);
    });
  });

  describe('clean switch', () => {
    it('flag on + real token: revokes with the old token, clears only this SDK\'s keys, reloads once', async () => {
      persistUserToStorage({ loginToken: 'old.tok', email: 'a@b.com', profile: {} });
      localStorage.setItem('workspace', '{"businessDomain":"acme"}');
      localStorage.setItem('language', 'en');
      setAuthCookieMode(true);
      const { http, calls } = fakeServer();
      const auth = new AuthModule(http, workspace);

      expect(await auth.switchSessionModeIfNeeded({ reload })).to.equal(true);
      expect(calls.length).to.equal(1);
      expect(calls[0].url).to.equal('/rest/v17/user/logout');
      expect(calls[0].headers.jwt).to.equal('old.tok');
      expect(calls[0].data).to.deep.equal({ logintoken: 'old.tok', email: 'a@b.com' });
      expect(raw('user')).to.equal(null);
      expect(JSON.parse(raw('AkitaStores') as string)).to.not.have.property('auth');
      expect(raw('workspace')).to.equal('{"businessDomain":"acme"}');
      expect(raw('language')).to.equal('en');
      expect(reloads).to.equal(1);

      // after the reload: nothing to switch, no second logout or reload
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(false);
      expect(calls.length).to.equal(1);
      expect(reloads).to.equal(1);
    });

    it('revoke failing still clears and reloads', async () => {
      persistUserToStorage({ loginToken: 'old.tok', email: 'a@b.com' });
      setAuthCookieMode(true);
      const { http } = fakeServer(() => { throw new Error('network down'); });
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(true);
      expect(raw('user')).to.equal(null);
      expect(reloads).to.equal(1);
    });

    it('revoke hanging is given up after the timeout, then clears and reloads', async () => {
      persistUserToStorage({ loginToken: 'old.tok', email: 'a@b.com' });
      setAuthCookieMode(true);
      AuthModule.LOGOUT_TIMEOUT_MS = 30;
      const { http } = fakeServer(() => new Promise(() => { /* never answers */ }));
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(true);
      expect(raw('user')).to.equal(null);
      expect(reloads).to.equal(1);
    });

    it('keeps zvolv-web\'s AkitaStores.auth when it already matches (marker) and other stores', async () => {
      // v4 already switched (marker in AkitaStores.auth); v5's own `user` still has the old token
      persistUserToStorage({ loginToken: COOKIE_SESSION_MARKER, email: 'a@b.com' });
      const akita = JSON.parse(raw('AkitaStores') as string);
      akita.business = { businessDomain: 'acme' };
      localStorage.setItem('AkitaStores', JSON.stringify(akita));
      localStorage.setItem('user', JSON.stringify({ loginToken: 'old.tok', email: 'a@b.com' }));
      setAuthCookieMode(true);

      const { http } = fakeServer();
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(true);
      const after = JSON.parse(raw('AkitaStores') as string);
      expect(after).to.have.property('auth');
      expect(after.business).to.deep.equal({ businessDomain: 'acme' });
      expect(readUserFromStorage().loginToken).to.equal(COOKIE_SESSION_MARKER);
    });

    it('IHCL handover: a stale ngStorage-userSession is removed too, so the copy at start-up cannot loop', async () => {
      // v4 wrote the old token to both of its keys; the IHCL app copied it into `user`
      persistUserToStorage({ loginToken: 'old.tok', email: 'a@b.com' });
      localStorage.setItem('ngStorage-userSession', raw('user') as string);
      setAuthCookieMode(true);
      const { http } = fakeServer();
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload, clearSharedSessions: true })).to.equal(true);
      expect(raw('ngStorage-userSession')).to.equal(null);
      expect(JSON.parse(raw('AkitaStores') as string)).to.not.have.property('auth');
      // what the IHCL app's localVariables() would copy back now: nothing
      expect(raw('user')).to.equal(null);
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload, clearSharedSessions: true })).to.equal(false);
      expect(reloads).to.equal(1);
    });

    it('issue 3: without clearSharedSessions, zvolv-web\'s own session is never changed', async () => {
      // zvolv-web logged in with cookies (marker in its keys); this app's config has the flag off
      setAuthCookieMode(true);
      persistUserToStorage({ loginToken: COOKIE_SESSION_MARKER, email: 'a@b.com' });
      const v4Session = raw('user') as string;
      localStorage.removeItem('user'); // zvolv-web writes no `user`
      localStorage.setItem('ngStorage-userSession', v4Session);
      const akitaBefore = raw('AkitaStores');
      setAuthCookieMode(false);
      const { http, calls } = fakeServer();
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(false);
      expect(raw('AkitaStores')).to.equal(akitaBefore);
      expect(raw('ngStorage-userSession')).to.equal(v4Session);
      expect(calls.length).to.equal(0);
      expect(reloads).to.equal(0);
    });

    it('issue 3: this app\'s own session is switched, zvolv-web\'s different one kept', async () => {
      // zvolv-web's session (marker) in AkitaStores.auth; this app stored its own old token in `user`
      persistUserToStorage({ loginToken: COOKIE_SESSION_MARKER, email: 'v4@b.com' });
      const v4Auth = JSON.parse(raw('AkitaStores') as string).auth;
      localStorage.setItem('user', JSON.stringify({ loginToken: 'old.tok', email: 'a@b.com' }));
      setAuthCookieMode(true);
      const { http } = fakeServer();
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(true);
      expect(raw('user')).to.equal(null);
      expect(JSON.parse(raw('AkitaStores') as string).auth).to.deep.equal(v4Auth);
    });

    it('a tab reloads for a switch only once: a session copied back after the reload is cleared without reloading', async () => {
      // an app that copies a stale shared session into `user` at every start, without clearSharedSessions
      persistUserToStorage({ loginToken: 'old.tok', email: 'a@b.com' });
      const stale = raw('user') as string;
      localStorage.setItem('ngStorage-userSession', stale);
      setAuthCookieMode(true);
      const { http, calls } = fakeServer();
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(true);
      localStorage.setItem('user', raw('ngStorage-userSession') as string); // the app's copy after the reload
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(false);
      expect(reloads).to.equal(1);
      expect(raw('user')).to.equal(null);
      expect(calls.filter((c) => c.url.endsWith('/user/logout')).length).to.equal(1);
      // the guard is gone once the session matches, so a later change can switch again
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(false);
      expect(sessionStorage.getItem(AuthModule.SWITCH_GUARD_KEY)).to.equal(null);
    });

    it('keeps a matching (already switched) ngStorage-userSession and a string AkitaStores.auth', async () => {
      persistUserToStorage({ loginToken: COOKIE_SESSION_MARKER, email: 'a@b.com' });
      const markerSession = raw('user') as string;
      localStorage.setItem('ngStorage-userSession', markerSession);
      localStorage.setItem('AkitaStores', JSON.stringify({ auth: markerSession }));
      localStorage.setItem('user', JSON.stringify({ loginToken: 'old.tok' }));
      setAuthCookieMode(true);
      const { http } = fakeServer();
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(true);
      expect(raw('ngStorage-userSession')).to.equal(markerSession);
      expect(JSON.parse(raw('AkitaStores') as string).auth).to.equal(markerSession);
    });

    it('flag on + marker, or a fallback session: nothing happens', async () => {
      setAuthCookieMode(true);
      persistUserToStorage({ loginToken: COOKIE_SESSION_MARKER, email: 'a' });
      const { http, calls } = fakeServer();
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(false);
      localStorage.clear();
      persistUserToStorage({ loginToken: 'tok' });
      localStorage.setItem(TOKEN_FALLBACK_KEY, '1');
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(false);
      expect(calls.length).to.equal(0);
      expect(reloads).to.equal(0);
    });

    it('rollback (flag off + marker): clears and reloads once, no server call', async () => {
      setAuthCookieMode(true);
      persistUserToStorage({ loginToken: COOKIE_SESSION_MARKER, email: 'a@b.com' });
      setAuthCookieMode(false);
      const { http, calls } = fakeServer();
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(true);
      expect(calls.length).to.equal(0);
      expect(raw('user')).to.equal(null);
      expect(reloads).to.equal(1);
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(false);
      expect(reloads).to.equal(1);
    });

    it('flag off + real token, or no session: nothing happens', async () => {
      const { http, calls } = fakeServer();
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(false);
      persistUserToStorage({ loginToken: 'tok' });
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(false);
      expect(calls.length).to.equal(0);
      expect(reloads).to.equal(0);
    });

    it('a broken stored session starts the app normally', async () => {
      setAuthCookieMode(true);
      localStorage.setItem('user', '{not json');
      const { http } = fakeServer();
      expect(await new AuthModule(http, workspace).switchSessionModeIfNeeded({ reload })).to.equal(false);
    });
  });

  describe('cookie-mode requests, logout and refresh', () => {
    it('modules send no token: jwt "true" on /rest, no Authorization; flag off unchanged', async () => {
      setAuthCookieMode(true);
      persistUserToStorage({ loginToken: COOKIE_SESSION_MARKER, email: 'a' });
      const { http } = fakeServer();
      const auth = new AuthModule(http, workspace);
      auth.init();
      const wf: any = new WorkflowModule(http, workspace, auth);
      expect(await wf.getHeaders(false)).to.deep.equal({ jwt: 'true', businessDomain: 'acme', device: 'browser', businessTagId: 'TAG1' });
      expect(await wf.getHeaders(true)).to.deep.equal({ domain: 'acme' });

      setAuthCookieMode(false);
      localStorage.clear();
      persistUserToStorage({ loginToken: 'tok', email: 'a' });
      const auth2 = new AuthModule(http, workspace);
      auth2.init();
      const wf2: any = new WorkflowModule(http, workspace, auth2);
      expect(await wf2.getHeaders(true)).to.deep.equal({ Authorization: 'Bearer tok', domain: 'acme' });
      expect(await wf2.getHeaders(false)).to.deep.equal({ jwt: 'tok', businessDomain: 'acme', device: 'browser', businessTagId: 'TAG1' });
    });

    it('adds X-CSRF-Token on writes from the CSRF cookie', async () => {
      setAuthCookieMode(true);
      (document as any).cookie = '__Host-zv_csrf=abc';
      const { http, calls } = fakeServer();
      await http.post('/api/v1/thing', {});
      await http.get('/api/v1/thing');
      expect(calls[0].headers['X-CSRF-Token']).to.equal('abc');
      expect(calls[1].headers['X-CSRF-Token']).to.equal(undefined);
    });

    it('auth/data is called with the cookie (jwt "true") so the PII key still loads', async () => {
      setAuthCookieMode(true);
      persistUserToStorage({ loginToken: COOKIE_SESSION_MARKER, email: 'a' });
      const { http, calls } = fakeServer(() => ({ AUTH_CRYPT: 'server-key' }));
      const auth = new AuthModule(http, workspace);
      auth.init();
      await auth.fetchAuthCrypt();
      const authData = calls.find((c) => c.url.endsWith('/organisation/auth/data'));
      expect(authData?.headers.jwt).to.equal('true');
      expect(authData?.headers.Authorization).to.equal(undefined);
    });

    it('logout calls the logout API once with { email } and no token, then clears', async () => {
      setAuthCookieMode(true);
      (document as any).cookie = '__Host-zv_csrf=abc';
      persistUserToStorage({ loginToken: COOKIE_SESSION_MARKER, email: 'a@b.com' });
      const { http, calls } = fakeServer();
      const auth = new AuthModule(http, workspace);
      auth.init();
      await Promise.all([auth.logout(), auth.logout()]);
      const logouts = calls.filter((c) => c.url.endsWith('/user/logout'));
      expect(logouts.length).to.equal(1);
      expect(logouts[0].data).to.deep.equal({ email: 'a@b.com' });
      expect(logouts[0].headers.jwt).to.equal('true');
      expect(logouts[0].headers['X-CSRF-Token']).to.equal('abc');
      expect(raw('user')).to.equal(null);
    });

    it('flag off: logout makes no server call (as before)', async () => {
      persistUserToStorage({ loginToken: 'tok', email: 'a' });
      const { http, calls } = fakeServer();
      const auth = new AuthModule(http, workspace);
      auth.init();
      await auth.logout();
      expect(calls.length).to.equal(0);
    });

    /** Client whose expired-session guard is installed (validate() with a workspace and a user). */
    function guardedClient(code: number) {
      const srv = fakeServer(() => ({ error: true, error_code: code, message: 'Invalid login' }));
      (srv.client as any)._workspace = { workspaceInstance: workspace };
      srv.client.validate();
      return srv;
    }
    const withReloadSpy = async (run: () => Promise<void>) => {
      const loc: any = (globalThis as any).location;
      const original = loc.reload;
      let count = 0;
      loc.reload = () => { count++; };
      try { await run(); } finally { loc.reload = original; }
      return count;
    };

    for (const code of [3, 11]) {
      it(`error_code ${code} in cookie mode: logged out (session cleared, one reload)`, async () => {
        setAuthCookieMode(true);
        persistUserToStorage({ loginToken: COOKIE_SESSION_MARKER, email: 'a' });
        const reloadsSeen = await withReloadSpy(async () => {
          const { http } = guardedClient(code);
          await http.get('/rest/v17/x');
        });
        expect(raw('user')).to.equal(null);
        expect(reloadsSeen).to.equal(1);
      });
    }

    it('flag off: error_code 3 logs out as before, error_code 11 is left alone (unchanged)', async () => {
      persistUserToStorage({ loginToken: 'tok', email: 'a' });
      const reloads11 = await withReloadSpy(async () => {
        const { http } = guardedClient(11);
        await http.get('/rest/v17/x');
      });
      expect(reloads11).to.equal(0);
      expect(raw('user')).to.not.equal(null);
      const reloads3 = await withReloadSpy(async () => {
        const { http } = guardedClient(3);
        await http.get('/rest/v17/x');
      });
      expect(reloads3).to.equal(1);
      expect(raw('user')).to.equal(null);
    });

    it('issue 6: logout on an expired session finishes without the expired-session reload', async () => {
      setAuthCookieMode(true);
      persistUserToStorage({ loginToken: COOKIE_SESSION_MARKER, email: 'a@b.com' });
      localStorage.setItem('language', 'en');
      const srv = fakeServer((c) => (c.url.endsWith('/user/logout') ? { error: true, error_code: 3, message: 'Invalid login' } : { error: false }));
      (srv.client as any)._workspace = { workspaceInstance: workspace };
      srv.client.validate();
      const auth = new AuthModule(srv.http, workspace);
      auth.init();
      const reloadsSeen = await withReloadSpy(async () => { await auth.logout(); });
      expect(reloadsSeen).to.equal(0);
      expect(srv.calls.filter((c) => c.url.endsWith('/user/logout')).length).to.equal(1);
      expect(raw('user')).to.equal(null);
    });

    it('REFRESH_LOGIN_TOKEN in cookie mode: retried once, new_login_token not stored', async () => {
      setAuthCookieMode(true);
      persistUserToStorage({ loginToken: COOKIE_SESSION_MARKER, email: 'a' });
      let n = 0;
      const { http, calls } = fakeServer(() => (n++ === 0 ? { error: true, error_code: 12, new_login_token: 'NEW' } : { error: false, data: 1 }));
      const res = await http.get('/rest/v17/x');
      expect(res.data).to.deep.equal({ error: false, data: 1 });
      expect(calls.length).to.equal(2);
      expect(dump()).to.not.include('NEW');
    });
  });
});
