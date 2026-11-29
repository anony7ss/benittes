import { NextRequest, NextResponse } from "next/server";
import { getServiceSupabase, hasPanelPermission, normalizeBrPhone, requirePanelStaff } from "../../../../../lib/supabaseAdmin";
import { clientAddress, databaseErrorResponse, enforceRateLimits, invalidOriginResponse, isSameOriginRequest, readBoundedJson, rateLimitedResponse } from "../../../../../lib/security/http";

function validWhatsApp(phone: string): boolean {
  return /^55\d{10,11}$/.test(phone);
}

export async function GET(request: NextRequest) {
  const staff = await requirePanelStaff(request);
  if (!staff) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  if (!hasPanelPermission(staff.member, "bot", "read")) return NextResponse.json({ error: "Acesso negado." }, { status: 403 });

  const supabase = getServiceSupabase();
  const [{ data: items, error }, { count: pending }, { count: sent }, { count: failed }] =
    await Promise.all([
      supabase.from("whatsapp_outbox").select("id,phone,message,kind,status,error,created_at,retry_count").not("kind", "like", "2fa_%").order("created_at", { ascending: false }).limit(25),
      supabase.from("whatsapp_outbox").select("*", { count: "exact", head: true }).not("kind", "like", "2fa_%").eq("status", "pending"),
      supabase.from("whatsapp_outbox").select("*", { count: "exact", head: true }).not("kind", "like", "2fa_%").eq("status", "sent"),
      supabase.from("whatsapp_outbox").select("*", { count: "exact", head: true }).not("kind", "like", "2fa_%").eq("status", "failed"),
    ]);

  if (error) return databaseErrorResponse(error);
  return NextResponse.json({
    items: items ?? [],
    stats: {
      pending: pending ?? 0,
      sent: sent ?? 0,
      failed: failed ?? 0,
    },
  }, { headers: { "Cache-Control": "no-store, max-age=0" } });
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) return invalidOriginResponse();
  const staff = await requirePanelStaff(request);
  if (!staff) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  if (!hasPanelPermission(staff.member, "bot", "write")) return NextResponse.json({ error: "Acesso negado." }, { status: 403 });

  const parsed = await readBoundedJson<{ phone?: unknown; message?: unknown }>(request, 8 * 1024);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  const phone = normalizeBrPhone(typeof body?.phone === "string" ? body.phone : "");
  const message = typeof body?.message === "string" ? body.message.trim() : "";

  if (!validWhatsApp(phone) || !message || message.length > 4000) {
    return NextResponse.json({ error: "Informe um telefone válido e a mensagem." }, { status: 400 });
  }

  try {
    if (!(await enforceRateLimits([
      { scope: "whatsapp-send-user", subject: staff.user.id, maxHits: 30, windowSeconds: 900 },
      { scope: "whatsapp-send-ip", subject: clientAddress(request), maxHits: 60, windowSeconds: 900 },
    ]))) return rateLimitedResponse();
  } catch {
    return NextResponse.json({ error: "Envios temporariamente indisponíveis." }, { status: 503 });
  }

  const supabase = getServiceSupabase();
  const { data, error } = await supabase
    .from("whatsapp_outbox")
    .insert({
      phone,
      message,
      kind: "direct",
      status: "pending",
    })
    .select("id,phone,message,kind,status,error,created_at,retry_count")
    .single();

  if (error) return databaseErrorResponse(error);
  return NextResponse.json({ ok: true, item: data });
}

export async function PATCH(request: NextRequest) {
  if (!isSameOriginRequest(request)) return invalidOriginResponse();
  const staff = await requirePanelStaff(request);
  if (!staff) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  if (!hasPanelPermission(staff.member, "bot", "write")) return NextResponse.json({ error: "Acesso negado." }, { status: 403 });

  const parsed = await readBoundedJson<{ id?: unknown }>(request, 2 * 1024);
  if (!parsed.ok) return parsed.response;
  if (typeof parsed.value.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(parsed.value.id)) {
    return NextResponse.json({ error: "Envio inválido." }, { status: 400 });
  }

  const supabase = getServiceSupabase();
  const { data, error } = await supabase
    .from("whatsapp_outbox")
    .update({ status: "pending", retry_count: 0, error: null, processing_at: null, next_attempt_at: new Date().toISOString() })
    .eq("id", parsed.value.id)
    .eq("status", "failed")
    .not("kind", "like", "2fa_%")
    .select("id,status")
    .maybeSingle();

  if (error) return databaseErrorResponse(error);
  if (!data) return NextResponse.json({ error: "Envio não encontrado ou não está em falha." }, { status: 409 });
  return NextResponse.json({ ok: true, item: data }, { headers: { "Cache-Control": "no-store, max-age=0" } });
}
