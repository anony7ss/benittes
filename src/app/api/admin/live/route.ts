import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { hasPanelPermission, requirePanelStaff, getServiceSupabase } from "../../../../lib/supabaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const LIVE_RESOURCES = {
  quotes: { module: "quotes", table: "quotes" },
  "work-orders": { module: "work-orders", table: "work_orders" },
} as const;

const STREAM_MAX_MS = 50_000;

export async function GET(request: NextRequest) {
  const resource = request.nextUrl.searchParams.get("resource") as keyof typeof LIVE_RESOURCES | null;
  const target = resource ? LIVE_RESOURCES[resource] : null;
  if (!target) return Response.json({ error: "Recurso inválido." }, { status: 400 });

  const staff = await requirePanelStaff(request);
  if (!staff) return Response.json({ error: "Não autorizado." }, { status: 401 });
  if (!hasPanelPermission(staff.member, target.module, "read")) {
    return Response.json({ error: "Acesso negado." }, { status: 403 });
  }

  let service;
  try {
    service = getServiceSupabase();
  } catch {
    return Response.json({ error: "Atualização em tempo real indisponível." }, { status: 503 });
  }

  const encoder = new TextEncoder();
  let cancelStream = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const send = (event: string, payload: Record<string, unknown> = {}) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`));
        } catch {
          cleanup();
        }
      };
      const heartbeat = setInterval(() => {
        if (!closed) {
          try { controller.enqueue(encoder.encode(": keep-alive\n\n")); } catch { cleanup(); }
        }
      }, 15_000);
      const channel = service
        .channel(`admin-live-${target.module}-${randomUUID()}`)
        .on("postgres_changes", { event: "*", schema: "public", table: target.table }, () => {
          send("change", { resource: target.module });
        });
      const maxTimer = setTimeout(() => {
        send("reconnect");
        cleanup();
      }, STREAM_MAX_MS);
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        clearTimeout(maxTimer);
        request.signal.removeEventListener("abort", cleanup);
        void service.removeChannel(channel).catch(() => {});
        try { controller.close(); } catch {}
      };
      cancelStream = cleanup;

      request.signal.addEventListener("abort", cleanup, { once: true });
      channel.subscribe((status) => {
        if (status === "SUBSCRIBED") send("ready");
        else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          send("unavailable");
        }
      });
    },
    cancel() { cancelStream(); },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
