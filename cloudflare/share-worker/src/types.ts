import type { ShareCoordinatorDO } from "./coordinator";

export interface ShareWorkerEnv {
  SHARES_BUCKET: R2Bucket;
  SHARE_COORDINATOR: DurableObjectNamespace<ShareCoordinatorDO>;
  PIN_RATE_LIMITER: RateLimit;
  ADMIN_TOKEN: string;
  ADMIN_TOKEN_PREVIOUS?: string;
  PIN_PEPPER_SECRET: string;
  COOKIE_SIGNING_SECRET: string;
  MAX_TOTAL_BYTES?: string;
  MAX_ACTIVE_SHARES?: string;
  MAX_SHARE_BYTES?: string;
  MAX_ITEMS_PER_SHARE?: string;
  MAX_TTL_DAYS?: string;
}

export type ShareStatus =
  | "uploading"
  | "active"
  | "revoked"
  | "expired"
  | "deleting"
  | "deleted";

export interface ShareRecord {
  internal_id: string;
  share_id: string;
  generation: number;
  status: ShareStatus;
  title: string;
  created_at: string;
  expires_at: string;
  last_activity_at: string;
  allow_download: boolean;
  show_captured_date: boolean;
  pin_required: boolean;
  pin_salt: string | null;
  pin_hash: string | null;
  pin_version: number;
  pin_fail_count: number;
  pin_locked_until: string | null;
  declared_bytes: number;
  committed_bytes: number;
  item_count: number;
  gc_lease_until: string | null;
}

export interface PublicShareItem {
  id: string;
  media_type: "photo";
  display_name: string;
  width: number;
  height: number;
  captured_date: string | null;
  pack_id: string;
  pack_index: number;
  media_bytes: number;
}

export interface PublicShareManifest {
  schema_version: 1;
  title: string;
  expires_at: string;
  allow_download: boolean;
  show_captured_date: boolean;
  item_count: number;
  packs: string[];
  items: PublicShareItem[];
}

export interface QuotaLimits {
  max_total_bytes: number;
  max_active_shares: number;
  max_share_bytes: number;
  max_items_per_share: number;
  max_ttl_days: number;
}

export interface UsageSummary {
  accounted_bytes: number;
  active_bytes: number;
  reserved_bytes: number;
  active_shares: number;
  uploading_shares: number;
  deleting_shares: number;
  limits: QuotaLimits;
}

export const COORDINATOR_NAME = "global-share-coordinator-v1";
export const DFTP_MAGIC = new Uint8Array([0x44, 0x46, 0x54, 0x50, 0x30, 0x31]); // "DFTP01"
export const MAX_PACK_BYTES = 12 * 1024 * 1024; // 12 MiB
export const MAX_MEDIA_BYTES = 25 * 1024 * 1024; // 25 MiB per web-optimized JPEG
export const MAX_JSON_BODY_BYTES = 256 * 1024; // 256 KiB
export const MAX_UNLOCK_BODY_BYTES = 1024; // 1 KiB
export const UPLOAD_IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000; // 2 hours
export const DOWNLOAD_TOKEN_TTL_SEC = 90;

export function getQuotaLimits(env: ShareWorkerEnv): QuotaLimits {
  const parsePos = (raw: string | undefined, fallback: number): number => {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };
  return {
    max_total_bytes: parsePos(env.MAX_TOTAL_BYTES, 3_000_000_000),
    max_active_shares: parsePos(env.MAX_ACTIVE_SHARES, 15),
    max_share_bytes: parsePos(env.MAX_SHARE_BYTES, 500_000_000),
    max_items_per_share: parsePos(env.MAX_ITEMS_PER_SHARE, 150),
    max_ttl_days: parsePos(env.MAX_TTL_DAYS, 30),
  };
}
