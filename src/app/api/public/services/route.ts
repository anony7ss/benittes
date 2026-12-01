import { NextResponse } from "next/server";
import { getServiceSupabase } from "@/lib/supabaseAdmin";
import { REDIS_KEYS, redisCacheGetJson, redisCacheSetJson } from "@/lib/redis";

const headers = { "Cache-Control": "no-store, max-age=0" };

export async function GET() {
  try {
    const cached = await redisCacheGetJson<Array<{ id: string; name: string }>>(REDIS_KEYS.publicServices);
    if (cached) {
      return NextResponse.json({ services: cached }, { headers });
    }

    const { data, error } = await getServiceSupabase()
      .from("services")
      .select("id,name")
      .eq("active", true)
      .order("name", { ascending: true })
      .limit(1000)
      .abortSignal(AbortSignal.timeout(10_000));

    if (error) throw error;

    const services = data ?? [];
    await redisCacheSetJson(REDIS_KEYS.publicServices, services, 300);
    return NextResponse.json({ services }, { headers });
  } catch {
    return NextResponse.json(
      { error: "Não foi possível carregar os serviços. Tente novamente." },
      { status: 503, headers },
    );
  }
}
