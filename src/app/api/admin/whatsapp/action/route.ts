import { NextRequest, NextResponse } from "next/server";
import { getServiceSupabase, hasPanelPermission, normalizeBrPhone, requirePanelStaff } from "../../../../../lib/supabaseAdmin";
import { clientAddress, databaseErrorResponse, enforceRateLimits, invalidOriginResponse, isSameOriginRequest, readBoundedJson, rateLimitedResponse } from "../../../../../lib/security/http";
import { invalidateDomainCaches } from "../../../../../lib/redis";

const HEARTBEAT_STALE_MS = 90_000;

function isBotHeartbeatFresh(lastHeartbeat: unknown): boolean {
  if (typeof lastHeartbeat !== "string" || !lastHeartbeat.trim()) return false;
  const ts = new Date(lastHeartbeat).getTime();
  return Number.isFinite(ts) && Date.now() - ts <= HEARTBEAT_STALE_MS;
}

export async function GET(request: NextRequest) {
  const staff = await requirePanelStaff(request);
  if (!staff) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });

  if (!hasPanelPermission(staff.member, "bot", "read")) return NextResponse.json({ error: "Acesso negado." }, { status: 403 });
  const supabase = getServiceSupabase();

  const [{ data, error }, { data: extrasRow }] = await Promise.all([
    supabase
      .from("whatsapp_bot_session")
      .select("*")
      .eq("id", "default")
      .maybeSingle(),
    supabase
      .from("workshop_settings")
      .select("value")
      .eq("key", "bot_extras")
      .maybeSingle(),
  ]);

  if (error) {
    return databaseErrorResponse(error);
  }

  const extrasDetails =
    extrasRow?.value && typeof extrasRow.value === "object" && !Array.isArray(extrasRow.value)
      ? ((extrasRow.value as Record<string, unknown>).details as Record<string, unknown> | undefined) ?? {}
      : {};

  const isOnline = isBotHeartbeatFresh(data?.last_heartbeat);

  return NextResponse.json({
    session: data
      ? {
          id: data.id,
          is_online: isOnline,
          status: data.bot_enabled === false ? "stopped" : isOnline ? data.status : "disconnected",
          qr_code: isOnline ? data.qr_code : null,
          bot_enabled: data.bot_enabled !== false,
          qr_requested: data.qr_requested === true,
          phone_connected: data.phone_connected,
          profile_name: data.profile_name,
          ai_enabled: data.ai_enabled,
          auto_send_quotes: data.auto_send_quotes,
          automations_enabled: data.automations_enabled,
          notify_on_human_transfer: data.notify_on_human_transfer,
          notify_on_quote_response: data.notify_on_quote_response,
          notify_on_appointment: data.notify_on_appointment,
          appointment_reminders_enabled: data.appointment_reminders_enabled,
          appointment_reminder_minutes: data.appointment_reminder_minutes,
          appointment_reminder_message: data.appointment_reminder_message,
          service_followups_enabled: data.service_followups_enabled,
          service_followup_days: data.service_followup_days,
          service_followup_message: data.service_followup_message,
          owner_human_alert_message: data.owner_human_alert_message,
          owner_appointment_alert_message: data.owner_appointment_alert_message,
          closed_auto_reply_enabled: data.closed_auto_reply_enabled,
          closed_auto_reply_message: data.closed_auto_reply_message,
          owner_phone: data.owner_phone,
          ai_model: data.ai_model,
          audio_mode: data.audio_mode,
          audio_voice: data.audio_voice,
          ai_paused_phones: data.ai_paused_phones ?? [],
          human_reply_pause_minutes: data.human_reply_pause_minutes ?? 30,
          notify_on_site_contact: extrasDetails.notify_on_site_contact !== false,
          site_contact_alert_message: typeof extrasDetails.site_contact_alert_message === "string" ? extrasDetails.site_contact_alert_message : "",
          message_debounce_enabled: extrasDetails.message_debounce_enabled !== false,
          message_debounce_ms: typeof extrasDetails.message_debounce_ms === "number" ? extrasDetails.message_debounce_ms : 1500,
          commercial_info_enabled: extrasDetails.commercial_info_enabled !== false,
          commercial_info: typeof extrasDetails.commercial_info === "string" ? extrasDetails.commercial_info : "",
        }
      : null,
  }, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) return invalidOriginResponse();
  const staff = await requirePanelStaff(request);
  if (!staff) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  if (!hasPanelPermission(staff.member, "bot", "write")) {
    return NextResponse.json({ error: "Apenas administradores podem alterar o bot." }, { status: 403 });
  }

  let allowed = false;
  try {
    allowed = await enforceRateLimits([
      { scope: "whatsapp-action-user", subject: staff.user.id, maxHits: 40, windowSeconds: 900 },
      { scope: "whatsapp-action-ip", subject: clientAddress(request), maxHits: 80, windowSeconds: 900 },
    ]);
  } catch {
    return NextResponse.json({ error: "Ações do bot temporariamente indisponíveis." }, { status: 503 });
  }
  if (!allowed) return rateLimitedResponse();

  const parsed = await readBoundedJson<Record<string, unknown>>(request, 24 * 1024);
  if (!parsed.ok) return parsed.response;
  const body = parsed.value;
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Dados inválidos." }, { status: 400 });
  const action = String(body.action || "");
  const supabase = getServiceSupabase();

  if (["start_bot", "stop_bot", "generate_qr"].includes(action)) {
    const { data: current, error: currentError } = await supabase
      .from("whatsapp_bot_session")
      .select("last_heartbeat, status, bot_enabled, qr_requested, phone_connected")
      .eq("id", "default")
      .maybeSingle();
    if (currentError) return databaseErrorResponse(currentError);
    const isOnline = isBotHeartbeatFresh(current?.last_heartbeat);
    if (action === "start_bot" && isOnline && current?.status === "connected" && current?.bot_enabled !== false) {
      return NextResponse.json({ ok: true, action, alreadyRunning: true, queued: false });
    }
    if (action === "stop_bot" && current?.bot_enabled === false && current?.status === "stopped") {
      return NextResponse.json({ ok: true, action, alreadyStopped: true, queued: !isOnline });
    }
    if (action === "generate_qr" && isOnline && current?.status === "connected") {
      return NextResponse.json({ error: "A conta já está conectada; não é necessário gerar QR Code." }, { status: 409 });
    }
    if (action === "generate_qr" && current?.phone_connected) {
      return NextResponse.json({ error: "Esta conta já está vinculada. Use “Ligar bot” ou “Reiniciar” para reconectar sem gerar outro QR." }, { status: 409 });
    }

    const patch = action === "stop_bot"
      ? { bot_enabled: false, qr_requested: false, status: "stopped", qr_code: null }
      : action === "generate_qr"
        ? { bot_enabled: true, qr_requested: true, status: "connecting", qr_code: null }
        : { bot_enabled: true, qr_requested: false, status: "connecting", qr_code: null };
    const { error } = await supabase
      .from("whatsapp_bot_session")
      .upsert(
        {
          id: "default",
          ...patch,
          action_requested: action,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "id" },
      );
    if (error) return databaseErrorResponse(error);
    return NextResponse.json({ ok: true, action, queued: !isOnline });
  }

  if (action === "disconnect" || action === "restart" || action === "clear_session") {
    const { data: current } = await supabase
      .from("whatsapp_bot_session")
      .select("last_heartbeat, status, bot_enabled")
      .eq("id", "default")
      .maybeSingle();

    const isOnline = isBotHeartbeatFresh(current?.last_heartbeat);
    if (!isOnline) {
      if (action === "disconnect" || action === "clear_session") {
        await supabase
          .from("whatsapp_bot_session")
          .upsert(
            {
              id: "default",
              status: "disconnected",
              qr_code: null,
              action_requested: null,
              updated_at: new Date().toISOString(),
            },
            { onConflict: "id" },
          );
      }
      return NextResponse.json(
        {
          error:
            "O bot está offline (sem sinal recente). Inicie o processo do bot antes de enviar comandos.",
        },
        { status: 409 },
      );
    }

    const { error } = await supabase
      .from("whatsapp_bot_session")
      .upsert(
        {
          id: "default",
          action_requested: action,
          ...(action === "disconnect" || action === "clear_session" ? { qr_requested: false } : {}),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "id" },
      );
    if (error) return databaseErrorResponse(error);
    return NextResponse.json({ ok: true, action });
  }

  if (action === "toggle_ai") {
    if (typeof body.ai_enabled !== "boolean") return NextResponse.json({ error: "Valor inválido para IA." }, { status: 400 });
    const enabled = body.ai_enabled;
    const { data, error } = await supabase
      .from("whatsapp_bot_session")
      .upsert(
        {
          id: "default",
          ai_enabled: enabled,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "id" },
      )
      .select("*")
      .single();
    if (error) return databaseErrorResponse(error);
    return NextResponse.json({ ok: true, session: data });
  }

  if (action === "update_settings") {
    const patch: Record<string, unknown> = {
      id: "default",
      updated_at: new Date().toISOString(),
    };
    if (typeof body.ai_enabled === "boolean") patch.ai_enabled = body.ai_enabled;
    if (typeof body.auto_send_quotes === "boolean") patch.auto_send_quotes = body.auto_send_quotes;
    if (typeof body.automations_enabled === "boolean") patch.automations_enabled = body.automations_enabled;
    if (typeof body.notify_on_human_transfer === "boolean") {
      patch.notify_on_human_transfer = body.notify_on_human_transfer;
    }
    if (typeof body.notify_on_quote_response === "boolean") patch.notify_on_quote_response = body.notify_on_quote_response;
    if (typeof body.notify_on_appointment === "boolean") patch.notify_on_appointment = body.notify_on_appointment;
    if (typeof body.appointment_reminders_enabled === "boolean") patch.appointment_reminders_enabled = body.appointment_reminders_enabled;
    if (typeof body.service_followups_enabled === "boolean") patch.service_followups_enabled = body.service_followups_enabled;
    for (const [field, min, max] of [
      ["appointment_reminder_minutes", 15, 10080],
      ["service_followup_days", 1, 3650],
    ] as const) {
      if (body[field] === undefined) continue;
      const value = body[field];
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        return NextResponse.json({ error: "Intervalo de lembrete inválido." }, { status: 400 });
      }
      patch[field] = value;
    }
    for (const field of [
      "appointment_reminder_message",
      "service_followup_message",
      "owner_human_alert_message",
      "owner_appointment_alert_message",
    ]) {
      if (body[field] === undefined) continue;
      if (typeof body[field] !== "string" || body[field].length > 1500) {
        return NextResponse.json({ error: "Um dos modelos de mensagem excede 1.500 caracteres." }, { status: 400 });
      }
      patch[field] = body[field].trim();
    }
    if (typeof body.closed_auto_reply_enabled === "boolean") {
      patch.closed_auto_reply_enabled = body.closed_auto_reply_enabled;
    }
    if (typeof body.closed_auto_reply_message === "string") {
      if (body.closed_auto_reply_message.length > 1000) return NextResponse.json({ error: "A mensagem automática excede o limite." }, { status: 400 });
      patch.closed_auto_reply_message = body.closed_auto_reply_message.trim() || null;
    }
    if (typeof body.owner_phone === "string") {
      const ownerPhone = normalizeBrPhone(body.owner_phone);
      if (ownerPhone && !/^55\d{10,11}$/.test(ownerPhone)) return NextResponse.json({ error: "Telefone inválido." }, { status: 400 });
      patch.owner_phone = ownerPhone || null;
    }
    if (typeof body.ai_model === "string") {
      if (body.ai_model.length > 100) return NextResponse.json({ error: "Modelo inválido." }, { status: 400 });
      patch.ai_model = body.ai_model.trim() || null;
    }
    if (
      typeof body.audio_mode === "string" &&
      ["direct_request", "mirror", "always", "disabled"].includes(body.audio_mode)
    ) {
      patch.audio_mode = body.audio_mode;
    }
    if (typeof body.audio_voice === "string") {
      if (body.audio_voice.length > 100) return NextResponse.json({ error: "Voz inválida." }, { status: 400 });
      patch.audio_voice = body.audio_voice.trim() || "pt-BR-FranciscaNeural";
    }
    if (Array.isArray(body.ai_paused_phones)) {
      if (body.ai_paused_phones.length > 200 || body.ai_paused_phones.some((phone) => typeof phone !== "string")) {
        return NextResponse.json({ error: "Lista de números inválida." }, { status: 400 });
      }
      const phones = [...new Set(body.ai_paused_phones.map((phone) => String(phone).replace(/\D/g, "")).filter(Boolean))];
      if (phones.some((phone) => !/^\d{10,15}$/.test(phone))) {
        return NextResponse.json({ error: "Use números com DDD e código do país." }, { status: 400 });
      }
      patch.ai_paused_phones = phones;
    }
    if (typeof body.human_reply_pause_minutes === "number") {
      if (![0, 15, 30, 60, 120, 240, 480, 1440].includes(body.human_reply_pause_minutes)) {
        return NextResponse.json({ error: "Duração de pausa inválida." }, { status: 400 });
      }
      patch.human_reply_pause_minutes = body.human_reply_pause_minutes;
    }

    const { data, error } = await supabase
      .from("whatsapp_bot_session")
      .upsert(patch, { onConflict: "id" })
      .select("*")
      .single();
    if (error) return databaseErrorResponse(error);

    const hasExtras =
      "notify_on_site_contact" in body ||
      "site_contact_alert_message" in body ||
      "message_debounce_enabled" in body ||
      "message_debounce_ms" in body ||
      "commercial_info_enabled" in body ||
      "commercial_info" in body;

    let savedExtras: Record<string, unknown> = {};
    if (hasExtras) {
      const { data: currentExtrasRow } = await supabase
        .from("workshop_settings")
        .select("value")
        .eq("key", "bot_extras")
        .maybeSingle();
      const prev =
        currentExtrasRow?.value && typeof currentExtrasRow.value === "object" && !Array.isArray(currentExtrasRow.value)
          ? ((currentExtrasRow.value as Record<string, unknown>).details as Record<string, unknown> | undefined) ?? {}
          : {};
      savedExtras = { ...prev };

      if (typeof body.notify_on_site_contact === "boolean") {
        savedExtras.notify_on_site_contact = body.notify_on_site_contact;
      }
      if (typeof body.site_contact_alert_message === "string") {
        if (body.site_contact_alert_message.length > 1000) {
          return NextResponse.json({ error: "A mensagem de alerta de contato excede o limite." }, { status: 400 });
        }
        savedExtras.site_contact_alert_message = body.site_contact_alert_message.trim();
      }
      if (typeof body.message_debounce_enabled === "boolean") {
        savedExtras.message_debounce_enabled = body.message_debounce_enabled;
      }
      if (typeof body.message_debounce_ms === "number") {
        if (![0, 1000, 1500, 2000, 3000].includes(body.message_debounce_ms)) {
          return NextResponse.json({ error: "Tempo de agrupamento inválido." }, { status: 400 });
        }
        savedExtras.message_debounce_ms = body.message_debounce_ms;
      }
      if (typeof body.commercial_info_enabled === "boolean") {
        savedExtras.commercial_info_enabled = body.commercial_info_enabled;
      }
      if (typeof body.commercial_info === "string") {
        if (body.commercial_info.length > 2000) {
          return NextResponse.json({ error: "As informações comerciais excedem o limite." }, { status: 400 });
        }
        savedExtras.commercial_info = body.commercial_info.trim();
      }

      const { error: extrasError } = await supabase
        .from("workshop_settings")
        .upsert(
          {
            key: "bot_extras",
            value: { details: savedExtras },
            updated_at: new Date().toISOString(),
          },
          { onConflict: "key" },
        );
      if (extrasError) return databaseErrorResponse(extrasError);
      await invalidateDomainCaches("settings");
    }

    return NextResponse.json({ ok: true, session: { ...data, ...savedExtras } });
  }

  return NextResponse.json({ error: "Ação inválida." }, { status: 400 });
}
