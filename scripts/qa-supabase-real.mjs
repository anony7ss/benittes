import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import config from "../bot-whatsapp/src/config.js";

if (process.env.QA_ALLOW_REAL_DB !== "1") {
  throw new Error("Defina QA_ALLOW_REAL_DB=1 para liberar os testes controlados no banco real.");
}
if (!config.supabaseUrl || !config.supabaseServiceRoleKey || /127\.0\.0\.1|localhost/i.test(config.supabaseUrl)) {
  throw new Error("A configuração do Supabase real está ausente ou aponta para localhost.");
}

const supabase = createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const marker = `codex-qa-${randomUUID()}`;
let createdServiceId = null;

try {
  const tables = ["work_orders", "sales", "finance_entries", "inventory_items"];
  const counts = await Promise.all(tables.map(async (table) => {
    const { count, error } = await supabase.from(table).select("id", { count: "exact", head: true });
    if (error) throw new Error(`Leitura de ${table} falhou: ${error.message}`);
    const { data, error: pageError } = await supabase.from(table).select("id").order("id", { ascending: true }).range(0, 99);
    if (pageError) throw new Error(`Leitura paginada de ${table} falhou: ${pageError.message}`);
    assert.ok((data || []).length <= 100, `página de ${table} não respeitou o limite`);
    return { table, count: count ?? 0, firstPage: (data || []).length };
  }));

  const created = await supabase.from("services").insert({
    name: `QA ${marker}`,
    category: "QA temporário",
    description: `Registro temporário de teste ${marker}`,
    base_price: 1,
    active: true,
    details: { qa_only: true, qa_marker: marker },
  }).select("id,name,base_price,details").single();
  if (created.error) throw new Error(`Criação de registro de teste falhou: ${created.error.message}`);
  createdServiceId = created.data.id;
  assert.equal(created.data.details?.qa_marker, marker, "marcador de QA gravado");

  const changed = await supabase.from("services").update({
    name: `QA editado ${marker}`,
    base_price: 12.34,
    details: { qa_only: true, qa_marker: marker, edited: true },
  }).eq("id", createdServiceId).select("id,name,base_price,details").single();
  if (changed.error) throw new Error(`Edição do registro de teste falhou: ${changed.error.message}`);
  assert.equal(changed.data.name, `QA editado ${marker}`);
  assert.equal(Number(changed.data.base_price), 12.34);
  assert.equal(changed.data.details?.edited, true);

  const removed = await supabase.from("services").delete().eq("id", createdServiceId).select("id").single();
  if (removed.error) throw new Error(`Exclusão do registro de teste falhou: ${removed.error.message}`);
  assert.equal(removed.data.id, createdServiceId);
  createdServiceId = null;

  const afterDelete = await supabase.from("services").select("id").eq("id", removed.data.id).maybeSingle();
  if (afterDelete.error) throw new Error(`Verificação pós-exclusão falhou: ${afterDelete.error.message}`);
  assert.equal(afterDelete.data, null, "registro temporário removido do banco");

  console.log(JSON.stringify({
    result: "passed",
    project: new URL(config.supabaseUrl).hostname,
    reads: counts,
    serviceCrud: "created, updated, deleted, and verified absent",
    cleanup: "complete",
  }, null, 2));
} finally {
  if (createdServiceId) {
    const { error } = await supabase.from("services").delete().eq("id", createdServiceId);
    if (error) console.error(`Falha na limpeza do registro ${createdServiceId}: ${error.message}`);
  }
}
