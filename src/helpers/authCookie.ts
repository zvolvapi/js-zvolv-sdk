/**
 * 11955 (IHCL VAPT 10 "Bearer token stored in browser local storage"): cookie login.
 * Same rules as zvolv-web / TwigMe (src/app/services/auth-cookie.ts, branch feature/httponly-cookie-auth).
 *
 * With AUTH_COOKIE_ENABLED on, the login token lives only in the HttpOnly session cookie
 * (__Host-zv_session) that the login API sets; page JavaScript never sees it. The browser sends the
 * cookie by itself to /rest, /api and /media on this host. Write requests also carry X-CSRF-Token,
 * copied from the readable __Host-zv_csrf cookie.
 *
 * In memory the user keeps COOKIE_SESSION_MARKER in `loginToken` instead of the token, so every
 * existing "is the user logged in" check keeps working. In Local Storage the (encrypted) marker is
 * stored under `cs`, never under `loginToken`. The marker is not a secret and is never sent as a token.
 *
 * Flag off (default): nothing here changes a request and the SDK behaves exactly as before.
 */
import { isBrowser } from "./client";

export const AUTH_CSRF_COOKIE = "__Host-zv_csrf";
export const AUTH_CSRF_HEADER = "X-CSRF-Token";
export const COOKIE_SESSION_MARKER = "cookie-session";
/** Local Storage key of the marker (zvolv-web / TwigMe use the same key in AkitaStores.auth). */
export const COOKIE_SESSION_STORAGE_KEY = "cs";
/**
 * Set ("1") when the flag is on but the login API still returned the token (its cookie login is
 * off): that session uses the token, so the start-up switch keeps it. This SDK's own key
 * (zvolv-web uses "authTokenFallback").
 */
export const TOKEN_FALLBACK_KEY = "zvSdkAuthTokenFallback";

let cookieMode = false;

/**
 * Turns cookie login on or off for this page: the default of every ZvolvClient that has no setting
 * of its own (ZvolvClient.fromConfig and client.setAuthCookieMode() set one per client).
 */
export function setAuthCookieMode(enabled: boolean): void {
  cookieMode = enabled === true;
}

/** True when cookie login is on for this page. */
export function getAuthCookieMode(): boolean {
  return cookieMode;
}

/** AUTH_COOKIE_ENABLED in config.json: true or "true" turns cookie login on. */
export function isAuthCookieMode(appConfig: any): boolean {
  const value = appConfig ? appConfig.AUTH_COOKIE_ENABLED : null;
  return value === true || (typeof value === "string" && value.trim().toLowerCase() === "true");
}

/** The CSRF cookie's value, or null. Read at request time. */
export function readCsrfToken(
  cookieString: string = typeof document !== "undefined" && document ? String(document.cookie || "") : ""
): string | null {
  for (const part of (cookieString || "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === AUTH_CSRF_COOKIE) {
      const raw = part.slice(index + 1).trim();
      try {
        return decodeURIComponent(raw) || null;
      } catch {
        return raw || null;
      }
    }
  }
  return null;
}

/** POST / PUT / PATCH / DELETE need the CSRF header; GET / HEAD / OPTIONS do not. */
export function needsCsrfHeader(method: string | undefined | null): boolean {
  return ["POST", "PUT", "PATCH", "DELETE"].indexOf(String(method || "").toUpperCase()) !== -1;
}

/**
 * A completed login. In cookie mode the body has no loginToken; a completed login always has
 * `profile` (the OTP step only returns otp_valid_time + email).
 */
export function isLoginSuccess(res: any, cookieModeOn: boolean): boolean {
  if (!res || typeof res !== "object") return false;
  // exactly the check used before 11955
  if (Object.prototype.hasOwnProperty.call(res, "loginToken")) return true;
  return cookieModeOn && res.error === false && !!res.profile;
}

/** A real token to send, never the marker, an empty value or a placeholder like "undefined". */
export function realToken(token: any): string | null {
  if (typeof token !== "string") return null;
  const t = token.trim();
  if (!t || t === COOKIE_SESSION_MARKER || t === "undefined" || t === "null" || t === "true") return null;
  if (t.startsWith("enc::")) return null;
  return t;
}

/** A header value that carries a real token: "Bearer <token>" or a bare token. */
export function headerCarriesRealToken(value: any): boolean {
  if (typeof value !== "string") return false;
  const v = value.trim();
  return !!realToken(/^bearer(\s+|$)/i.test(v) ? v.replace(/^bearer\s*/i, "") : v);
}

function hostOf(url: string): string {
  return url.replace(/^(https?:)?\/\//i, "").split(/[/?#]/)[0].toLowerCase();
}

/**
 * True when `url` goes to our own API host: a relative URL, or an absolute / protocol-relative
 * one whose host equals the host of `apiOrigin` (the client's baseURL).
 */
export function isOwnHostUrl(url: string | undefined | null, apiOrigin: string | undefined | null): boolean {
  if (typeof url !== "string") return false;
  if (!/^(https?:)?\/\//i.test(url)) return true;
  const own = typeof apiOrigin === "string" && apiOrigin ? hostOf(apiOrigin) : "";
  return !!own && hostOf(url) === own;
}

/** Before writing a session to Local Storage (already encrypted): the marker goes under `cs`. */
export function toStoredSession(plain: any, encrypt: (obj: any) => any): any {
  const isMarker = !!plain && typeof plain === "object" && plain.loginToken === COOKIE_SESSION_MARKER;
  const stored = encrypt(plain);
  if (!isMarker || !stored || typeof stored !== "object") return stored;
  const out: any = { ...stored, [COOKIE_SESSION_STORAGE_KEY]: stored.loginToken };
  delete out.loginToken;
  delete out.sharedToken;
  return out;
}

/** After reading a session from Local Storage, before decrypting it: `cs` back to `loginToken`. */
export function fromStoredSession(stored: any): any {
  if (!stored || typeof stored !== "object" || !Object.prototype.hasOwnProperty.call(stored, COOKIE_SESSION_STORAGE_KEY)) {
    return stored;
  }
  const out: any = { ...stored };
  if (!Object.prototype.hasOwnProperty.call(out, "loginToken")) {
    out.loginToken = out[COOKIE_SESSION_STORAGE_KEY];
  }
  delete out[COOKIE_SESSION_STORAGE_KEY];
  return out;
}

export type SessionSwitch = "none" | "to-cookie" | "to-token";

/**
 * Clean switch: does the stored session match the flag?
 * - 'to-cookie': flag on, but a real token is stored (logged in before the switch): revoke it,
 *   clear the stored session, log in again (then only the cookie holds the token).
 * - 'to-token': flag off, but only the marker is stored (logged in while the flag was on): clear
 *   the stored session, log in again.
 * - 'none': no session, or it already matches (also a token session noted by tokenFallback).
 */
export function sessionSwitchNeeded(cookieModeOn: boolean, storedToken: any, tokenFallback: boolean): SessionSwitch {
  if (!storedToken) return "none";
  if (cookieModeOn) return realToken(storedToken) && !tokenFallback ? "to-cookie" : "none";
  return storedToken === COOKIE_SESSION_MARKER ? "to-token" : "none";
}

/** The fallback note (Local Storage). Read as false when storage is unavailable. */
export function readTokenFallback(): boolean {
  try {
    return isBrowser && localStorage.getItem(TOKEN_FALLBACK_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeTokenFallback(on: boolean): void {
  try {
    if (!isBrowser) return;
    if (on) localStorage.setItem(TOKEN_FALLBACK_KEY, "1");
    else localStorage.removeItem(TOKEN_FALLBACK_KEY);
  } catch {
    /* storage unavailable */
  }
}

const TOKEN_HEADERS = ["Authorization", "jwt", "logintoken"];

function headerGet(headers: any, name: string): any {
  if (!headers) return undefined;
  if (typeof headers.get === "function") return headers.get(name);
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : undefined;
}

function headerSet(headers: any, name: string, value: string): void {
  if (typeof headers.set === "function") {
    headers.set(name, value);
    return;
  }
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  headers[key || name] = value;
}

function headerDelete(headers: any, name: string): void {
  if (typeof headers.delete === "function") {
    headers.delete(name);
    return;
  }
  for (const k of Object.keys(headers)) if (k.toLowerCase() === name.toLowerCase()) delete headers[k];
}

/**
 * Axios request step for cookie login (installed on every ZvolvClient; a no-op with the flag off).
 * Own-host requests only:
 * - a jwt / Authorization / logintoken header that does not carry a real token ("Bearer undefined",
 *   the marker, "", "null") is removed, so the server uses the session cookie (jwt becomes "true"
 *   on /rest, which PHP also accepts for the cookie);
 * - credentials are included (withCredentials) and POST / PUT / PATCH / DELETE get X-CSRF-Token
 *   from the CSRF cookie.
 * Requests to other hosts are never given credentials or the CSRF header.
 * A real token in a header (fallback session, the clean-switch revoke call) is left as it is.
 * `mode`: the client's cookie mode (default: the page-wide setting).
 */
export function applyCookieAuth<T extends { url?: string; baseURL?: string; method?: string; headers?: any; withCredentials?: boolean }>(
  config: T,
  apiOrigin?: string,
  mode: boolean = cookieMode
): T {
  if (!mode || !config) return config;
  const url = config.url || "";
  if (!isOwnHostUrl(url, config.baseURL || apiOrigin)) return config;
  if (!config.headers) config.headers = {};
  const headers = config.headers;
  const isRest = /(^|\/)rest(\/|$)/.test(url.replace(/^(https?:)?\/\/[^/]+/i, ""));
  for (const name of TOKEN_HEADERS) {
    const value = headerGet(headers, name);
    if (value === undefined || value === null || headerCarriesRealToken(value)) continue;
    if (name === "jwt" && isRest) headerSet(headers, name, "true");
    else headerDelete(headers, name);
  }
  config.withCredentials = true;
  if (needsCsrfHeader(config.method)) {
    const csrf = readCsrfToken();
    if (csrf) headerSet(headers, AUTH_CSRF_HEADER, csrf);
  }
  return config;
}

/** error_code of a REFRESH_LOGIN_TOKEN response (the server renewed the token). */
export const REFRESH_LOGIN_TOKEN_CODE = 12;

/** error_code INVALID_LOGIN_TOKEN: the session is no longer valid (logged out). */
export const INVALID_LOGIN_TOKEN_CODE = 3;
/** error_code EXPIRED_LOGIN_TOKEN: the session expired (logged out). */
export const EXPIRED_LOGIN_TOKEN_CODE = 11;

/**
 * Whether an API error_code means the user is logged out. Flag off: only INVALID_LOGIN_TOKEN, as
 * before. Cookie mode: EXPIRED_LOGIN_TOKEN too (the expired cookie can only be replaced by a new
 * login, as zvolv-web does).
 */
export function isSessionGoneCode(code: unknown, mode: boolean = getAuthCookieMode()): boolean {
  const n = Number(code);
  if (n === INVALID_LOGIN_TOKEN_CODE) return code === INVALID_LOGIN_TOKEN_CODE || mode;
  return mode && n === EXPIRED_LOGIN_TOKEN_CODE;
}
