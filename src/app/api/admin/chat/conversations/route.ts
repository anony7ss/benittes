import { NextRequest, NextResponse } from "next/server";
import { authorizeChat, brPhoneVariants, canonicalBrPhone, CHAT_NO_STORE, isValidChatPhone, mediaUrlForStoragePath, normalizeChatPhone } from "../../../../../lib/whatsappChat";
import { getServiceSupabase } from "../../../../../lib/supabaseAdmin";

function isGenericSenderName(name: string | null | undefined): boolean {
  const clean = String(name ?? "").trim();
  if (!clean) return true;
  if (/^(?:cliente|contato|usuario|usuário|user|unknown|oficina fechada(?:\s*\(autom[aá]tico\))?|pausa \/ almoço(?:\s*\(autom[aá]tico\))?|mensagem autom[aá]tica|sistema|bot ia|equipe)$/i.test(clean)) return true;
  const digits = clean.replace(/\D/g, "");
  return digits.length >= 8 && clean.replace(/[\d\s+\-().]/g, "").length === 0;
}

function phoneVariants(phone: string) {
  const out = new Set<string>();
  for (const variantDigits of brPhoneVariants(phone)) {
    const local = variantDigits.startsWith("55") ? variantDigits.slice(2) : variantDigits;
    const area = local.slice(0, 2);
    const number = local.slice(2);
    const national = number.length === 9 ? `${number.slice(0, 5)}-${number.slice(5)}` : `${number.slice(0, 4)}-${number.slice(4)}`;
    out.add(variantDigits);
    out.add(local);
    out.add(`+${variantDigits}`);
    if (area && number) {
      out.add(`+55 (${area}) ${national}`);
      out.add(`(${area}) ${national}`);
      out.add(`${area} ${national}`);
    }
  }
  return [...out];
}

function phonesMatch(a: string, b: string): boolean {
  const setA = new Set(brPhoneVariants(a));
  return brPhoneVariants(b).some((d) => setA.has(d));
}

export async function GET(request: NextRequest) {
  const auth = await authorizeChat(request, "read");
  if ("response" in auth) return auth.response;

  const archived = request.nextUrl.searchParams.get("archived") === "1";
  const supabase = getServiceSupabase();
  const after = request.nextUrl.searchParams.get("after");

  if (after) {
    const afterMs = Date.parse(after);
    if (!Number.isFinite(afterMs)) return NextResponse.json({ error: "Cursor de sincronização inválido." }, { status: 400, headers: CHAT_NO_STORE });

    // A pequena sobreposição cobre mensagens gravadas enquanto a consulta
    // anterior respondia. O cliente deduplica por ID antes de alterar unread.
    const overlapFrom = new Date(Math.max(0, afterMs - 2_000)).toISOString();
    const asOf = new Date().toISOString();
    const [{ data: events, error: eventsError }, { data: bot, error: botError }] = await Promise.all([
      supabase.from("whatsapp_messages")
        .select("id,phone,direction,sender_name,body,media_type,media_url,status,created_at")
        .gte("created_at", overlapFrom)
        .lte("created_at", asOf)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .limit(501),
      supabase.from("whatsapp_bot_session")
        .select("status,phone_connected,profile_name,last_heartbeat")
        .eq("id", "default")
        .maybeSingle(),
    ]);

    if (eventsError || botError) {
      return NextResponse.json({ error: "Não foi possível sincronizar as conversas." }, { status: 503, headers: CHAT_NO_STORE });
    }
    if ((events?.length ?? 0) > 500) {
      return NextResponse.json({ resetRequired: true }, { headers: CHAT_NO_STORE });
    }

    const eventPhones = [...new Set((events ?? []).map((row) => normalizeChatPhone(String(row.phone ?? ""))).filter(Boolean))];
    let controlsQuery = supabase.from("whatsapp_chat_control")
      .select("phone,ai_paused,ai_paused_until,is_archived,assigned_to,internal_note,last_read_at,updated_at")
      .lte("updated_at", asOf)
      .order("updated_at", { ascending: true })
      .limit(501);
    controlsQuery = eventPhones.length
      ? controlsQuery.or(`updated_at.gte.${overlapFrom},phone.in.(${eventPhones.join(",")})`)
      : controlsQuery.gte("updated_at", overlapFrom);
    const { data: changedControls, error: controlsError } = await controlsQuery;
    if (controlsError) return NextResponse.json({ error: "Não foi possível sincronizar os controles das conversas." }, { status: 503, headers: CHAT_NO_STORE });
    if ((changedControls?.length ?? 0) > 500) {
      return NextResponse.json({ resetRequired: true }, { headers: CHAT_NO_STORE });
    }

    const controlUpdates = (changedControls ?? []).map((row) => ({
      phone: canonicalBrPhone(String(row.phone ?? "")),
      control: {
        aiPaused: Boolean(row.ai_paused && (!row.ai_paused_until || new Date(String(row.ai_paused_until)).getTime() > Date.now())),
        aiPausedUntil: row.ai_paused_until ? String(row.ai_paused_until) : null,
        archived: Boolean(row.is_archived),
        assignedTo: row.assigned_to ? String(row.assigned_to) : null,
        note: row.internal_note ? String(row.internal_note) : "",
        lastReadAt: row.last_read_at ? String(row.last_read_at) : null,
      },
    })).filter((row) => isValidChatPhone(row.phone));

    const messageEvents = (events ?? []).map((row) => ({
      id: String(row.id),
      phone: canonicalBrPhone(String(row.phone ?? "")),
      direction: String(row.direction),
      senderName: row.sender_name ? String(row.sender_name) : null,
      body: String(row.body ?? ""),
      mediaType: row.media_type ? String(row.media_type) : null,
      mediaUrl: mediaUrlForStoragePath(row.media_url, row.media_type),
      status: String(row.status ?? "received"),
      createdAt: String(row.created_at),
    })).filter((row) => isValidChatPhone(row.phone));

    return NextResponse.json({
      incremental: true,
      cursor: new Date(Date.now() - 2_000).toISOString(),
      events: messageEvents,
      controls: controlUpdates,
      bot: bot ? { status: bot.status, profileName: bot.profile_name, phoneConnected: bot.phone_connected, lastHeartbeat: bot.last_heartbeat } : null,
    }, { headers: CHAT_NO_STORE });
  }

  const { data: messages, error } = await supabase
    .from("whatsapp_messages")
    .select("id,phone,direction,sender_name,body,media_type,media_url,status,created_at")
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(700);

  if (error) return NextResponse.json({ error: "Não foi possível carregar as conversas." }, { status: 500, headers: CHAT_NO_STORE });
  const recent = messages ?? [];
  const rawPhones = [...new Set(recent.map((row) => normalizeChatPhone(String(row.phone ?? ""))).filter((p) => isValidChatPhone(p)))];
  const allPhoneVariants = [...new Set(rawPhones.flatMap(phoneVariants))];
  const [controlResult, clientResult, lidResult, memberResult, botResult] = await Promise.all([
    allPhoneVariants.length
      ? supabase.from("whatsapp_chat_control").select("phone,ai_paused,ai_paused_until,is_archived,assigned_to,internal_note,last_read_at,updated_at").in("phone", allPhoneVariants)
      : Promise.resolve({ data: [], error: null }),
    allPhoneVariants.length
      ? supabase.from("clients").select("id,full_name,phone").in("phone", allPhoneVariants).limit(1000)
      : Promise.resolve({ data: [], error: null }),
    allPhoneVariants.length
      ? supabase.from("whatsapp_lid_mapping").select("phone,name").in("phone", allPhoneVariants).limit(1000)
      : Promise.resolve({ data: [], error: null }),
    supabase.from("panel_members").select("user_id,full_name,email").eq("active", true).order("full_name", { ascending: true }).limit(100),
    supabase.from("whatsapp_bot_session").select("status,phone_connected,profile_name,last_heartbeat").eq("id", "default").maybeSingle(),
  ]);

  if (controlResult.error || clientResult.error || memberResult.error) {
    return NextResponse.json({ error: "Não foi possível carregar os detalhes das conversas." }, { status: 503, headers: CHAT_NO_STORE });
  }
  const controls = controlResult.data ?? [];
  const clients = clientResult.data ?? [];
  const lidMappings = lidResult.data ?? [];
  const members = memberResult.data ?? [];
  const bot = botResult.data;
  const controlMap = new Map<string, (typeof controls)[number]>();
  for (const row of controls) {
    const key = canonicalBrPhone(String(row.phone ?? ""));
    if (!key) continue;
    const prev = controlMap.get(key);
    if (!prev || String(row.updated_at ?? "") > String(prev.updated_at ?? "")) {
      controlMap.set(key, row);
    }
  }
  const lidNameMap = new Map<string, string>();
  for (const row of lidMappings) {
    const key = canonicalBrPhone(String(row.phone ?? ""));
    const name = typeof row.name === "string" ? row.name.trim() : "";
    if (key && !isGenericSenderName(name) && !lidNameMap.has(key)) {
      lidNameMap.set(key, name);
    }
  }
  const conversationMap = new Map<string, {
    phone: string;
    resolvedName: string | null;
    lastMessage: { id: string; direction: string; body: string; mediaType: string | null; mediaUrl: string | null; status: string; createdAt: string; senderName: string | null };
    unread: number;
  }>();

  for (const row of recent) {
    const phone = canonicalBrPhone(String(row.phone ?? ""));
    if (!isValidChatPhone(phone)) continue;
    const control = controlMap.get(phone);
    if (Boolean(control?.is_archived) !== archived) continue;
    let conversation = conversationMap.get(phone);
    if (!conversation) {
      conversation = {
        phone,
        resolvedName: null,
        lastMessage: {
          id: String(row.id),
          direction: String(row.direction),
          body: String(row.body ?? ""),
          mediaType: row.media_type ? String(row.media_type) : null,
          mediaUrl: mediaUrlForStoragePath(row.media_url, row.media_type),
          status: String(row.status ?? "received"),
          createdAt: String(row.created_at),
          senderName: row.sender_name ? String(row.sender_name) : null,
        },
        unread: 0,
      };
      conversationMap.set(phone, conversation);
    }
    if (!conversation.resolvedName && row.direction === "incoming" && !isGenericSenderName(row.sender_name)) {
      conversation.resolvedName = String(row.sender_name).trim();
    }
    if (row.direction === "incoming" && (!control?.last_read_at || new Date(String(row.created_at)).getTime() > new Date(String(control.last_read_at)).getTime())) {
      conversation.unread += 1;
    }
  }

  const vehicleResult = conversationMap.size
    ? await supabase
        .from("vehicles")
        .select("id,client_id,customer_name,license_plate,make,model,model_year,status")
        .order("updated_at", { ascending: false })
        .limit(500)
    : { data: [] };
  if ("error" in vehicleResult && vehicleResult.error) {
    return NextResponse.json({ error: "Não foi possível carregar os veículos dos clientes." }, { status: 503, headers: CHAT_NO_STORE });
  }
  const vehicles = (vehicleResult.data ?? []).filter(
    (vehicle) => !["archived", "arquivado", "inativo", "inactive"].includes(String(vehicle.status ?? "").toLowerCase()),
  );
  const vehicleByClientId = new Map<string, typeof vehicles>();
  const vehicleByCustomerName = new Map<string, typeof vehicles>();
  for (const vehicle of vehicles) {
    const clientId = String(vehicle.client_id ?? "").trim();
    if (clientId) {
      vehicleByClientId.set(clientId, [...(vehicleByClientId.get(clientId) ?? []), vehicle]);
    }
    const customerKey = String(vehicle.customer_name ?? "").trim().toLowerCase();
    if (customerKey && !isGenericSenderName(customerKey)) {
      vehicleByCustomerName.set(customerKey, [...(vehicleByCustomerName.get(customerKey) ?? []), vehicle]);
    }
  }

  const conversations = [...conversationMap.values()].map((conversation) => {
    const control = controlMap.get(conversation.phone);
    const matchingClients = clients.filter((row) => phonesMatch(conversation.phone, String(row.phone ?? "")));
    const client = matchingClients[0] ?? null;
    const resolvedName =
      (client?.full_name && !isGenericSenderName(client.full_name) ? String(client.full_name).trim() : null) ||
      conversation.resolvedName ||
      lidNameMap.get(conversation.phone) ||
      null;
    const matchedVehiclesMap = new Map<string, (typeof vehicles)[number]>();
    for (const c of matchingClients) {
      for (const v of vehicleByClientId.get(String(c.id)) ?? []) {
        matchedVehiclesMap.set(String(v.id), v);
      }
      const cNameKey = String(c.full_name ?? "").trim().toLowerCase();
      if (cNameKey && !isGenericSenderName(cNameKey)) {
        for (const v of vehicleByCustomerName.get(cNameKey) ?? []) {
          if (!v.client_id || String(v.client_id) === String(c.id)) {
            matchedVehiclesMap.set(String(v.id), v);
          }
        }
      }
    }
    const resolvedNameKey = (resolvedName ?? "").trim().toLowerCase();
    if (resolvedNameKey && !isGenericSenderName(resolvedNameKey)) {
      for (const v of vehicleByCustomerName.get(resolvedNameKey) ?? []) {
        if (!v.client_id || matchingClients.some((c) => String(c.id) === String(v.client_id))) {
          matchedVehiclesMap.set(String(v.id), v);
        }
      }
    }
    const mappedVehicles = [...matchedVehiclesMap.values()].map((vehicle) => ({
      id: String(vehicle.id),
      plate: String(vehicle.license_plate ?? ""),
      make: vehicle.make ? String(vehicle.make) : null,
      model: String(vehicle.model ?? ""),
      year: vehicle.model_year ? Number(vehicle.model_year) : null,
    }));
    return {
      ...conversation,
      resolvedName,
      client: client ? {
        id: String(client.id),
        name: String(client.full_name ?? ""),
        vehicles: mappedVehicles,
      } : null,
      control: {
        aiPaused: Boolean(control?.ai_paused && (!control.ai_paused_until || new Date(String(control.ai_paused_until)).getTime() > Date.now())),
        aiPausedUntil: control?.ai_paused_until ? String(control.ai_paused_until) : null,
        archived: Boolean(control?.is_archived),
        assignedTo: control?.assigned_to ? String(control.assigned_to) : null,
        note: control?.internal_note ? String(control.internal_note) : "",
        lastReadAt: control?.last_read_at ? String(control.last_read_at) : null,
      },
    };
  });

  return NextResponse.json({
    conversations,
    members,
    bot: bot ? { status: bot.status, profileName: bot.profile_name, phoneConnected: bot.phone_connected, lastHeartbeat: bot.last_heartbeat } : null,
    syncCursor: new Date(Date.now() - 2_000).toISOString(),
    syncMessageIds: recent.map((row) => String(row.id)),
  }, { headers: CHAT_NO_STORE });
}
