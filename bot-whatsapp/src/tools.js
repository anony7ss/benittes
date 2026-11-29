import { randomBytes } from 'node:crypto';
import { supabase } from './supabase.js';
import config from './config.js';
import { obterVariacoesTelefone, normalizarTelefoneBR } from './phone-utils.js';
import { getBotSessionRuntimeConfig, pausarIaParaContato } from './web-sync.js';
import { logAction, logLatency, logWarn } from './terminal.js';

const STATUS_LABELS = {
  novo: 'Novo / Recebido',
  em_andamento: 'Em andamento (No Box)',
  aguardando: 'Aguardando aprovação / peça',
  concluido: 'Concluído / Pronto',
  cancelado: 'Cancelado / Recusado',
};

const SERVICE_CACHE_TTL_MS = 60 * 1000;
let serviceCatalogCache = { expiresAt: 0, data: null, pending: null };
const WORKSHOP_HOURS_CACHE_TTL_MS = 10 * 1000;
let workshopHoursCache = { expiresAt: 0, details: null, pending: null };

async function obterConfiguracaoHorarios() {
  if (workshopHoursCache.details && workshopHoursCache.expiresAt > Date.now()) {
    return { details: workshopHoursCache.details, error: null };
  }
  if (!workshopHoursCache.pending) {
    workshopHoursCache.pending = supabase
      .from('workshop_settings')
      .select('value')
      .eq('key', 'horarios')
      .maybeSingle()
      .then(({ data, error }) => {
        const details = data?.value?.details;
        if (!error && Array.isArray(details?.days) && details.days.length > 0) {
          workshopHoursCache.details = details;
          workshopHoursCache.expiresAt = Date.now() + WORKSHOP_HOURS_CACHE_TTL_MS;
        }
        return { details, error };
      })
      .finally(() => {
        workshopHoursCache.pending = null;
      });
  }
  return workshopHoursCache.pending;
}

function moneyBR(val) {
  const num = Number(val ?? 0);
  return num.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function positiveAmount(value) {
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function normalizeCatalogText(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function pricingMode(service) {
  const mode = String(service?.details?.pricing_mode || '');
  if (['fixed', 'vehicle', 'assessment'].includes(mode)) return mode;
  return positiveAmount(service?.base_price) ? 'fixed' : 'assessment';
}

function resolveBotServicePrice(service, rules, vehicle) {
  const mode = pricingMode(service);
  if (mode === 'fixed') {
    const amount = positiveAmount(service?.details?.preco_promo) || positiveAmount(service?.base_price);
    return amount
      ? { amount, mode, message: 'Valor fixo cadastrado.' }
      : { amount: null, mode: 'assessment', message: 'A oficina vai confirmar o valor no orçamento.' };
  }
  if (mode === 'assessment') {
    return { amount: null, mode, message: 'A oficina vai confirmar o valor no orçamento.' };
  }

  const make = normalizeCatalogText(vehicle?.marca);
  const model = normalizeCatalogText(vehicle?.modelo);
  const rawYear = Number(vehicle?.ano);
  const year = Number.isInteger(rawYear) && rawYear >= 1900 && rawYear <= 2200 ? rawYear : null;
  if (!make || !model) {
    const missing = [!make ? 'marca' : '', !model ? 'modelo' : ''].filter(Boolean);
    return { amount: null, mode, message: `Para preparar seu orçamento, me informe ${missing.join(' e ')} do carro.` };
  }

  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  if (year === null && (rules || []).some((rule) => {
    if (rule.active === false || rule.service_id !== service.id) return false;
    const ruleMake = normalizeCatalogText(rule.vehicle_make);
    const ruleModel = normalizeCatalogText(rule.vehicle_model);
    const yearFrom = rule.year_from == null ? null : Number(rule.year_from);
    const yearTo = rule.year_to == null ? null : Number(rule.year_to);
    return positiveAmount(rule.price) !== null
      && (ruleMake || ruleModel)
      && (!ruleMake || ruleMake === make)
      && (!ruleModel || ruleModel === model)
      && (yearFrom !== null || yearTo !== null)
      && (!rule.valid_from || rule.valid_from <= today)
      && (!rule.valid_until || rule.valid_until >= today);
  })) {
    return { amount: null, mode, message: 'Para preparar seu orçamento, me informe o ano do carro.' };
  }
  const matched = (rules || []).flatMap((rule) => {
    if (rule.active === false || rule.service_id !== service.id) return [];
    const ruleMake = normalizeCatalogText(rule.vehicle_make);
    const ruleModel = normalizeCatalogText(rule.vehicle_model);
    const amount = positiveAmount(rule.price);
    const yearFrom = rule.year_from == null ? null : Number(rule.year_from);
    const yearTo = rule.year_to == null ? null : Number(rule.year_to);
    if ((!ruleMake && !ruleModel) || !amount) return [];
    if (ruleMake && ruleMake !== make) return [];
    if (ruleModel && ruleModel !== model) return [];
    if ((yearFrom !== null || yearTo !== null) && year === null) return [];
    if (yearFrom !== null && (!Number.isInteger(yearFrom) || year < yearFrom)) return [];
    if (yearTo !== null && (!Number.isInteger(yearTo) || year > yearTo)) return [];
    if (rule.valid_from && rule.valid_from > today) return [];
    if (rule.valid_until && rule.valid_until < today) return [];
    const yearSpecificity = yearFrom == null && yearTo == null
      ? 0
      : yearFrom != null && yearTo != null
        ? 10000 - Math.min(9999, yearTo - yearFrom)
        : 1000;
    const vehicleSpecificity = ruleMake && ruleModel ? 10_000_000 : ruleMake || ruleModel ? 1_000_000 : 0;
    return [{ amount, specificity: vehicleSpecificity + yearSpecificity }];
  });

  if (matched.length === 0) {
    return { amount: null, mode, message: 'Vou pedir à oficina que confirme o orçamento antes de te passar o valor.' };
  }
  const specificity = Math.max(...matched.map((item) => item.specificity));
  const best = matched.filter((item) => item.specificity === specificity);
  if (new Set(best.map((item) => item.amount)).size > 1) {
    return { amount: null, mode, message: 'Vou pedir à oficina que confirme o valor antes de te passar uma informação incorreta.' };
  }
  return { amount: best[0].amount, mode, message: 'Valor confirmado para este orçamento.' };
}

function hasFinalApprovalPrice(record) {
  const total = positiveAmount(record?.total);
  if (!total) return false;
  const items = Array.isArray(record?.details?.items) ? record.details.items : [];
  const approved = items.filter((item) => item?.approved !== false);
  return (items.length === 0 || approved.length > 0)
    && approved.every((item) => positiveAmount(item?.unit_price) !== null);
}

function phoneMatchesVariations(rawPhone, variations) {
  const clean = String(rawPhone || '').replace(/\D/g, '');
  if (!clean) return false;
  return variations.some((v) => clean === String(v || '').replace(/\D/g, ''));
}

function applyMessageTemplate(template, values) {
  return String(template || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key) => {
    const value = values[key];
    return value === null || value === undefined ? '' : String(value);
  }).trim();
}

async function notifyOwner(type, values, fallback) {
  try {
    const { data: botCfg, error: configError } = await supabase
      .from('whatsapp_bot_session')
      .select('owner_phone,automations_enabled,notify_on_human_transfer,notify_on_quote_response,notify_on_appointment,owner_human_alert_message,owner_quote_alert_message,owner_appointment_alert_message')
      .eq('id', 'default')
      .maybeSingle();
    if (configError || !botCfg || botCfg.automations_enabled === false) return false;
    const categories = {
      human: { enabled: 'notify_on_human_transfer', template: 'owner_human_alert_message', kind: 'owner_human' },
      quote: { enabled: 'notify_on_quote_response', template: 'owner_quote_alert_message', kind: 'owner_quote' },
      appointment: { enabled: 'notify_on_appointment', template: 'owner_appointment_alert_message', kind: 'owner_appointment' },
    };
    const category = categories[type];
    if (!category || botCfg[category.enabled] === false) return false;
    const ownerPhone = normalizarTelefoneBR(botCfg?.owner_phone || '');
    if (!ownerPhone) return false;
    const message = applyMessageTemplate(botCfg?.[category.template], { oficina: config.workshopName, ...values }) || fallback;
    if (!message) return false;
    const { error } = await supabase.from('whatsapp_outbox').insert({
      phone: ownerPhone,
      message,
      kind: category.kind,
      status: 'pending',
    });
    if (error) {
      logWarn('Aviso oficina', `Não foi possível enfileirar aviso (${type}): ${error.message}`);
      return false;
    }
    return true;
  } catch (error) {
    logWarn('Aviso oficina', `Não foi possível enfileirar aviso (${type}): ${error?.message || error}`);
    return false;
  }
}

export async function listarServicos(args = {}) {
  if (typeof args === 'string') args = { categoria: args };
  let data = serviceCatalogCache.data;
  if (!data || serviceCatalogCache.expiresAt <= Date.now()) {
    if (!serviceCatalogCache.pending) {
      serviceCatalogCache.pending = Promise.all([
        supabase.from('services')
          .select('id, name, category, description, base_price, details')
          .eq('active', true)
          .order('name', { ascending: true })
          .limit(100),
        supabase.from('service_price_rules')
          .select('service_id, vehicle_make, vehicle_model, year_from, year_to, price, valid_from, valid_until, active')
          .eq('active', true)
          .limit(500),
      ])
        .then(([servicesResult, rulesResult]) => {
          if (servicesResult.error || rulesResult.error) throw servicesResult.error || rulesResult.error;
          serviceCatalogCache = {
            data: { services: servicesResult.data || [], rules: rulesResult.data || [] },
            expiresAt: Date.now() + SERVICE_CACHE_TTL_MS,
            pending: null,
          };
          return serviceCatalogCache.data;
        })
        .catch((error) => {
          serviceCatalogCache.pending = null;
          throw error;
        });
    }
    try {
      data = await serviceCatalogCache.pending;
    } catch {
      return { ok: false, erro: 'Não foi possível consultar os serviços.' };
    }
  }

  const catFilter = normalizeCatalogText(args.categoria);
  const serviceFilter = normalizeCatalogText(args.nome_servico || args.servico);
  const vehicle = { marca: args.marca, modelo: args.modelo, ano: args.ano };
  const list = (data?.services || [])
    .filter((service) => !catFilter || normalizeCatalogText(service.category).includes(catFilter))
    .filter((service) => !serviceFilter || normalizeCatalogText(service.name).includes(serviceFilter))
    .map((service) => {
      const resolution = resolveBotServicePrice(service, data?.rules || [], vehicle);
      return {
        nome: service.name,
        categoria: service.category || 'Geral',
        valor: resolution.amount === null ? null : moneyBR(resolution.amount),
        preco_definido: resolution.amount !== null,
        orientacao_preco: resolution.amount === null ? resolution.message : 'Valor confirmado para o orçamento.',
        preco_promocional: resolution.mode === 'fixed' && positiveAmount(service.details?.preco_promo)
          ? moneyBR(service.details.preco_promo)
          : null,
        duracao: service.details?.duracao || null,
        descricao: service.description || null,
      };
    });

  return { ok: true, total: list.length, veiculo_consultado: Boolean(vehicle.marca || vehicle.modelo || vehicle.ano), servicos: list };
}

export async function consultarEstabelecimento() {
  const { data, error } = await supabase
    .from('workshop_settings')
    .select('key, value')
    .in('key', ['estabelecimento', 'horarios']);
  if (error) {
    logWarn('Estabelecimento', `Falha ao consultar configurações: ${error.message}`);
    return { ok: false, indisponivel: true, mensagem: 'Não consegui consultar os dados da oficina agora.' };
  }

  const map = new Map((data || []).map((r) => [r.key, r.value?.details || {}]));
  const est = map.get('estabelecimento') || {};
  const hor = map.get('horarios') || {};

  const endereco = [
    est.logradouro,
    est.numero,
    est.complemento,
    est.bairro,
    est.cidade && est.uf ? `${est.cidade}/${est.uf}` : est.cidade || est.uf,
    est.cep ? `CEP ${est.cep}` : '',
  ]
    .filter(Boolean)
    .join(', ');

  const dias = Array.isArray(hor.days)
    ? hor.days.map((d) => ({
        dia: d.label,
        aberto: Boolean(d.open),
        horario: d.open ? `${d.start} às ${d.end}${d.hasBreak ? ` (pausa ${d.breakStart}–${d.breakEnd})` : ''}` : 'Fechado',
      }))
    : [];

  return {
    ok: true,
    nome: est.nome || 'Benittes Oficina Mecânica',
    slogan: est.slogan || null,
    whatsapp: est.whatsapp || null,
    telefone: est.telefone || null,
    email: est.email || null,
    instagram: est.instagram || null,
    endereco: endereco || null,
    maps_url: est.maps_url || null,
    garantia_dias: est.garantia_dias ?? null,
    horarios: dias,
    folgas_proximas: Array.isArray(hor.holidays) ? hor.holidays.slice(0, 5) : [],
  };
}

export async function consultarStatusOS({ placa = '' }, context = {}) {
  const phone = String(context.telefone || '').replace(/\D/g, '');
  const variations = phone ? obterVariacoesTelefone(phone) : [];
  const cleanPlaca = String(placa || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

  const [{ data: osRows, error: osError }, { data: quoteRows, error: quoteError }] = await Promise.all([
    supabase.from('work_orders').select('phone,reference,vehicle_plate,total,status,details').in('phone', variations).order('created_at', { ascending: false }).limit(100),
    supabase.from('quotes').select('phone,reference,vehicle_plate,total,status,details,valid_until').in('phone', variations).order('created_at', { ascending: false }).limit(100),
  ]);
  if (osError || quoteError) {
    logWarn('Orçamento', `Falha ao consultar OS/orçamentos: ${osError?.message || quoteError?.message || 'erro desconhecido'}`);
    return { ok: false, indisponivel: true, encontrou: false, mensagem: 'Não foi possível consultar os orçamentos agora.' };
  }

  const matchRow = (row) => {
    const rowPlate = String(row.vehicle_plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (variations.length === 0 || !phoneMatchesVariations(row.phone, variations)) return false;
    return !cleanPlaca || rowPlate === cleanPlaca;
  };

  const osList = (osRows || []).filter(matchRow).slice(0, 5).map((r) => ({
    tipo: 'Ordem de Serviço',
    servico: r.reference,
    placa: r.vehicle_plate || 'Não informada',
    valor: positiveAmount(r.total) ? moneyBR(r.total) : null,
    valor_definido: positiveAmount(r.total) !== null,
    status_codigo: r.status,
    status: STATUS_LABELS[r.status] || r.status,
    aprovacao: r.details?.aprovacao || 'pendente',
  }));

  const quotesList = (quoteRows || []).filter(matchRow).slice(0, 5).map((r) => ({
    tipo: 'Orçamento',
    servico: r.reference,
    placa: r.vehicle_plate || 'Não informada',
    valor: positiveAmount(r.total) ? moneyBR(r.total) : null,
    valor_definido: positiveAmount(r.total) !== null,
    status_codigo: r.status,
    status: STATUS_LABELS[r.status] || r.status,
    aprovacao: r.details?.aprovacao || (r.status === 'concluido' ? 'aprovado' : r.status === 'cancelado' ? 'recusado' : 'pendente'),
    validade: r.valid_until || null,
  }));

  return {
    ok: true,
    ordens_de_servico: osList,
    orcamentos: quotesList,
    encontrou: osList.length > 0 || quotesList.length > 0,
  };
}

async function criarOSParaOrcamentoAprovado(quote) {
  const quoteDetails = quote.details && typeof quote.details === 'object' && !Array.isArray(quote.details)
    ? quote.details
    : {};
  const marcarVinculo = async (order) => {
    if (!order?.id) return order;
    const { error } = await supabase
      .from('quotes')
      .update({ details: {
        ...quoteDetails,
        aprovacao: 'aprovado',
        os_gerada: true,
        os_id: String(order.id),
        os_gerada_em: quoteDetails.os_gerada_em || hojeEmSaoPaulo(),
      } })
      .eq('id', quote.id)
      .eq('status', 'concluido');
    if (error) logWarn('Orçamento', `OS encontrada, mas não foi possível salvar o vínculo no orçamento: ${error.message}`);
    return order;
  };

  const { data: linked, error: linkedError } = await supabase
    .from('work_orders')
    .select('id,reference')
    .eq('quote_id', quote.id)
    .limit(1)
    .maybeSingle();
  if (linkedError) throw linkedError;
  if (linked?.id) return marcarVinculo({ id: String(linked.id), reference: linked.reference || null });

  const { data: legacy, error: legacyError } = await supabase
    .from('work_orders')
    .select('id,reference')
    .contains('details', { orcamento_id: quote.id })
    .limit(1)
    .maybeSingle();
  if (legacyError) throw legacyError;
  if (legacy?.id) return marcarVinculo({ id: String(legacy.id), reference: legacy.reference || null });

  const { data: settings, error: settingsError } = await supabase
    .from('workshop_settings')
    .select('value')
    .eq('key', 'estabelecimento')
    .maybeSingle();
  if (settingsError) throw settingsError;
  if (settings?.value?.details?.criar_os_automaticamente === false) return { disabled: true };

  const total = Number(quote.total ?? 0);
  if (!Number.isFinite(total) || total <= 0 || total > 10_000_000) {
    throw new Error('O orçamento aprovado não tem um total válido para gerar a OS.');
  }

  const items = Array.isArray(quoteDetails.items)
    ? quoteDetails.items.slice(0, 200).flatMap((value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
        const item = value;
        if (item.approved === false) return [];
        const name = typeof item.name === 'string' ? item.name.trim().slice(0, 180) : '';
        const qty = Number(item.qty ?? 1);
        const unitPrice = Number(item.unit_price ?? 0);
        if (!name || !Number.isInteger(qty) || qty < 1 || qty > 1000 || !Number.isFinite(unitPrice) || unitPrice <= 0) return [];
        return [{
          ...(typeof item.id === 'string' ? { id: item.id.slice(0, 100) } : {}),
          name,
          type: item.type === 'peca' ? 'peca' : 'servico',
          qty,
          unit_price: unitPrice,
          ...(typeof item.service_id === 'string' ? { service_id: item.service_id.slice(0, 100) } : {}),
        }];
      })
    : [];
  const orderDetails = {
    aprovacao: 'aprovado',
    aprovado_em: quoteDetails.aprovado_em || hojeEmSaoPaulo(),
    orcamento_id: quote.id,
    origem: 'orcamento_aprovado',
    price_pending: false,
    items,
  };
  for (const key of ['service_id', 'pricing_mode', 'pricing_rule_id', 'marca', 'modelo', 'ano']) {
    const value = quoteDetails[key];
    if (typeof value === 'string' && value.trim()) orderDetails[key] = value.slice(0, 180);
  }

  const { data: created, error: createError } = await supabase
    .from('work_orders')
    .insert({
      quote_id: quote.id,
      client_id: quote.client_id || null,
      vehicle_id: quote.vehicle_id || null,
      reference: String(quote.reference || 'Ordem de Serviço').trim().slice(0, 80) || 'Ordem de Serviço',
      notes: quote.notes || null,
      total,
      status: 'novo',
      customer_name: quote.customer_name || null,
      phone: quote.phone || null,
      vehicle_plate: quote.vehicle_plate || null,
      created_by: quote.created_by || null,
      details: orderDetails,
    })
    .select('id,reference')
    .maybeSingle();
  if (createError || !created?.id) {
    const { data: raced } = await supabase
      .from('work_orders')
      .select('id,reference')
      .eq('quote_id', quote.id)
      .limit(1)
      .maybeSingle();
    if (raced?.id) return marcarVinculo({ id: String(raced.id), reference: raced.reference || null });
    throw createError || new Error('Não foi possível criar a OS do orçamento aprovado.');
  }

  return marcarVinculo({ id: String(created.id), reference: created.reference || null });
}

async function respostaOrcamentoJaProcessada(quote, isApproved) {
  const expectedDecision = isApproved ? 'aprovado' : 'recusado';
  if (quote?.details?.aprovacao !== expectedDecision) return null;
  let workOrder = null;
  let workOrderError = null;
  if (isApproved) {
    try {
      workOrder = await criarOSParaOrcamentoAprovado(quote);
    } catch (error) {
      workOrderError = error?.message || String(error);
      logWarn('Orçamento', `Decisão já registrada; a OS ainda precisa de atenção: ${workOrderError}`);
    }
  }
  const shortToken = String(quote.details?.public_short_token || '');
  return {
    ok: true,
    ja_registrada: true,
    tipo: 'Orçamento',
    servico: quote.reference,
    placa: quote.vehicle_plate,
    valor: positiveAmount(quote.total) ? moneyBR(quote.total) : null,
    decisao: expectedDecision,
    novo_status: STATUS_LABELS[quote.status] || quote.status,
    os_criada: Boolean(workOrder?.id),
    os_id: workOrder?.id || null,
    os_erro: workOrderError,
    ficha_url: /^[A-Za-z0-9_-]{10}$/.test(shortToken) ? `${config.publicSiteUrl}/f/${shortToken}` : null,
  };
}

export async function responderOrcamento({ decisao, placa = '', servico = '', motivo = '' }, context = {}) {
  const approvalStartedAt = performance.now();
  const phone = String(context.telefone || '').replace(/\D/g, '');
  if (!phone) {
    return { ok: false, erro: 'Não consegui identificar o seu número de WhatsApp.' };
  }

  const normDecision = String(decisao || '').toLowerCase();
  const isApproved = normDecision === 'aprovado' || normDecision === 'aceitar' || normDecision === 'sim';
  const isRejected = normDecision === 'recusado' || normDecision === 'recusar' || normDecision === 'nao';
  if (!isApproved && !isRejected) {
    return { ok: false, erro: 'Decisão inválida. Informe aprovado ou recusado.' };
  }

  const variations = obterVariacoesTelefone(phone);
  const cleanPlaca = String(placa || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const serviceStopWords = new Set([
    'eu', 'o', 'a', 'os', 'as', 'um', 'uma', 'do', 'da', 'dos', 'das', 'de', 'para', 'por', 'esse', 'essa', 'isso', 'porque',
    'orcamento', 'servico', 'servicos', 'ordem', 'ordens', 'os', 'de', 'preco', 'valor', 'ficou', 'caro', 'muito', 'aprovo', 'aprovar', 'aprovado',
    'aprovada', 'aceito', 'aceita', 'aceitar', 'autorizo', 'autorizei', 'confirmo', 'confirmar', 'sim', 'ok',
    'pode', 'fazer', 'executar', 'seguir', 'prosseguir', 'iniciar', 'comecar', 'tocar', 'manda', 'ver',
    'recuso', 'recusado', 'recusar', 'cancelo', 'cancelar', 'desisto', 'nao', 'quero', 'porfavor',
  ]);
  const cleanService = normalizeCatalogText(servico)
    .split(/\s+/)
    .filter((word) => word && !serviceStopWords.has(word))
    .join(' ');
  const matchesService = (row) => {
    if (!cleanService) return true;
    const itemNames = Array.isArray(row.details?.items) ? row.details.items.map((item) => item?.name || '') : [];
    const targetWords = new Set(normalizeCatalogText([row.reference || '', ...itemNames].join(' ')).split(/\s+/));
    return cleanService.split(/\s+/).every((word) => targetWords.has(word));
  };
  const today = hojeEmSaoPaulo();

  // 1. Procura OS pendente de aprovação primeiro
  const lookupStartedAt = performance.now();
  const [{ data: osRows, error: osError }, { data: quoteRows, error: quoteError }] = await Promise.all([
    supabase.from('work_orders')
      .select('id,phone,reference,vehicle_plate,total,status,details,customer_name,client_id,vehicle_id,created_by,notes')
      .in('phone', variations).order('created_at', { ascending: false }).limit(100),
    supabase.from('quotes')
      .select('id,phone,reference,vehicle_plate,total,status,details,customer_name,valid_until,client_id,vehicle_id,created_by,notes')
      .in('phone', variations).order('created_at', { ascending: false }).limit(100),
  ]);
  logLatency('Orçamento / localizar pendências', performance.now() - lookupStartedAt);
  if (osError) {
    logWarn('Orçamento', `Falha ao consultar aprovações de OS: ${osError.message}`);
    return { ok: false, indisponivel: true, mensagem: 'Não foi possível consultar as aprovações agora.' };
  }

  const pendingOsByPhone = (osRows || []).filter((r) => {
    if (r.status === 'cancelado' || r.status === 'concluido') return false;
    const apr = String(r.details?.aprovacao || 'pendente');
    if (apr !== 'pendente') return false;
    return phoneMatchesVariations(r.phone, variations);
  });
  const pendingOsRows = pendingOsByPhone.filter((r) =>
    (!cleanPlaca || String(r.vehicle_plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '') === cleanPlaca)
      && matchesService(r),
  );

  if (quoteError) {
    logWarn('Orçamento', `Falha ao consultar aprovações de orçamento: ${quoteError.message}`);
    return { ok: false, indisponivel: true, mensagem: 'Não foi possível consultar as aprovações agora.' };
  }
  const pendingQuotesByPhone = (quoteRows || []).filter((r) => {
    if (r.status === 'cancelado' || r.status === 'concluido') return false;
    if (String(r.details?.aprovacao || 'pendente') !== 'pendente') return false;
    return phoneMatchesVariations(r.phone, variations);
  });
  const pendingQuoteRows = pendingQuotesByPhone.filter((r) =>
    (!cleanPlaca || String(r.vehicle_plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '') === cleanPlaca)
      && matchesService(r),
  );
  const matchedPendingCount = pendingOsRows.length + pendingQuoteRows.length;
  const pendingByPhoneCount = pendingOsByPhone.length + pendingQuotesByPhone.length;
  if (matchedPendingCount === 0 && pendingByPhoneCount === 0) {
    const expectedDecision = isApproved ? 'aprovado' : 'recusado';
    const previouslyHandledQuotes = (quoteRows || []).filter((r) =>
      r.details?.aprovacao === expectedDecision
      && phoneMatchesVariations(r.phone, variations)
      && (!cleanPlaca || String(r.vehicle_plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '') === cleanPlaca)
      && matchesService(r),
    );
    if (previouslyHandledQuotes.length === 1) {
      const alreadyHandled = await respostaOrcamentoJaProcessada(previouslyHandledQuotes[0], isApproved);
      if (alreadyHandled) return alreadyHandled;
    }
    if (previouslyHandledQuotes.length > 1) {
      return {
        ok: false,
        encontrou: true,
        ambiguo: true,
        mensagem: 'Encontrei mais de um orçamento com essa resposta. Informe a placa ou o serviço para localizar o certo.',
      };
    }
  }
  if (matchedPendingCount === 0 && pendingByPhoneCount > 0) {
    return {
      ok: false,
      encontrou: true,
      ambiguo: true,
      mensagem: 'Encontrei respostas pendentes, mas não consegui confirmar qual delas você quis dizer. Informe a placa ou o nome do serviço; ainda não registrei sua decisão.',
    };
  }
  if (matchedPendingCount > 1) {
    return {
      ok: false,
      encontrou: true,
      ambiguo: true,
      mensagem: 'Há mais de um orçamento ou serviço aguardando resposta para este número. Informe a placa ou o nome do serviço para eu identificar o correto; ainda não registrei sua decisão.',
    };
  }
  const pendingOs = pendingOsRows[0] || null;
  if (pendingOs) {
    if (isApproved && !hasFinalApprovalPrice(pendingOs)) {
      return { ok: false, erro: 'Este orçamento ainda não tem todos os preços definidos. A oficina precisa atualizar o valor antes da aprovação.' };
    }
    const nextDetails = {
      ...(pendingOs.details || {}),
      aprovacao: isApproved ? 'aprovado' : 'recusado',
      ...(isApproved ? { aprovado_em: today } : { recusado_em: today, motivo_recusa: motivo || null }),
      respondido_via: 'whatsapp',
    };
    const nextStatus = isApproved
      ? (pendingOs.status === 'novo' ? 'em_andamento' : pendingOs.status)
      : 'cancelado';

    const decisionWriteStartedAt = performance.now();
    const { data, error } = await supabase
      .from('work_orders')
      .update({ status: nextStatus, details: nextDetails })
      .eq('id', pendingOs.id)
      .eq('status', pendingOs.status)
      .select('id')
      .maybeSingle();
    logLatency('Orçamento / salvar decisão da OS', performance.now() - decisionWriteStartedAt);

    if (error) {
      logWarn('Orçamento OS', `Falha ao gravar aprovação: ${error.message}`);
      return { ok: false, indisponivel: true, erro: 'Não foi possível salvar a resposta agora.' };
    }
    if (!data) {
      const { data: latestOrder, error: latestOrderError } = await supabase
        .from('work_orders')
        .select('id,reference,vehicle_plate,total,status,details')
        .eq('id', pendingOs.id)
        .maybeSingle();
      if (latestOrderError) {
        logWarn('Orçamento OS', `Não foi possível confirmar uma resposta concorrente: ${latestOrderError.message}`);
        return { ok: false, indisponivel: true, erro: 'Não foi possível confirmar a resposta agora.' };
      }
      if (latestOrder?.details?.aprovacao === (isApproved ? 'aprovado' : 'recusado')) {
        return {
          ok: true,
          ja_registrada: true,
          tipo: 'Ordem de Serviço',
          servico: latestOrder.reference,
          placa: latestOrder.vehicle_plate,
          valor: positiveAmount(latestOrder.total) ? moneyBR(latestOrder.total) : null,
          decisao: isApproved ? 'aprovado' : 'recusado',
          novo_status: STATUS_LABELS[latestOrder.status] || latestOrder.status,
        };
      }
      return { ok: false, erro: 'Este serviço já recebeu uma resposta diferente.' };
    }

    logAction('Orçamento OS', `${pendingOs.reference} (${pendingOs.vehicle_plate || phone}) -> ${isApproved ? 'APROVADO' : 'RECUSADO'}`);
    const ownerAlertStartedAt = performance.now();
    const ownerAlerted = await notifyOwner('quote', {
      nome: pendingOs.customer_name || phone,
      telefone: phone,
      placa: pendingOs.vehicle_plate || '—',
      servico: pendingOs.reference,
      valor: positiveAmount(pendingOs.total) ? moneyBR(pendingOs.total) : 'A definir',
      decisao: isApproved ? 'APROVADO ✅' : 'RECUSADO ❌',
      motivo: motivo || '',
    }, `🔔 *Resposta de Orçamento (OS)*\n` +
      `Cliente: ${pendingOs.customer_name || phone}\n` +
      `Veículo: ${pendingOs.vehicle_plate || '—'}\n` +
      `Serviço: ${pendingOs.reference}\n` +
      `Valor: ${positiveAmount(pendingOs.total) ? moneyBR(pendingOs.total) : 'A definir'}\n` +
      `Decisão: *${isApproved ? 'APROVADO ✅' : 'RECUSADO ❌'}*` +
      (motivo ? `\nMotivo: ${motivo}` : ''));
    logLatency('Orçamento / enfileirar aviso', performance.now() - ownerAlertStartedAt, `ativo ${ownerAlerted ? 'sim' : 'não'}`);
    logLatency('Orçamento / aprovação concluída', performance.now() - approvalStartedAt);

    return {
      ok: true,
      tipo: 'Ordem de Serviço',
      servico: pendingOs.reference,
      placa: pendingOs.vehicle_plate,
      valor: positiveAmount(pendingOs.total) ? moneyBR(pendingOs.total) : null,
      valor_definido: positiveAmount(pendingOs.total) !== null,
      decisao: isApproved ? 'aprovado' : 'recusado',
      novo_status: STATUS_LABELS[nextStatus] || nextStatus,
      aviso_oficina: ownerAlerted,
    };
  }

  // 2. Se não houver OS pendente, usa o orçamento pendente já identificado.
  const pendingQuote = pendingQuoteRows[0] || null;

  if (pendingQuote) {
    if (isApproved && !hasFinalApprovalPrice(pendingQuote)) {
      return { ok: false, erro: 'Este orçamento ainda não tem todos os preços definidos. A oficina precisa atualizar o valor antes da aprovação.' };
    }
    const existingShortToken = String(pendingQuote.details?.public_short_token || '');
    const publicShortToken = /^[A-Za-z0-9_-]{10}$/.test(existingShortToken)
      ? String(pendingQuote.details.public_short_token)
      : randomBytes(7).toString('base64url');
    const nextDetails = {
      ...(pendingQuote.details || {}),
      ...(/^[A-Za-z0-9_-]{10,22}$/.test(existingShortToken) && existingShortToken !== publicShortToken
        ? { public_short_tokens: [...new Set([...(Array.isArray(pendingQuote.details?.public_short_tokens) ? pendingQuote.details.public_short_tokens.filter((token) => /^[A-Za-z0-9_-]{10,22}$/.test(String(token))) : []), existingShortToken])].slice(-8) }
        : {}),
      public_short_token: publicShortToken,
      aprovacao: isApproved ? 'aprovado' : 'recusado',
      ...(isApproved ? { aprovado_em: today } : { recusado_em: today, motivo_recusa: motivo || null }),
      respondido_via: 'whatsapp',
    };
    const nextStatus = isApproved ? 'concluido' : 'cancelado';

    const decisionWriteStartedAt = performance.now();
    const { data, error } = await supabase
      .from('quotes')
      .update({ status: nextStatus, details: nextDetails })
      .eq('id', pendingQuote.id)
      .eq('status', pendingQuote.status)
      .select('id')
      .maybeSingle();
    logLatency('Orçamento / salvar decisão', performance.now() - decisionWriteStartedAt);

    if (error) {
      logWarn('Orçamento', `Falha ao gravar aprovação: ${error.message}`);
      return { ok: false, indisponivel: true, erro: 'Não foi possível salvar a resposta agora.' };
    }
    if (!data) {
      // Um retry pode chegar depois de outra execução já ter gravado a decisão.
      // Releia por ID e devolva o estado efetivo, sem duplicar aviso à equipe.
      const { data: latestQuote, error: latestQuoteError } = await supabase
        .from('quotes')
        .select('id,phone,reference,vehicle_plate,total,status,details,customer_name,valid_until,client_id,vehicle_id,created_by,notes')
        .eq('id', pendingQuote.id)
        .maybeSingle();
      if (latestQuoteError) {
        logWarn('Orçamento', `Não foi possível confirmar uma resposta concorrente: ${latestQuoteError.message}`);
        return { ok: false, indisponivel: true, erro: 'Não foi possível confirmar a resposta agora.' };
      }
      if (latestQuote?.details?.aprovacao !== (isApproved ? 'aprovado' : 'recusado')) {
        return { ok: false, erro: 'Este orçamento já recebeu uma resposta diferente.' };
      }
      let workOrder = null;
      let workOrderError = null;
      if (isApproved) {
        try {
          workOrder = await criarOSParaOrcamentoAprovado(latestQuote);
        } catch (error) {
          workOrderError = error?.message || String(error);
          logWarn('Orçamento', `A resposta já estava registrada, mas não foi possível confirmar a OS vinculada: ${workOrderError}`);
        }
      }
      const shortToken = String(latestQuote.details?.public_short_token || '');
      return {
        ok: true,
        ja_registrada: true,
        tipo: 'Orçamento',
        servico: latestQuote.reference,
        placa: latestQuote.vehicle_plate,
        valor: positiveAmount(latestQuote.total) ? moneyBR(latestQuote.total) : null,
        decisao: isApproved ? 'aprovado' : 'recusado',
        novo_status: STATUS_LABELS[latestQuote.status] || latestQuote.status,
        os_criada: Boolean(workOrder?.id),
        os_id: workOrder?.id || null,
        os_erro: workOrderError,
        ficha_url: /^[A-Za-z0-9_-]{10}$/.test(shortToken) ? `${config.publicSiteUrl}/f/${shortToken}` : null,
      };
    }

    let workOrder = null;
    let workOrderError = null;
    const workOrderStartedAt = performance.now();
    if (isApproved) {
      try {
        workOrder = await criarOSParaOrcamentoAprovado({ ...pendingQuote, details: nextDetails });
      } catch (error) {
        workOrderError = error?.message || String(error);
        logWarn('Orçamento', `Aprovação registrada, mas a criação automática da OS falhou: ${workOrderError}`);
      }
    }
    if (isApproved) logLatency('Orçamento / gerar OS', performance.now() - workOrderStartedAt, `criada ${workOrder?.id ? 'sim' : 'não'}`);

    logAction('Orçamento', `${pendingQuote.reference} (${pendingQuote.vehicle_plate || phone}) -> ${isApproved ? 'APROVADO' : 'RECUSADO'}${workOrder?.id ? `; OS ${workOrder.reference || workOrder.id} criada` : ''}`);
    const ownerAlertStartedAt = performance.now();
    const ownerAlerted = await notifyOwner('quote', {
      nome: pendingQuote.customer_name || phone,
      telefone: phone,
      placa: pendingQuote.vehicle_plate || '—',
      servico: pendingQuote.reference,
      valor: positiveAmount(pendingQuote.total) ? moneyBR(pendingQuote.total) : 'A definir',
      decisao: isApproved ? 'APROVADO ✅' : 'RECUSADO ❌',
    }, `🔔 *Resposta de Orçamento*\n` +
      `Cliente: ${pendingQuote.customer_name || phone}\n` +
      `Veículo: ${pendingQuote.vehicle_plate || '—'}\n` +
      `Serviço: ${pendingQuote.reference}\n` +
      `Valor: ${positiveAmount(pendingQuote.total) ? moneyBR(pendingQuote.total) : 'A definir'}\n` +
      `Decisão: *${isApproved ? 'APROVADO ✅' : 'RECUSADO ❌'}*`);
    logLatency('Orçamento / enfileirar aviso', performance.now() - ownerAlertStartedAt, `ativo ${ownerAlerted ? 'sim' : 'não'}`);
    logLatency('Orçamento / aprovação concluída', performance.now() - approvalStartedAt);

    return {
      ok: true,
      tipo: 'Orçamento',
      servico: pendingQuote.reference,
      placa: pendingQuote.vehicle_plate,
      valor: positiveAmount(pendingQuote.total) ? moneyBR(pendingQuote.total) : null,
      valor_definido: positiveAmount(pendingQuote.total) !== null,
      decisao: isApproved ? 'aprovado' : 'recusado',
      novo_status: STATUS_LABELS[nextStatus] || nextStatus,
      os_criada: Boolean(workOrder?.id),
      os_id: workOrder?.id || null,
      os_reference: workOrder?.reference || null,
      os_automatica_desativada: workOrder?.disabled === true,
      os_erro: workOrderError,
      aviso_oficina: ownerAlerted,
      ficha_url: `${String(config.publicSiteUrl || 'https://benittesoficina.com.br').replace(/\/$/, '')}/f/${publicShortToken}`,
    };
  }

  return {
    ok: false,
    encontrou: false,
    mensagem: 'Não encontrei nenhum orçamento ou OS pendente de aprovação para o seu número.',
  };
}

function dataISOValida(value) {
  const text = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const parsed = new Date(`${text}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text;
}

function hojeEmSaoPaulo() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

function minutosDoDia(value) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(value || ''))) return null;
  const [hours, minutes] = value.split(':').map(Number);
  return hours * 60 + minutes;
}

async function obterExpediente(data) {
  if (!dataISOValida(data)) return { ok: false, erro: 'Data inválida.' };
  const { details: hor, error } = await obterConfiguracaoHorarios();
  if (error || !Array.isArray(hor?.days)) {
    logWarn('Horário', `Configuração de expediente indisponível: ${error?.message || 'dias não cadastrados'}`);
    return { ok: false, indisponivel: true, erro: 'Não consegui confirmar o expediente da oficina agora.' };
  }

  const dayKey = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sab'][new Date(`${data}T00:00:00.000Z`).getUTCDay()];
  const dayCfg = hor.days.find((day) => day.key === dayKey);
  if (!dayCfg) return { ok: false, indisponivel: true, erro: 'O expediente desse dia não está configurado.' };
  if (dayCfg.open !== true) return { ok: true, data, fechado: true, motivo: `Oficina fechada (${dayCfg.label || dayKey})` };

  const start = minutosDoDia(dayCfg.start);
  const end = minutosDoDia(dayCfg.end);
  if (start === null || end === null || start >= end) {
    return { ok: false, indisponivel: true, erro: 'O expediente desse dia está configurado de forma inválida.' };
  }
  let breakStart = null;
  let breakEnd = null;
  if (dayCfg.hasBreak) {
    breakStart = minutosDoDia(dayCfg.breakStart);
    breakEnd = minutosDoDia(dayCfg.breakEnd);
    if (breakStart === null || breakEnd === null || breakStart >= breakEnd || breakStart < start || breakEnd > end) {
      return { ok: false, indisponivel: true, erro: 'A pausa do expediente está configurada de forma inválida.' };
    }
  }

  const holiday = (Array.isArray(hor.holidays) ? hor.holidays : []).find((item) => item.date === data);
  if (holiday?.allDay) {
    return { ok: true, data, fechado: true, motivo: holiday.reason || 'Feriado / Folga' };
  }
  let holidayStart = null;
  let holidayEnd = null;
  if (holiday) {
    holidayStart = minutosDoDia(holiday.startTime);
    holidayEnd = minutosDoDia(holiday.endTime);
    if (holidayStart === null || holidayEnd === null || holidayStart >= holidayEnd) {
      return { ok: false, indisponivel: true, erro: 'O horário da folga parcial está configurado de forma inválida.' };
    }
  }
  return { ok: true, data, fechado: false, dayCfg, start, end, breakStart, breakEnd, holiday, holidayStart, holidayEnd };
}

export async function consultarHorarios({ data }) {
  if (!dataISOValida(data)) return { ok: false, mensagem: 'Informe uma data válida no formato YYYY-MM-DD.' };
  if (data < hojeEmSaoPaulo()) return { ok: false, fechado: true, data, motivo: 'A data informada já passou.' };
  const schedule = await obterExpediente(data);
  if (!schedule.ok || schedule.fechado) return schedule;
  const dayStart = new Date(`${data}T00:00:00-03:00`);
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  const { data: appointments, error: appointmentsError } = await supabase
    .from('appointments')
    .select('starts_at,status')
    .gte('starts_at', dayStart.toISOString())
    .lt('starts_at', dayEnd.toISOString())
    .limit(500);
  if (appointmentsError) {
    logWarn('Agendamento', `Não foi possível consultar horários já marcados: ${appointmentsError.message}`);
    return { ok: false, indisponivel: true, mensagem: 'Não consegui consultar os horários já marcados para essa data.' };
  }
  const horariosOcupados = (appointments || [])
    .filter((appointment) => !['cancelado', 'concluido'].includes(String(appointment.status || '').toLowerCase()))
    .map((appointment) => new Intl.DateTimeFormat('pt-BR', {
      timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(appointment.starts_at)))
    .filter(Boolean)
    .sort();
  return {
    ok: true,
    data,
    fechado: false,
    horario_funcionamento: `${schedule.dayCfg.start} às ${schedule.dayCfg.end}`,
    pausa: schedule.dayCfg.hasBreak ? `${schedule.dayCfg.breakStart} às ${schedule.dayCfg.breakEnd}` : null,
    folga_parcial: schedule.holiday
      ? { inicio: schedule.holiday.startTime, fim: schedule.holiday.endTime, motivo: schedule.holiday.reason || 'Folga parcial' }
      : null,
    horarios_ocupados: [...new Set(horariosOcupados)],
    observacao: 'Agendamentos só são confirmados dentro do expediente e fora das pausas e folgas cadastradas.',
  };
}

export async function agendarVisita({ nome, servico, data, hora = '09:00', placa = '', observacoes = '' }, context = {}) {
  const phone = String(context.telefone || '').replace(/\D/g, '');
  const cleanName = String(nome || '').trim();
  const cleanService = String(servico || '').trim();
  const cleanDate = String(data || '').trim();
  const cleanHora = String(hora || '').trim() || '09:00';
  const cleanPlate = String(placa || '').trim().toUpperCase().slice(0, 20);
  const cleanNotes = String(observacoes || '').trim().slice(0, 1000);
  if (!cleanName || !cleanService || !cleanDate || cleanName.length > 120 || cleanService.length > 180) {
    return { ok: false, mensagem: 'Informe nome, serviço e data válidos.' };
  }
  if (!dataISOValida(cleanDate) || !/^\d{2}:\d{2}$/.test(cleanHora) || minutosDoDia(cleanHora) === null) {
    return { ok: false, mensagem: 'Data ou horário inválido.' };
  }
  if (cleanDate < hojeEmSaoPaulo()) return { ok: false, mensagem: 'Essa data já passou. Informe uma data futura.' };

  const schedule = await obterExpediente(cleanDate);
  if (!schedule.ok) return { ok: false, indisponivel: schedule.indisponivel, mensagem: schedule.erro };
  if (schedule.fechado) return { ok: false, fechado: true, mensagem: `Não consigo agendar: ${schedule.motivo}.` };
  const minute = minutosDoDia(cleanHora);
  if (minute < schedule.start || minute >= schedule.end) {
    return { ok: false, fora_do_expediente: true, mensagem: `Esse horário fica fora do expediente (${schedule.dayCfg.start} às ${schedule.dayCfg.end}).` };
  }
  if (schedule.breakStart !== null && minute >= schedule.breakStart && minute < schedule.breakEnd) {
    return { ok: false, em_pausa: true, mensagem: `Esse horário fica durante a pausa (${schedule.dayCfg.breakStart} às ${schedule.dayCfg.breakEnd}).` };
  }
  if (schedule.holiday && minute >= schedule.holidayStart && minute < schedule.holidayEnd) {
    return { ok: false, folga_parcial: true, mensagem: `A oficina estará fechada nesse horário${schedule.holiday.reason ? ` (${schedule.holiday.reason})` : ''}.` };
  }

  const startsAt = new Date(`${cleanDate}T${cleanHora}:00-03:00`);
  if (cleanDate === hojeEmSaoPaulo() && startsAt.getTime() <= Date.now()) {
    return { ok: false, mensagem: 'Esse horário já passou. Escolha um horário futuro.' };
  }
  const { data: sameSlot, error: slotError } = await supabase
    .from('appointments')
    .select('id,status')
    .eq('starts_at', startsAt.toISOString())
    .limit(20);
  if (slotError) {
    logWarn('Agendamento', `Não foi possível verificar conflitos de horário: ${slotError.message}`);
    return { ok: false, indisponivel: true, mensagem: 'Não consegui confirmar se esse horário está disponível. Tente novamente em instantes.' };
  }
  if ((sameSlot || []).some((appointment) => !['cancelado', 'concluido'].includes(String(appointment.status || '').toLowerCase()))) {
    return { ok: false, ocupado: true, mensagem: 'Esse horário acabou de ficar ocupado. Escolha outro horário dentro do expediente.' };
  }

  const { data: created, error } = await supabase
    .from('appointments')
    .insert({
      title: cleanService,
      service_type: cleanService,
      customer_name: cleanName,
      contact_phone: phone || null,
      vehicle_plate: cleanPlate || null,
      starts_at: startsAt.toISOString(),
      notes: cleanNotes || null,
      status: 'novo',
      details: { data: cleanDate, hora: cleanHora, servico: cleanService, origem: 'whatsapp' },
    })
    .select('id')
    .single();

  if (error) {
    logWarn('Agendamento', `Falha ao gravar agendamento: ${error.message}`);
    return { ok: false, erro: 'Não foi possível concluir o agendamento.' };
  }

  logAction('Agendamento', `${cleanName} · ${cleanService} em ${cleanDate} ${cleanHora}`);
  const ownerAlerted = await notifyOwner('appointment', {
    nome: cleanName,
    telefone: phone,
    servico: cleanService,
    data: cleanDate,
    hora: cleanHora,
    placa: cleanPlate || '—',
  }, `📅 *Novo Agendamento via WhatsApp*\n` +
    `Cliente: ${cleanName} (${phone})\n` +
    `Serviço: ${cleanService}\n` +
    `Data: ${cleanDate} (${cleanHora})` +
      (cleanPlate ? `\nPlaca: ${cleanPlate}` : ''));

  return { ok: true, id: created?.id, data: cleanDate, hora: cleanHora, servico: cleanService, nome: cleanName, aviso_oficina: ownerAlerted };
}

export async function verificarOficinaFechadaAgora() {
  try {
    const [{ details: hor, error: horError }, botCfg] = await Promise.all([
      obterConfiguracaoHorarios(),
      getBotSessionRuntimeConfig(),
    ]);

    if (horError || !botCfg) {
      const reason = horError?.message || 'configuração do bot indisponível';
      logWarn('Horário', `Não foi possível verificar o horário de funcionamento: ${reason}`);
      return { fechada: false, indisponivel: true };
    }

    if (!Array.isArray(hor?.days) || hor.days.length === 0) {
      logWarn('Horário', 'Nenhum expediente semanal está configurado; mensagens ficam bloqueadas até validar o horário.');
      return { fechada: false, indisponivel: true };
    }
    const nowBr = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
    const ymd = `${nowBr.getFullYear()}-${String(nowBr.getMonth() + 1).padStart(2, '0')}-${String(nowBr.getDate()).padStart(2, '0')}`;
    const nowMin = nowBr.getHours() * 60 + nowBr.getMinutes();

    const holidays = Array.isArray(hor.holidays) ? hor.holidays : [];
    const holiday = holidays.find((h) => h.date === ymd);
    let isClosed = false;

    if (holiday) {
      if (holiday.allDay) {
        isClosed = true;
      } else {
        const holidayStart = minutosDoDia(holiday.startTime);
        const holidayEnd = minutosDoDia(holiday.endTime);
        if (holidayStart === null || holidayEnd === null || holidayStart >= holidayEnd) {
          logWarn('Horário', `Folga parcial inválida em ${ymd}; resposta da IA bloqueada.`);
          return { fechada: false, indisponivel: true };
        }
        if (nowMin >= holidayStart && nowMin < holidayEnd) isClosed = true;
      }
    }

    if (!isClosed && Array.isArray(hor.days)) {
      const keyOrder = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sab'];
      const saoPauloWeekday = new Date(`${ymd}T00:00:00.000Z`).getUTCDay();
      const dayCfg = hor.days.find((d) => d.key === keyOrder[saoPauloWeekday]);
      if (!dayCfg) {
        logWarn('Horário', `Expediente não configurado para ${keyOrder[saoPauloWeekday]}; resposta da IA bloqueada.`);
        return { fechada: false, indisponivel: true };
      } else {
        if (!dayCfg.open) {
          isClosed = true;
        } else {
          const startMin = minutosDoDia(dayCfg.start);
          const endMin = minutosDoDia(dayCfg.end);
          if (startMin === null || endMin === null || startMin >= endMin) {
            logWarn('Horário', `Expediente inválido para ${dayKey}; resposta da IA bloqueada.`);
            return { fechada: false, indisponivel: true };
          }
          if (nowMin < startMin || nowMin >= endMin) {
            isClosed = true;
          } else if (
            dayCfg.hasBreak &&
            minutosDoDia(dayCfg.breakStart) !== null &&
            minutosDoDia(dayCfg.breakEnd) !== null &&
            nowMin >= minutosDoDia(dayCfg.breakStart) &&
            nowMin < minutosDoDia(dayCfg.breakEnd)
          ) {
            isClosed = true;
          } else if (dayCfg.hasBreak && (
            minutosDoDia(dayCfg.breakStart) === null ||
            minutosDoDia(dayCfg.breakEnd) === null ||
            minutosDoDia(dayCfg.breakStart) >= minutosDoDia(dayCfg.breakEnd) ||
            minutosDoDia(dayCfg.breakStart) < startMin ||
            minutosDoDia(dayCfg.breakEnd) > endMin
          )) {
            logWarn('Horário', `Pausa inválida para ${dayKey}; resposta da IA bloqueada.`);
            return { fechada: false, indisponivel: true };
          }
        }
      }
    }

    return {
      fechada: isClosed,
      responder: botCfg?.closed_auto_reply_enabled !== false,
      botConfig: botCfg,
      mensagem:
        botCfg?.closed_auto_reply_message ||
        'Olá! 👋 No momento a *Benittes Oficina Mecânica* está fechada. Assim que retomarmos o atendimento, responderemos sua mensagem!',
    };
  } catch {
    return { fechada: false, indisponivel: true };
  }
}

export async function chamarAtendente({ motivo = 'Solicitação do cliente' }, context = {}) {
  const phone = String(context.telefone || '').replace(/\D/g, '');
  logWarn('Atendente', `Cliente ${phone || 'desconhecido'} solicitou atendimento humano: ${motivo}`);
  const ownerAlerted = await notifyOwner('human', {
    nome: context.nome || phone || 'Não identificado',
    telefone: phone || '—',
    motivo,
  }, `🙋 *Atendimento Humano Solicitado*\n` +
    `Cliente: ${context.nome || phone || 'Não identificado'}\n` +
    `Telefone: ${phone || '—'}\n` +
      `Motivo: ${motivo}`);
  if (!ownerAlerted) {
    return { ok: false, encaminhado: false, erro: 'Não consegui enviar o pedido à equipe agora. Informe que o encaminhamento não foi confirmado e forneça o contato oficial da oficina.' };
  }
  const aiPaused = phone ? await pausarIaParaContato(phone, 120) : false;
  return {
    ok: true,
    encaminhado: true,
    aviso_oficina: true,
    ia_pausada: aiPaused,
    pausado_minutos: aiPaused ? 120 : 0,
    aviso: aiPaused ? null : 'A equipe recebeu o pedido, mas não consegui pausar as respostas automáticas.',
  };
}

export const ferramentasSchema = [
  {
    type: 'function',
    function: {
      name: 'listarServicos',
      description: 'Consulte o catálogo de serviços ativos somente se a pessoa pedir os serviços oferecidos ou perguntar o preço/valor de algum serviço. Não use para saudações, dúvidas gerais ou diagnóstico visual sem pedido de preço.',
      parameters: {
        type: 'object',
        properties: {
          categoria: { type: 'string', description: 'Filtro opcional de categoria (ex: Freios, Óleo, Revisão).' },
          nome_servico: { type: 'string', description: 'Nome do serviço perguntado, se informado.' },
          marca: { type: 'string', description: 'Marca do veículo para buscar uma tarifa específica.' },
          modelo: { type: 'string', description: 'Modelo do veículo para buscar uma tarifa específica.' },
          ano: { type: 'integer', description: 'Ano do veículo para buscar a tarifa correta.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'consultarEstabelecimento',
      description: 'Consulta endereço, telefone, horários de funcionamento, pausas e folgas da oficina.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'consultarStatusOS',
      description: 'Consulta o status de Ordens de Serviço e Orçamentos do cliente pelo número ou placa.',
      parameters: {
        type: 'object',
        properties: {
          placa: { type: 'string', description: 'Placa opcional do veículo.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'responderOrcamento',
      description: 'Registra a aprovação ou recusa do cliente para uma Ordem de Serviço ou Orçamento pendente.',
      parameters: {
        type: 'object',
        properties: {
          decisao: { type: 'string', enum: ['aprovado', 'recusado'], description: 'aprovado se o cliente aceitou, recusado se recusou.' },
          placa: { type: 'string', description: 'Placa opcional se mencionada.' },
          servico: { type: 'string', description: 'Nome/título da OS ou serviço específico que a pessoa identificou, se informado.' },
          motivo: { type: 'string', description: 'Motivo opcional em caso de recusa.' },
        },
        required: ['decisao'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'consultarHorarios',
      description: 'Consulta horários disponíveis na oficina para uma data (YYYY-MM-DD).',
      parameters: {
        type: 'object',
        properties: {
          data: { type: 'string', description: 'Data no formato YYYY-MM-DD.' },
        },
        required: ['data'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'agendarVisita',
      description: 'Agenda uma visita/serviço na oficina para qualquer horário dentro do funcionamento (não precisa exigir horário exato).',
      parameters: {
        type: 'object',
        properties: {
          nome: { type: 'string' },
          servico: { type: 'string' },
          data: { type: 'string', description: 'YYYY-MM-DD' },
          hora: { type: 'string', description: 'HH:MM opcional (padrão 09:00 se cliente não informar)' },
          placa: { type: 'string' },
          observacoes: { type: 'string' },
        },
        required: ['nome', 'servico', 'data'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'chamarAtendente',
      description: 'Transfere a conversa para um atendente humano da oficina e pausa a IA.',
      parameters: {
        type: 'object',
        properties: {
          motivo: { type: 'string' },
        },
      },
    },
  },
];

export async function executarFerramenta(nome, args = {}, context = {}) {
  const startedAt = performance.now();
  try {
    switch (nome) {
      case 'listarServicos':
        return await listarServicos(args);
      case 'consultarEstabelecimento':
        return await consultarEstabelecimento();
      case 'consultarStatusOS':
        return await consultarStatusOS(args, context);
      case 'responderOrcamento':
        return await responderOrcamento(args, context);
      case 'consultarHorarios':
        return await consultarHorarios(args);
      case 'agendarVisita':
        return await agendarVisita(args, context);
      case 'chamarAtendente':
        return await chamarAtendente(args, context);
      default:
        return { ok: false, erro: `Ferramenta desconhecida: ${nome}` };
    }
  } finally {
    logLatency(`Ferramenta ${nome || 'desconhecida'} (total)`, performance.now() - startedAt);
  }
}
