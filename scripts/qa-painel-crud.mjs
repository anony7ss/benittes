import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({
  headless: true,
  ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}),
});
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const records = [];
const mutations = [];
const runtimeErrors = [];
const conversationPolls = [];
const initialChatTime = Date.now();
const samplePhone = "5551999990000";
const sampleConversation = {
  phone: samplePhone,
  unread: 2,
  lastMessage: {
    id: "qa-chat-initial",
    phone: samplePhone,
    direction: "incoming",
    senderName: "Cliente QA",
    body: "Mensagem anterior",
    mediaType: null,
    mediaUrl: null,
    status: "received",
    createdAt: new Date(initialChatTime - 10_000).toISOString(),
  },
  client: { id: "qa-client", name: "Cliente QA", vehicles: [] },
  control: { aiPaused: false, aiPausedUntil: null, archived: false, assignedTo: null, note: "", lastReadAt: new Date(initialChatTime - 3_600_000).toISOString() },
};
const session = {
  session: { user: { id: "qa-user", email: "qa@example.invalid" } },
  member: {
    user_id: "qa-user",
    email: "qa@example.invalid",
    full_name: "QA local",
    role: "owner",
    active: true,
    created_at: new Date(0).toISOString(),
  },
  avatar: null,
};
page.on("pageerror", (error) => runtimeErrors.push(`${page.url()}: ${error.message}`));

await page.route("**/api/admin/**", async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  const method = request.method();
  const json = (body, status = 200) => route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(body),
  });

  if (url.pathname.endsWith("/session")) return json(session);
  if (url.pathname.endsWith("/chat/conversations")) {
    const after = url.searchParams.get("after");
    if (!after) return json({
      conversations: [{ ...sampleConversation, unread: conversationPolls.length >= 3 ? 0 : sampleConversation.unread }],
      members: [],
      bot: { status: "connected", profileName: "QA", phoneConnected: samplePhone, lastHeartbeat: new Date().toISOString() },
      syncCursor: new Date(initialChatTime - 2_000).toISOString(),
      syncMessageIds: [sampleConversation.lastMessage.id],
    });
    conversationPolls.push(after);
    if (conversationPolls.length === 3) return json({ resetRequired: true });
    const eventTime = new Date(initialChatTime + 1_000).toISOString();
    const nextMessage = {
      id: "qa-chat-new",
      phone: samplePhone,
      direction: "incoming",
      senderName: "Cliente QA",
      body: "Nova mensagem sincronizada",
      mediaType: null,
      mediaUrl: null,
      status: "received",
      createdAt: eventTime,
    };
    const hasRead = conversationPolls.length >= 2;
    return json({
      incremental: true,
      cursor: new Date(Date.now() - 2_000).toISOString(),
      events: [nextMessage],
      controls: [{
        phone: samplePhone,
        control: {
          ...sampleConversation.control,
          lastReadAt: hasRead ? new Date(initialChatTime + 2_000).toISOString() : sampleConversation.control.lastReadAt,
        },
      }],
      bot: { status: "connected", profileName: "QA", phoneConnected: samplePhone, lastHeartbeat: new Date().toISOString() },
    });
  }
  if (url.pathname.endsWith("/dashboard")) return json({
    messages: [], appointments: [], inventory: [], finance: [], workOrders: [], workOrdersForRevenue: [], openWorkOrdersForReceivables: [], sales: [], openSalesForReceivables: [],
    counts: { todayAppointments: 0, activeWorkOrders: 0, waitingWorkOrders: 0 },
  });
  if (url.pathname.endsWith("/services")) {
    if (method === "GET") return json({ data: [...records] });
    if (method === "POST") {
      const body = request.postDataJSON();
      const now = new Date().toISOString();
      const created = {
        id: `qa-service-${records.length + 1}`,
        ...body,
        module: "services",
        created_at: now,
        updated_at: now,
      };
      records.unshift(created);
      mutations.push({ method, id: created.id, title: created.title });
      return json({ data: [created] }, 201);
    }
    if (method === "PATCH") {
      const id = url.searchParams.get("id");
      const index = records.findIndex((record) => record.id === id);
      if (index < 0) return json({ error: "Registro QA não encontrado" }, 404);
      records[index] = { ...records[index], ...request.postDataJSON(), updated_at: new Date().toISOString() };
      mutations.push({ method, id, title: records[index].title });
      return json({ data: [records[index]] });
    }
    if (method === "DELETE") {
      const id = url.searchParams.get("id");
      const index = records.findIndex((record) => record.id === id);
      if (index < 0) return json({ error: "Registro QA não encontrado" }, 404);
      records.splice(index, 1);
      mutations.push({ method, id });
      return json({ ok: true });
    }
  }
  if (url.pathname.endsWith("/settings")) return json({ data: [] });
  if (method === "GET") return json({ data: [] });
  return json({ ok: true, data: [] });
});

try {
  await page.goto(process.env.QA_PANEL_URL || "http://127.0.0.1:4321/painel/servicos", { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Serviços" }).waitFor();
  await page.getByRole("button", { name: /Novo serviço/ }).click();
  await page.getByPlaceholder("Ex: Revisão completa de freios").fill("Serviço de teste QA");
  await page.locator("label.admin-service-pricing-option")
    .filter({ has: page.locator('input[name="service-pricing-mode"][value="fixed"]') })
    .click();
  await page.getByRole("button", { name: "Cadastrar serviço" }).click();
  await page.getByText("Informe um preço fixo maior que zero ou escolha outro modelo de cobrança.").waitFor();
  assert.equal(records.length, 0, "validação bloqueia preço fixo inválido");
  await page.getByLabel("Valor base (R$)").fill("250");
  await page.getByRole("button", { name: "Cadastrar serviço" }).click();
  await page.getByText("Serviço de teste QA", { exact: true }).waitFor();
  assert.equal(records.length, 1, "criação persistida no backend em memória");

  await page.getByRole("button", { name: "Ações do serviço Serviço de teste QA" }).click();
  await page.getByRole("menuitem", { name: "Desativar serviço" }).click();
  await page.getByText("Inativo", { exact: true }).waitFor();
  assert.equal(records[0].status, "cancelado", "desativação atualiza o status");
  await page.getByRole("button", { name: "Ações do serviço Serviço de teste QA" }).click();
  await page.getByRole("menuitem", { name: "Ativar serviço" }).click();
  await page.getByText("Ativo", { exact: true }).waitFor();
  assert.equal(records[0].status, "concluido", "reativação atualiza o status");

  await page.getByRole("button", { name: "Ações do serviço Serviço de teste QA" }).click();
  await page.getByRole("menuitem", { name: "Editar serviço" }).click();
  await page.getByPlaceholder("Ex: Revisão completa de freios").fill("Serviço QA editado");
  await page.getByRole("button", { name: "Salvar serviço" }).click();
  await page.getByText("Serviço QA editado", { exact: true }).waitFor();
  assert.equal(records[0].title, "Serviço QA editado", "edição refletida no backend em memória");

  await page.getByRole("button", { name: "Ações do serviço Serviço QA editado" }).click();
  await page.getByRole("menuitem", { name: "Remover serviço" }).click();
  await page.getByRole("button", { name: "Excluir" }).click();
  await page.getByText("Serviço QA editado", { exact: true }).waitFor({ state: "detached" });
  assert.equal(records.length, 0, "exclusão refletida no backend em memória");
  assert.deepEqual(mutations.map(({ method }) => method), ["POST", "PATCH", "PATCH", "PATCH", "DELETE"]);

  await page.goto(new URL("/painel/chat/", process.env.QA_PANEL_URL || "http://127.0.0.1:4321").toString(), { waitUntil: "domcontentloaded" });
  await page.getByText("Mensagem anterior", { exact: true }).waitFor();
  await page.getByText("Nova mensagem sincronizada", { exact: true }).waitFor({ timeout: 8_000 });
  await page.locator(".wa-unread-count").filter({ hasText: "3" }).waitFor();
  await page.waitForFunction(() => document.querySelector(".wa-unread-count") === null, null, { timeout: 8_000 });
  await new Promise((resolve) => setTimeout(resolve, 4_800));
  assert.ok(conversationPolls.length >= 3, "o cliente continua consultando o endpoint incremental");
  assert.equal(await page.locator(".wa-unread-count").count(), 0, "evento sobreposto não restaura contagem após a leitura");

  const sections = [
    "", "agenda", "ordens-de-servico", "orcamentos", "inspecoes", "clientes", "veiculos",
    "servicos", "precos", "estoque", "chat", "contatos", "financeiro", "vendas",
    "relatorios", "ponto", "bot", "galeria", "conta", "configuracoes", "novidades",
  ];
  for (const section of sections) {
    const path = section ? `/painel/${section}/` : "/painel/";
    await page.goto(new URL(path, process.env.QA_PANEL_URL || "http://127.0.0.1:4321").toString(), { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { level: 1 }).first().waitFor();
  }
  assert.deepEqual(runtimeErrors, [], "nenhum erro JavaScript ao abrir os módulos administrativos");
  console.log("QA painel local: 21 módulos abriram sem erro JavaScript; CRUD de serviços e sincronização incremental de conversas, deduplicação e leitura passaram com API simulada em memória. Nenhum banco real foi alterado.");
} finally {
  await browser.close();
}
