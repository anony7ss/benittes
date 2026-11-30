import { NextResponse } from "next/server";
import { getServiceSupabase } from "@/lib/supabaseAdmin";

const headers = { "Cache-Control": "no-store, max-age=0" };

export async function GET() {
  try {
    const { data, error } = await getServiceSupabase()
      .from("services")
      .select("id,name")
      .eq("active", true)
      .order("name", { ascending: true })
      .limit(1000)
      .abortSignal(AbortSignal.timeout(10_000));

    if (error) throw error;

    return NextResponse.json({ services: data ?? [] }, { headers });
  } catch {
    return NextResponse.json(
      { error: "Não foi possível carregar os serviços. Tente novamente." },
      { status: 503, headers },
    );
  }
}
