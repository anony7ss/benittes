import { NextRequest, NextResponse } from "next/server";
import { getServiceSupabase } from "../../../../lib/supabaseAdmin";
import {
  clientAddress,
  enforceRateLimits,
  invalidOriginResponse,
  isSameOriginRequest,
  readBoundedJson,
  rateLimitedResponse,
} from "../../../../lib/security/http";

const NAME_MIN = 2;
const NAME_MAX = 100;
const EMAIL_MAX = 254;
const MESSAGE_MIN = 10;
const MESSAGE_MAX = 1500;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function cleanText(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, maxLen + 1);
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) return invalidOriginResponse();

  try {
    if (!(await enforceRateLimits([
      { scope: "contact-ip", subject: clientAddress(request), maxHits: 5, windowSeconds: 300 },
    ]))) return rateLimitedResponse();

    const parsed = await readBoundedJson<{
      name?: unknown;
      email?: unknown;
      message?: unknown;
      website?: unknown;
    }>(request, 8 * 1024);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Dados inválidos." }, { status: 400 });
    }

    // Honeypot: respond as if accepted without storing the submission.
    if (String(body.website ?? "").trim() !== "") return NextResponse.json({ ok: true });

    const name = cleanText(body.name, NAME_MAX);
    const email = cleanText(body.email, EMAIL_MAX).toLowerCase();
    const message = cleanText(body.message, MESSAGE_MAX);
    if (name.length < NAME_MIN || name.length > NAME_MAX) {
      return NextResponse.json({ error: `Informe seu nome (entre ${NAME_MIN} e ${NAME_MAX} caracteres).` }, { status: 400 });
    }
    if (!email || email.length > EMAIL_MAX || !EMAIL_RE.test(email)) {
      return NextResponse.json({ error: "Informe um e-mail válido." }, { status: 400 });
    }
    if (message.length < MESSAGE_MIN || message.length > MESSAGE_MAX) {
      return NextResponse.json({ error: `A mensagem deve ter entre ${MESSAGE_MIN} e ${MESSAGE_MAX} caracteres.` }, { status: 400 });
    }

    if (!(await enforceRateLimits([
      { scope: "contact-email", subject: email, maxHits: 3, windowSeconds: 900 },
    ]))) return rateLimitedResponse();

    const supabase = getServiceSupabase();
    const { error } = await supabase.from("contact_messages").insert({ name, email, message });
    if (error) return NextResponse.json({ error: "Não foi possível enviar a mensagem agora." }, { status: 503 });

    // Aviso opcional no WhatsApp do responsável (configurável em /painel -> Bot)
    try {
      const [{ data: botCfg }, { data: extrasRow }] = await Promise.all([
        supabase
          .from("whatsapp_bot_session")
          .select("owner_phone, automations_enabled")
          .eq("id", "default")
          .maybeSingle(),
        supabase
          .from("workshop_settings")
          .select("value")
          .eq("key", "bot_extras")
          .maybeSingle(),
      ]);
      const extrasDetails =
        extrasRow?.value && typeof extrasRow.value === "object" && !Array.isArray(extrasRow.value)
          ? ((extrasRow.value as Record<string, unknown>).details as Record<string, unknown> | undefined) ?? {}
          : {};
      const notifyEnabled = extrasDetails.notify_on_site_contact !== false;
      const rawOwner = String(botCfg?.owner_phone || "").replace(/\D/g, "");
      const ownerPhone = rawOwner.length <= 11 && !rawOwner.startsWith("55") && rawOwner.length >= 10
        ? `55${rawOwner}`
        : rawOwner;

      if (botCfg?.automations_enabled !== false && notifyEnabled && /^55\d{10,11}$/.test(ownerPhone)) {
        const template = typeof extrasDetails.site_contact_alert_message === "string" && extrasDetails.site_contact_alert_message.trim()
          ? extrasDetails.site_contact_alert_message.trim()
          : "📩 *Novo contato pelo site*\nNome: {{nome}}\nE-mail: {{email}}\nMensagem: {{mensagem}}";
        const alertText = template
          .replace(/\{\{\s*nome\s*\}\}/gi, name)
          .replace(/\{\{\s*email\s*\}\}/gi, email)
          .replace(/\{\{\s*mensagem\s*\}\}/gi, message.slice(0, 600))
          .replace(/\{\{\s*oficina\s*\}\}/gi, "Benittes Oficina Mecânica")
          .trim();

        await supabase.from("whatsapp_outbox").insert({
          phone: ownerPhone,
          message: alertText,
          kind: "owner_contact",
          status: "pending",
        });
      }
    } catch {
      // Não falha o formulário público caso o alerta falhe
    }

    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Formulário temporariamente indisponível." }, { status: 503 });
  }
}
