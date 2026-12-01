import { NextRequest, NextResponse } from "next/server";
import { getServiceSupabase, hasPanelPermission, normalizeBrPhone, requirePanelStaff } from "./supabaseAdmin";
import { clientAddress, enforceRateLimits, rateLimitedResponse } from "./security/http";

export const WHATSAPP_CHAT_BUCKET = "whatsapp-chat-media";
export const CHAT_NO_STORE = { "Cache-Control": "no-store, max-age=0", Pragma: "no-cache" };

export function normalizeChatPhone(value: unknown): string {
  return typeof value === "string" ? normalizeBrPhone(value) : "";
}

export function canonicalBrPhone(value: unknown): string {
  const clean = normalizeChatPhone(value);
  if (!clean) return "";
  if (clean.startsWith("55") && clean.length === 12) {
    const ddd = clean.slice(2, 4);
    const num = clean.slice(4);
    if (/^[6-9]\d{7}$/.test(num)) {
      return `55${ddd}9${num}`;
    }
  }
  return clean;
}

export function brPhoneVariants(value: unknown): string[] {
  const raw = typeof value === "string" ? value.replace(/\D/g, "") : "";
  const clean = normalizeChatPhone(value);
  const canonical = canonicalBrPhone(value);
  const set = new Set<string>();
  for (const digits of [raw, clean, canonical]) {
    if (!digits) continue;
    set.add(digits);
    const with55 = digits.length <= 11 && !digits.startsWith("55") ? `55${digits}` : digits;
    const local = with55.startsWith("55") ? with55.slice(2) : with55;
    set.add(with55);
    set.add(local);
    if (local.length === 11 && local[2] === "9") {
      const noNine = `${local.slice(0, 2)}${local.slice(3)}`;
      set.add(noNine);
      set.add(`55${noNine}`);
    } else if (local.length === 10 && /^[6-9]/.test(local.slice(2))) {
      const withNine = `${local.slice(0, 2)}9${local.slice(2)}`;
      set.add(withNine);
      set.add(`55${withNine}`);
    }
  }
  return [...set];
}

export function isValidChatPhone(phone: string): boolean {
  return /^55\d{10,11}$/.test(phone);
}

export async function authorizeChat(
  request: NextRequest,
  access: "read" | "write",
) {
  const staff = await requirePanelStaff(request);
  if (!staff) {
    return { response: NextResponse.json({ error: "Não autorizado." }, { status: 401, headers: CHAT_NO_STORE }) } as const;
  }
  if (!hasPanelPermission(staff.member, "chat", access)) {
    return { response: NextResponse.json({ error: "Acesso negado ao Chat." }, { status: 403, headers: CHAT_NO_STORE }) } as const;
  }
  return { staff } as const;
}

export async function applyChatRateLimit(
  request: NextRequest,
  staff: NonNullable<Awaited<ReturnType<typeof requirePanelStaff>>>,
  scope: string,
  userLimit = 60,
) {
  try {
    const allowed = await enforceRateLimits([
      { scope: `chat-${scope}-user`, subject: staff.user.id, maxHits: userLimit, windowSeconds: 60 },
      { scope: `chat-${scope}-ip`, subject: clientAddress(request), maxHits: userLimit * 2, windowSeconds: 60 },
    ]);
    return allowed ? null : rateLimitedResponse();
  } catch {
    return NextResponse.json({ error: "Chat temporariamente indisponível." }, { status: 503, headers: CHAT_NO_STORE });
  }
}

export function validPauseMinutes(value: unknown): value is 0 | 15 | 30 | 60 | 240 | 1440 | 10080 {
  return value === 0 || value === 15 || value === 30 || value === 60 || value === 240 || value === 1440 || value === 10080;
}

export function pauseUntil(minutes: number): string | null {
  return minutes === 0 ? null : new Date(Date.now() + minutes * 60_000).toISOString();
}

export function mediaUrlForStoragePath(path: unknown, type?: unknown): string | null {
  if (typeof path !== "string" || !/^[0-9]{12,13}\/[0-9a-f-]{36}\.(?:jpg|png|webp|gif|ogg|opus|mp3|m4a|webm|mp4)$/i.test(path)) return null;
  const kind = type === "image" || type === "audio" || type === "video" ? `&type=${type}` : "";
  return `/api/admin/chat/media?path=${encodeURIComponent(path)}${kind}`;
}

export function sniffChatMedia(bytes: Uint8Array): { mediaType: "image" | "audio" | "video"; mime: string; extension: string } | null {
  const b = Buffer.from(bytes);
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mediaType: "image", mime: "image/jpeg", extension: "jpg" };
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mediaType: "image", mime: "image/png", extension: "png" };
  if (b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP") return { mediaType: "image", mime: "image/webp", extension: "webp" };
  if (b.subarray(0, 4).toString("ascii") === "GIF8") return { mediaType: "image", mime: "image/gif", extension: "gif" };
  if (b.subarray(0, 4).toString("ascii") === "OggS") return { mediaType: "audio", mime: "audio/ogg", extension: "ogg" };
  if (b.subarray(0, 3).toString("ascii") === "ID3" || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return { mediaType: "audio", mime: "audio/mpeg", extension: "mp3" };
  if (b.subarray(4, 8).toString("ascii") === "ftyp") return { mediaType: "audio", mime: "audio/mp4", extension: "m4a" };
  if (b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return { mediaType: "audio", mime: "audio/webm", extension: "webm" };
  return null;
}

export function chatMediaDisplayMime(info: { mediaType: string; mime: string }, expectedType?: string) {
  if (expectedType === "video" && info.mime === "audio/mp4") return "video/mp4";
  if (expectedType === "video" && info.mime === "audio/webm") return "video/webm";
  return info.mime;
}

export async function getChatStorage() {
  return getServiceSupabase().storage.from(WHATSAPP_CHAT_BUCKET);
}
