import { AxiosInstance } from "axios";
import { API_URLS_LEGACY } from "../../helpers/constants";
import { getClientType } from "../../helpers/client";
import {
  decryptAuthObject,
  decryptValue,
  getServerKey,
  mergeReadable,
  notifyAuthCryptReady,
  persistUserToStorage,
  readUserFromStorage,
  setServerKey,
  upgradeStoredPii,
} from "../../helpers/crypto";
import {
  COOKIE_SESSION_MARKER,
  fromStoredSession,
  getAuthCookieMode,
  isLoginSuccess,
  readTokenFallback,
  realToken,
  sessionSwitchNeeded,
  writeTokenFallback,
} from "../../helpers/authCookie";
import { sha512 } from "js-sha512";
import { Session, User, UserGroupMembership } from "../../interfaces/auth.interface";
import { buildSession } from "../../helpers/session";
import { Workspace } from "../../interfaces/workspace.interface";

/** zvolv-web / TwigMe legacy session key (shared Local Storage on the same host). */
const LEGACY_SESSION_KEY = "ngStorage-userSession";

class AuthModule {
  public userInstance?: User;
  private authCryptPromise?: Promise<void>;
  private memberships: UserGroupMembership[] = [];
  private membershipLoader?: (userId: number) => Promise<UserGroupMembership[]>;
  /** 11955 cookie mode: the running logout API call (stops repeated logouts while it runs). */
  private cookieLogout?: Promise<void>;

  /** Timeout of the logout API calls made for cookie login (ms). */
  static LOGOUT_TIMEOUT_MS = 5000;

  /** How long ready() waits for the server key before giving up (ms). */
  static READY_TIMEOUT_MS = 8000;

  constructor(
    private httpClient: AxiosInstance,
    private workspaceInstance: Workspace
  ) {}

  async login(email: string, password: string): Promise<User> {
    // Implement login logic with legacy PHP backend using this.httpClient
    try {
      password = sha512(password);
      const clientType = getClientType();
      const headers = {
        jwt: true,
        device: clientType,
        businessDomain: this.workspaceInstance.businessDomain,
        businessTagId: this.workspaceInstance.businessTagId,
      };
      const response = await this.httpClient.post(
        API_URLS_LEGACY.login,
        { email, password },
        { headers }
      );
      if (response.status === 200 && response.data.error === false) {
        // 11955: in cookie mode the body has no loginToken (it is in the HttpOnly cookie)
        if (getAuthCookieMode() && !this.acceptLoginResponse(response.data)) {
          throw new Error(response.data.message || "Login failed");
        }
        this.applyLogin(response.data);
        return response.data;
      } else {
        throw new Error(response.data.message || "Login failed");
      }
    } catch (error) {
      throw new Error(String(error) || "Login failed");
    }
  }

  async forgotPassword(email: string): Promise<any> {
    const headers = {
      jwt: true,
      device: getClientType(),
      businessDomain: this.workspaceInstance.businessDomain,
      businessTagId: this.workspaceInstance.businessTagId,
    };
    const response = await this.httpClient.post(
      API_URLS_LEGACY.forgot_password,
      { email },
      { headers }
    );
    if (response.status === 200 && response.data?.error === false) {
      return response.data;
    }
    throw new Error(
      response.data?.message || "Could not send the password reset link"
    );
  }

  init() {
    const stored = readUserFromStorage();
    if (stored) {
      // A field already readable in memory is never replaced by ciphertext from storage.
      this.userInstance = mergeReadable(stored, this.userInstance) as User;
    }
    if (this.userInstance) {
      this.setToken();
      void this.fetchAuthCrypt();
    }
  }

  private setToken() {
    // 11955 cookie mode: no Authorization header at all (never "Bearer undefined" / the marker);
    // the browser sends the session cookie.
    if (getAuthCookieMode() && !realToken(decryptValue(this.userInstance?.loginToken))) {
      delete this.httpClient.defaults.headers.common["Authorization"];
      return;
    }
    this.httpClient.defaults.headers.common[
      "Authorization"
    ] = `Bearer ${decryptValue(this.userInstance?.loginToken)}`;
  }

  /** The session token, decrypted ("" when signed out, and in cookie mode). */
  get token(): string {
    const t = decryptValue(this.userInstance?.loginToken);
    return typeof t === "string" && !t.startsWith("enc::") && t !== COOKIE_SESSION_MARKER ? t : "";
  }

  /**
   * The value modules put in their jwt / Authorization headers.
   * Flag off: loginToken as held in memory (exactly as before). Cookie mode: a real token only
   * (a fallback session), else "" (the browser sends the cookie).
   */
  get headerToken(): any {
    const t = this.userInstance?.loginToken;
    return getAuthCookieMode() ? realToken(decryptValue(t)) || "" : t;
  }

  /** True when cookie login is on (AUTH_COOKIE_ENABLED). */
  get cookieMode(): boolean {
    return getAuthCookieMode();
  }

  /**
   * 11955: checks a login API response and prepares it for storing. Returns false when it is not a
   * completed login (e.g. the OTP step).
   * Cookie mode: `loginToken` becomes COOKIE_SESSION_MARKER (so `response.loginToken` checks keep
   * working) and `sharedToken` is removed. If the login API still returned the token (its cookie
   * login is off) the token is used as before and the fallback note is set.
   * Flag off: true when the body has `loginToken`, nothing is changed.
   */
  acceptLoginResponse(res: any): boolean {
    const cookie = getAuthCookieMode();
    if (!isLoginSuccess(res, cookie)) return false;
    if (cookie) {
      if (realToken(res.loginToken)) {
        console.warn("[ZvolvClient] AUTH_COOKIE_ENABLED is on but the login response contains the token: " +
          "the login API is not in cookie mode, so the token is used as before.");
        writeTokenFallback(true);
      } else {
        writeTokenFallback(false);
        res.loginToken = COOKIE_SESSION_MARKER;
        delete res.sharedToken;
      }
    }
    return true;
  }

  /** Stores a completed login (after acceptLoginResponse in cookie mode) and starts the session. */
  applyLogin(data: any): void {
    this.userInstance = data;
    persistUserToStorage(data);
    this.setToken();
    void this.fetchAuthCrypt();
  }

  /**
   * Resolves once the stored user can be read: the server key (AUTH_CRYPT) is loaded,
   * or there is no session, or READY_TIMEOUT_MS passed. Never rejects.
   * Await it before reading role / name / group on a restored session.
   */
  ready(timeoutMs: number = AuthModule.READY_TIMEOUT_MS): Promise<void> {
    if (!this.userInstance) this.init();
    if (!this.userInstance?.loginToken || getServerKey()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.fetchAuthCrypt().finally(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /**
   * The signed-in user, decrypted and normalised: userId, name, email, role, isAdmin,
   * groupId, groupIds, ready. Synchronous — fields that are still encrypted are left
   * empty and `ready` is false; use loadSession() to wait for them and the group
   * memberships.
   */
  get session(): Session {
    if (!this.userInstance) this.init();
    return buildSession(this.userInstance, this.memberships);
  }

  /**
   * Waits for ready(), loads the user's group memberships and returns the full session.
   * Membership lookup failures are logged and leave groupIds = [groupId].
   */
  async loadSession(opts: { refresh?: boolean } = {}): Promise<Session> {
    await this.ready();
    const base = buildSession(this.userInstance);
    if (base.userId && this.membershipLoader && (opts.refresh || this.memberships.length === 0)) {
      try {
        this.memberships = await this.membershipLoader(base.userId);
      } catch (e) {
        console.error("Could not load user-group memberships", e);
      }
    }
    return buildSession(this.userInstance, this.memberships);
  }

  /** Set by ZvolvClient: how group memberships are looked up. */
  setMembershipLoader(loader: (userId: number) => Promise<UserGroupMembership[]>): void {
    this.membershipLoader = loader;
  }

  fetchAuthCrypt(): Promise<void> {
    if (getServerKey()) return Promise.resolve();
    if (!this.authCryptPromise) {
      this.authCryptPromise = this.requestAuthCrypt().finally(() => {
        this.authCryptPromise = undefined;
      });
    }
    return this.authCryptPromise;
  }

  private async requestAuthCrypt(): Promise<void> {
    // A few attempts on transient errors (zvolv-web retries too); a response without
    // AUTH_CRYPT is final.
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await this.requestAuthCryptOnce();
      if (result !== "error") return;
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }

  private async requestAuthCryptOnce(): Promise<"applied" | "missing" | "error"> {
    try {
      const token = this.token;
      // 11955 cookie mode: no token in the app; jwt "true" lets /rest use the session cookie
      const cookieSession = getAuthCookieMode() && !!this.userInstance?.loginToken;
      if (!token && !cookieSession) return "missing";
      const headers = {
        jwt: token || "true",
        businessDomain: this.workspaceInstance.businessDomain,
        device: getClientType(),
        businessTagId: this.workspaceInstance.businessTagId,
      };
      const response = await this.httpClient.get(API_URLS_LEGACY.authData, {
        headers,
      });
      const authCrypt =
        response?.data?.AUTH_CRYPT ?? response?.data?.data?.AUTH_CRYPT;
      if (response.status === 200 && authCrypt) {
        setServerKey(String(authCrypt));
        upgradeStoredPii();
        const refreshed = readUserFromStorage();
        const current = this.userInstance ? decryptAuthObject(this.userInstance) : undefined;
        this.userInstance = (refreshed ? mergeReadable(refreshed, current) : current) as User;
        notifyAuthCryptReady();
        return "applied";
      }
      console.error("AUTH_CRYPT missing from auth/data");
      return "missing";
    } catch (error) {
      console.error("Failed to fetch AUTH_CRYPT", error);
      return "error";
    }
  }

  async logout(): Promise<any> {
    // 11955 cookie mode: only the server can clear the HttpOnly cookie, so always call the logout
    // API first (once, even if logout() is called again while it runs). Flag off: as before.
    if (getAuthCookieMode()) {
      await this.cookieModeLogout();
    }
    this.userInstance = undefined;
    this.memberships = [];
    setServerKey(null);
    localStorage.clear();
  }

  private cookieModeLogout(): Promise<void> {
    if (!this.cookieLogout) {
      const user: any = this.userInstance || readUserFromStorage() || {};
      const token = realToken(decryptValue(user.loginToken));
      const email = AuthModule.plainEmail(user);
      const body: Record<string, any> = {};
      if (email) body.email = email;
      if (token) body.logintoken = token;
      this.cookieLogout = this.postLogout(body, token || "true")
        .then(
          () => undefined,
          (err) => console.warn("[ZvolvClient] logout API failed", err)
        )
        .finally(() => {
          this.cookieLogout = undefined;
        });
    }
    return this.cookieLogout;
  }

  /**
   * 11955 clean switch. Call once at start-up, after workspace.init() and before the app reads the
   * stored session or renders. When AUTH_COOKIE_ENABLED changed since this browser logged in:
   * - flag on, real token stored: revoke that token (logout API, token in the jwt header and the
   *   body, best effort, 5 s), clear the stored session and reload, so the user logs in once and the
   *   token then lives only in the HttpOnly cookie;
   * - flag off, only the marker stored: clear the stored session and reload (no server call).
   * Matching sessions and logged-out browsers are not touched. Any error: returns false (start
   * normally). Only this SDK's session keys are removed, never localStorage.clear().
   * @returns true when the page is reloading (the app must not start).
   */
  async switchSessionModeIfNeeded(opts: { reload?: () => void } = {}): Promise<boolean> {
    let action: string = "none";
    let token: string | null = null;
    let email = "";
    try {
      const stored: any = readUserFromStorage();
      action = sessionSwitchNeeded(getAuthCookieMode(), stored?.loginToken, readTokenFallback());
      token = realToken(stored?.loginToken);
      email = AuthModule.plainEmail(stored);
    } catch {
      return false;
    }
    if (action === "none") return false;
    console.warn("[ZvolvClient] AUTH_COOKIE_ENABLED changed since this login (" + action + "): " +
      "clearing the stored session for one new login.");
    try {
      if (action === "to-cookie" && token) {
        const body: Record<string, any> = { logintoken: token };
        if (email) body.email = email;
        try {
          await this.postLogout(body, token);
        } catch (err) {
          console.warn("[ZvolvClient] Could not revoke the old token", err);
        }
      }
      AuthModule.clearStoredSession();
      this.userInstance = undefined;
      delete this.httpClient.defaults.headers.common["Authorization"];
      (opts.reload || (() => window.location.reload()))();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Removes this SDK's stored session: `user` and the fallback note. The sessions zvolv-web / TwigMe
   * keep on the same host (`AkitaStores.auth`, `ngStorage-userSession`) are removed only when they
   * also do not match the flag: apps such as the IHCL dashboard copy them into `user` at start-up,
   * so leaving a stale one would restore the old session and the switch would reload again and
   * again. A matching one (already switched by its own app) is kept.
   */
  private static clearStoredSession(): void {
    localStorage.removeItem("user");
    writeTokenFallback(false);
    try {
      const raw = localStorage.getItem("AkitaStores");
      const stores = raw ? JSON.parse(raw) : null;
      if (stores && typeof stores === "object" && stores.auth && AuthModule.storedSessionMismatch(stores.auth)) {
        delete stores.auth;
        localStorage.setItem("AkitaStores", JSON.stringify(stores));
      }
    } catch {
      /* unreadable: leave it to its own app */
    }
    try {
      const legacy = localStorage.getItem(LEGACY_SESSION_KEY);
      if (legacy && AuthModule.storedSessionMismatch(legacy)) localStorage.removeItem(LEGACY_SESSION_KEY);
    } catch {
      /* unreadable: leave it to its own app */
    }
  }

  /** True when a stored session (object or JSON text) holds a token that does not match the flag. */
  private static storedSessionMismatch(stored: any): boolean {
    const obj = typeof stored === "string" ? JSON.parse(stored) : stored;
    if (!obj || typeof obj !== "object") return false;
    const session = decryptAuthObject(fromStoredSession(obj)) as any;
    return sessionSwitchNeeded(getAuthCookieMode(), session?.loginToken, false) !== "none";
  }

  /** The user's email when it is readable plain text ("" while still encrypted). */
  private static plainEmail(user: any): string {
    const email = user?.email ?? user?.Email ?? user?.profile?.email;
    return typeof email === "string" && email && !email.startsWith("enc::") ? email : "";
  }

  /** POST user/logout, given up after LOGOUT_TIMEOUT_MS (also when the request just hangs). */
  private postLogout(body: Record<string, any>, jwt: string): Promise<unknown> {
    const ms = AuthModule.LOGOUT_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("logout API timed out after " + ms + " ms")), ms);
    });
    const call = this.httpClient.post(API_URLS_LEGACY.logout, body, { headers: this.legacyHeaders(jwt), timeout: ms });
    return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
  }

  private legacyHeaders(jwt: string): Record<string, any> {
    return {
      jwt,
      device: getClientType(),
      businessDomain: this.workspaceInstance.businessDomain,
      businessTagId: this.workspaceInstance.businessTagId,
    };
  }
}

export default AuthModule;
