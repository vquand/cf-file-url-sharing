export type ItemKind = "url" | "video" | "text";
export type ItemStatus = "uploading" | "active" | "expired";
export type ScanStatus = "pending" | "clean" | "suspicious" | "malicious" | "error";

export interface ScanReport {
  verdict: "clean" | "suspicious" | "malicious" | "error";
  malicious: boolean;
  source: "urlscanner" | "dns" | "error";
  categories: string[];
  phishing: string[];
  domain?: string;
  ip?: string;
  country?: string;
  page_title?: string;
  radar_url?: string;
  has_screenshot?: boolean;
  message?: string;
}

export interface ItemRow {
  id: string;
  kind: ItemKind;
  status: ItemStatus;
  ttl_hours: number;
  target_url: string | null;
  filename: string | null;
  mime: string | null;
  size: number | null;
  duration_s: number | null;
  has_thumb: number;
  upload_id: string | null;
  created_at: number;
  expires_at: number;
  expired_at: number | null;
  views: number;
  scan_uuid: string | null;
  scan_status: ScanStatus | null;
  scan_report: string | null;
  scanned_at: number | null;
  text_body: string | null;
  /** 1 for a clipboard entry: public routes must not serve it. */
  private: number;
}

export interface OwnerItemDto {
  id: string;
  kind: ItemKind;
  status: ItemStatus;
  ttl_hours: number;
  short_path: string;
  target_url: string | null;
  filename: string | null;
  mime: string | null;
  size: number | null;
  duration_s: number | null;
  has_thumb: boolean;
  created_at: number;
  expires_at: number;
  views: number;
  scan_uuid: string | null;
  scan_status: ScanStatus | null;
  scan_report: ScanReport | null;
  scanned_at: number | null;
  text_preview: string | null;
}
