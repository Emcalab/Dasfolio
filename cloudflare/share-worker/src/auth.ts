import type { ShareWorkerEnv } from "./types";
import { DOWNLOAD_TOKEN_TTL_SEC } from "./types";

const SHARE_ID_RE = /^[A-Za-z0-9_-]{32}$/;
const ITEM_ID_RE = /^[0-9]{4}$/;
const PACK_ID_RE = /^pack_[0-9]{3}$/;
const PIN_RE = /^[A-Za-z0-9]{6,16}$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function isValidShareId(value: string): boolean {
  return SHARE_ID_RE.test(value);
}

export function isValidItemId(value: string): boolean {
  return ITEM_ID_RE.test(value);
}

export function isValidPackId(value: string): boolean {
  return PACK_ID_RE.test(value);
}

export function isValidPin(value: string): boolean {
  return PIN_RE.test(value);
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const pad = (4 - (input.length % 4)) % 4;
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(pad);
  try {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function generateShareId(): string {
  const bytes = new Uint8Array(24); // 192-bit entropy -> 32 base64url chars
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export function generateRandomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}

export async function timingSafeStringEqual(provided: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export async function verifyAdminRequest(request: Request, env: ShareWorkerEnv): Promise<boolean> {
  const auth = request.headers.get("Authorization");
  if (!auth || !auth.startsWith("Bearer ")) return false;
  const provided = auth.slice(7).trim();
  if (!provided || !env.ADMIN_TOKEN) return false;

  if (await timingSafeStringEqual(provided, env.ADMIN_TOKEN)) {
    return true;
  }
  if (env.ADMIN_TOKEN_PREVIOUS && env.ADMIN_TOKEN_PREVIOUS.length > 0) {
    return timingSafeStringEqual(provided, env.ADMIN_TOKEN_PREVIOUS);
  }
  return false;
}

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return new Uint8Array(sig);
}

export async function hashPin(
  env: ShareWorkerEnv,
  shareId: string,
  pinVersion: number,
  salt: string,
  pin: string
): Promise<string> {
  if (!env.PIN_PEPPER_SECRET) {
    throw new Error("PIN_PEPPER_SECRET is not configured");
  }
  const msg = `pin-v1:${shareId}:${pinVersion}:${salt}:${pin}`;
  const digest = await hmacSha256(env.PIN_PEPPER_SECRET, msg);
  return toBase64Url(digest);
}

export async function verifyPin(
  env: ShareWorkerEnv,
  shareId: string,
  pinVersion: number,
  salt: string,
  expectedHash: string,
  providedPin: string
): Promise<boolean> {
  const computed = await hashPin(env, shareId, pinVersion, salt, providedPin);
  const a = fromBase64Url(computed);
  const b = fromBase64Url(expectedHash);
  if (!a || !b) return false;
  return timingSafeBytesEqual(a, b);
}

export function getSessionCookieName(shareId: string): string {
  return `__Host-dfshare_${shareId.slice(0, 12)}`;
}

interface SessionPayload {
  sid: string;
  ver: number;
  exp: number;
}

export async function createSessionCookieValue(
  env: ShareWorkerEnv,
  shareId: string,
  pinVersion: number,
  expiresAtMs: number,
  nowMs = Date.now()
): Promise<{ value: string; maxAgeSec: number }> {
  const maxExp = Math.min(expiresAtMs, nowMs + 24 * 60 * 60 * 1000);
  const expSec = Math.floor(maxExp / 1000);
  const maxAgeSec = Math.max(60, expSec - Math.floor(nowMs / 1000));
  const payload: SessionPayload = { sid: shareId, ver: pinVersion, exp: expSec };
  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const sig = await hmacSha256(env.COOKIE_SIGNING_SECRET, `sess-v1.${payloadB64}`);
  return {
    value: `v1.${payloadB64}.${toBase64Url(sig)}`,
    maxAgeSec,
  };
}

export function parseCookieHeader(cookieHeader: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) map.set(key, val);
  }
  return map;
}

export async function verifySessionCookie(
  request: Request,
  env: ShareWorkerEnv,
  shareId: string,
  expectedPinVersion: number,
  nowMs = Date.now()
): Promise<boolean> {
  if (!env.COOKIE_SIGNING_SECRET) return false;
  const cookies = parseCookieHeader(request.headers.get("Cookie"));
  const raw = cookies.get(getSessionCookieName(shareId));
  if (!raw) return false;

  const parts = raw.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const [, payloadB64, sigB64] = parts;

  const expectedSig = await hmacSha256(env.COOKIE_SIGNING_SECRET, `sess-v1.${payloadB64}`);
  const providedSig = fromBase64Url(sigB64);
  if (!providedSig || !timingSafeBytesEqual(providedSig, expectedSig)) {
    return false;
  }

  const payloadBytes = fromBase64Url(payloadB64);
  if (!payloadBytes) return false;
  try {
    const payload = JSON.parse(decoder.decode(payloadBytes)) as SessionPayload;
    if (payload.sid !== shareId) return false;
    if (payload.ver !== expectedPinVersion) return false;
    if (typeof payload.exp !== "number" || payload.exp * 1000 <= nowMs) return false;
    return true;
  } catch {
    return false;
  }
}

export function buildSetSessionCookieHeader(
  shareId: string,
  value: string,
  maxAgeSec: number
): string {
  return `${getSessionCookieName(shareId)}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

interface DownloadTokenPayload {
  sid: string;
  item: string;
  ver: number;
  exp: number;
}

export async function createDownloadToken(
  env: ShareWorkerEnv,
  shareId: string,
  itemId: string,
  pinVersion: number,
  nowMs = Date.now()
): Promise<string> {
  const payload: DownloadTokenPayload = {
    sid: shareId,
    item: itemId,
    ver: pinVersion,
    exp: Math.floor(nowMs / 1000) + DOWNLOAD_TOKEN_TTL_SEC,
  };
  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const sig = await hmacSha256(env.COOKIE_SIGNING_SECRET, `dl-v1.${payloadB64}`);
  return `v1.${payloadB64}.${toBase64Url(sig)}`;
}

export async function verifyDownloadToken(
  env: ShareWorkerEnv,
  token: string,
  shareId: string,
  itemId: string,
  expectedPinVersion: number,
  nowMs = Date.now()
): Promise<boolean> {
  if (!env.COOKIE_SIGNING_SECRET || !token) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const [, payloadB64, sigB64] = parts;

  const expectedSig = await hmacSha256(env.COOKIE_SIGNING_SECRET, `dl-v1.${payloadB64}`);
  const providedSig = fromBase64Url(sigB64);
  if (!providedSig || !timingSafeBytesEqual(providedSig, expectedSig)) {
    return false;
  }
  const payloadBytes = fromBase64Url(payloadB64);
  if (!payloadBytes) return false;
  try {
    const payload = JSON.parse(decoder.decode(payloadBytes)) as DownloadTokenPayload;
    if (payload.sid !== shareId) return false;
    if (payload.item !== itemId) return false;
    if (payload.ver !== expectedPinVersion) return false;
    if (typeof payload.exp !== "number" || payload.exp * 1000 <= nowMs) return false;
    return true;
  } catch {
    return false;
  }
}

export function isSameOriginPost(request: Request): boolean {
  const reqOrigin = new URL(request.url).origin;
  const origin = request.headers.get("Origin");
  if (origin && origin !== reqOrigin) {
    return false;
  }
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }
  if (!origin && !fetchSite) {
    // Require Origin on cross-context requests unless same-origin non-browser test explicitly sets Origin
    return false;
  }
  return true;
}

export function hasJpegMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

export function hasWebpMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  );
}

export function hasDftpMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 10 &&
    bytes[0] === 0x44 && // D
    bytes[1] === 0x46 && // F
    bytes[2] === 0x54 && // T
    bytes[3] === 0x50 && // P
    bytes[4] === 0x30 && // 0
    bytes[5] === 0x31 // 1
  );
}
