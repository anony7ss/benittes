import { supabase } from './supabase.js';
import config from './config.js';
import { obterVariacoesTelefone, normalizarTelefoneBR } from './phone-utils.js';
import { getBotSessionRuntimeConfig, pausarIaParaContato } from './web-sync.js';
import { reactToMessage } from './queue.js';
import { logAction, logInfo, logLatency, logWarn } from './terminal.js';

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

async function notifyOwner(type, values, fallback, dedupeKey = null) {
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
    const clientPhone = normalizarTelefoneBR(values?.telefone || '');
    if (type === 'quote' && clientPhone && phoneMatchesVariations(ownerPhone, obterVariacoesTelefone(clientPhone))) return false;
    const message = applyMessageTemplate(botCfg?.[category.template], { oficina: config.workshopName, ...values }) || fallback;
    if (!message) return false;
    const { error } = await supabase.from('whatsapp_outbox').insert({
      phone: ownerPhone,
      message,
      kind: category.kind,
      status: 'pending',
      ...(dedupeKey ? { dedupe_key: dedupeKey } : {}),
    });
    if (error) {
      if (dedupeKey && error.code === '23505') return true;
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
  const allServices = data?.services || [];
  let filtered = allServices
    .filter((service) => !catFilter || normalizeCatalogText(service.category).includes(catFilter))
    .filter((service) => !serviceFilter || normalizeCatalogText(service.name).includes(serviceFilter));

  if (filtered.length === 0 && serviceFilter) {
    const stopWords = new Set(['de', 'do', 'da', 'dos', 'das', 'e', 'com', 'para', 'no', 'na', 'em', 'o', 'a']);
    const words = serviceFilter.split(/\s+/).filter((w) => w.length >= 2 && !stopWords.has(w));
    if (words.length > 0) {
      filtered = allServices
        .filter((service) => !catFilter || normalizeCatalogText(service.category).includes(catFilter))
        .filter((service) => {
          const hay = normalizeCatalogText(`${service.name || ''} ${service.category || ''}`);
          return words.every((w) => hay.includes(w));
        });
    }
  }

  const list = filtered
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
    .in('key', ['estabelecimento', 'horarios', 'bot_extras']);
  if (error) {
    logWarn('Estabelecimento', `Falha ao consultar configurações: ${error.message}`);
    return { ok: false, indisponivel: true, mensagem: 'Não consegui consultar os dados da oficina agora.' };
  }

  const map = new Map((data || []).map((r) => [r.key, r.value?.details || {}]));
  const est = map.get('estabelecimento') || {};
  const hor = map.get('horarios') || {};
  const extras = map.get('bot_extras') || {};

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
    informacoes_comerciais:
      extras.commercial_info_enabled !== false && typeof extras.commercial_info === 'string' && extras.commercial_info.trim()
        ? extras.commercial_info.trim()
        : null,
    horarios: dias,
    folgas_proximas: Array.isArray(hor.holidays) ? hor.holidays.slice(0, 5) : [],
  };
}

export async function consultarStatusOS({ placa = '' }, context = {}) {
  const phone = String(context.telefone || '').replace(/\D/g, '');
  const variations = phone ? obterVariacoesTelefone(phone) : [];
  const cleanPlaca = String(placa || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!variations.length) return { ok: true, ordens_de_servico: [], orcamentos: [], agendamentos: [], encontrou: false };

  const [ordersResult, quotesResult, appointmentsResult] = await Promise.all([
    supabase.from('work_orders').select('phone,reference,vehicle_plate,total,status,details').in('phone', variations).order('created_at', { ascending: false }).limit(100),
    supabase.from('quotes').select('phone,reference,vehicle_plate,total,status,details,valid_until').in('phone', variations).order('created_at', { ascending: false }).limit(100),
    supabase.from('appointments').select('id,title,service_type,contact_phone,vehicle_plate,starts_at,status').in('contact_phone', variations).neq('status', 'cancelado').order('starts_at', { ascending: true }).limit(50),
  ]);
  if (ordersResult.error || quotesResult.error) {
    const error = ordersResult.error || quotesResult.error;
    logWarn('Status', `Falha ao consultar ordens/orçamentos: ${error.message || 'erro desconhecido'}`);
    return { ok: false, indisponivel: true, encontrou: false, mensagem: 'Não foi possível consultar o andamento agora.' };
  }

  const matchRow = (row) => {
    const rowPlate = String(row.vehicle_plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return phoneMatchesVariations(row.phone, variations) && (!cleanPlaca || rowPlate === cleanPlaca);
  };
  const baseUrl = String(config.publicSiteUrl || 'https://benittesoficina.com.br').replace(/\/$/, '');
  const ordens = (ordersResult.data || []).filter(matchRow).slice(0, 5).map((row) => ({
    tipo: 'Ordem de Serviço', servico: row.reference, placa: row.vehicle_plate || 'Não informada',
    valor: positiveAmount(row.total) ? moneyBR(row.total) : null,
    status: STATUS_LABELS[row.status] || row.status,
  }));
  const orcamentos = (quotesResult.data || []).filter(matchRow).slice(0, 5).map((row) => {
    const token = String(row.details?.public_short_token || '');
    const fichaUrl = /^(?:[A-Za-z0-9_-]{10}|[A-Za-z0-9_-]{22})$/.test(token) ? `${baseUrl}/f/${token}` : null;
    return {
      tipo: 'Orçamento', servico: row.reference, placa: row.vehicle_plate || 'Não informada',
      valor: positiveAmount(row.total) ? moneyBR(row.total) : null,
      status: STATUS_LABELS[row.status] || row.status,
      aprovacao: row.details?.aprovacao || (row.status === 'concluido' ? 'aprovado' : row.status === 'cancelado' ? 'recusado' : 'pendente'),
      validade: row.valid_until || row.details?.validade || null,
      ...(fichaUrl ? { ficha_url: fichaUrl } : {}),
    };
  });
  const agendamentos = (appointmentsResult.data || [])
    .filter((row) => {
      const rowPlate = String(row.vehicle_plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      return phoneMatchesVariations(row.contact_phone, variations) && (!cleanPlaca || rowPlate === cleanPlaca);
    })
    .slice(0, 5)
    .map((row) => {
      const dt = new Date(row.starts_at);
      const dataStr = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric' }).format(dt);
      const horaStr = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(dt);
      return {
        servico: row.service_type || row.title,
        placa: row.vehicle_plate || 'Não informada',
        data: dataStr,
        hora: horaStr,
        status: STATUS_LABELS[row.status] || row.status,
      };
    });
  return {
    ok: true,
    ordens_de_servico: ordens,
    orcamentos,
    agendamentos,
    encontrou: ordens.length > 0 || orcamentos.length > 0 || agendamentos.length > 0,
  };
}

function phoneMatchesQuotePhone(rawPhone, phone) {
  const targetVariants = new Set(obterVariacoesTelefone(phone));
  return obterVariacoesTelefone(rawPhone).some((variant) => targetVariants.has(variant));
}

function matchesQuoteDescription(row, service) {
  const wanted = normalizeCatalogText(service);
  if (!wanted) return true;
  const itemNames = Array.isArray(row.details?.items) ? row.details.items.map((item) => item?.name || '') : [];
  const available = normalizeCatalogText([row.reference || '', ...itemNames].join(' '));
  return wanted.split(/\s+/).filter(Boolean).every((word) => available.includes(word));
}

export async function responderOrcamento({ decisao, placa = '', servico = '', motivo = '' } = {}, context = {}) {
  const startedAt = performance.now();
  const phone = String(context.telefone || '').replace(/\D/g, '');
  if (phone.length < 10) return { ok: false, tipo: 'telefone_invalido' };
  const decision = String(decisao || '').toLowerCase();
  if (!['aprovado', 'recusado'].includes(decision)) return { ok: false, tipo: 'decisao_invalida' };

  const { data: rows, error } = await supabase.from('quotes')
    .select('id,reference,phone,vehicle_plate,total,status,details,valid_until,customer_name,client_id,vehicle_id,created_by,notes')
    .eq('status', 'aguardando')
    .in('phone', obterVariacoesTelefone(phone))
    .order('created_at', { ascending: false })
    .limit(500);
  if (error) {
    logWarn('Orçamento', `Falha ao localizar proposta pendente: ${error.message}`);
    return { ok: false, tipo: 'indisponivel' };
  }

  const cleanPlate = String(placa || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const cleanService = String(servico || '').trim();
  const pending = (rows || []).filter((row) => {
    const approval = String(row.details?.aprovacao || 'pendente').toLowerCase();
    if (['aprovado', 'recusado'].includes(approval) || !phoneMatchesQuotePhone(row.phone, phone)) return false;
    if (cleanPlate && String(row.vehicle_plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '') !== cleanPlate) return false;
    return matchesQuoteDescription(row, cleanService);
  });

  if (pending.length === 0) return { ok: false, tipo: 'nao_encontrado' };
  if (pending.length > 1) return { ok: false, tipo: 'ambiguo' };
  const quote = pending[0];
  const token = String(quote.details?.public_short_token || '');
  const fichaUrl = /^(?:[A-Za-z0-9_-]{10}|[A-Za-z0-9_-]{22})$/.test(token)
    ? `${String(config.publicSiteUrl || 'https://benittesoficina.com.br').replace(/\/$/, '')}/f/${token}`
    : null;

  const { data, error: responseError } = await supabase.rpc('respond_to_whatsapp_quote', {
    p_quote_id: quote.id,
    p_phone: phone,
    p_decision: decision,
    p_reason: String(motivo || '').trim().slice(0, 500) || null,
  });
  logLatency('Orçamento / registrar resposta', performance.now() - startedAt);
  if (responseError) {
    logWarn('Orçamento', `Falha ao registrar decisão: ${responseError.message}`);
    return { ok: false, tipo: 'indisponivel' };
  }
  if (!data?.ok) {
    if (data?.conflict) return { ok: false, tipo: 'ja_respondido', decisao_registrada: data.decision };
    if (data?.expired) return { ok: false, tipo: 'expirado' };
    if (data?.invalid_price) return { ok: false, tipo: 'valor_pendente' };
    if (data?.not_pending || data?.not_found) return { ok: false, tipo: 'nao_encontrado' };
    return { ok: false, tipo: 'indisponivel' };
  }

  const finalQuote = data.quote || quote;
  const result = {
    ok: true,
    ja_registrada: data.already_processed === true,
    decisao: decision,
    servico: finalQuote.reference || quote.reference,
    placa: finalQuote.vehicle_plate || quote.vehicle_plate,
    valor: positiveAmount(finalQuote.total ?? quote.total) ? moneyBR(finalQuote.total ?? quote.total) : null,
    os_criada: Boolean(data.work_order?.id),
    os_reference: data.work_order?.reference || null,
    os_automatica_desativada: data.work_order_disabled === true,
    ficha_url: fichaUrl,
  };

  if (!result.ja_registrada) {
    const valueData = {
      orcamento_id: quote.id,
      nome: quote.customer_name || phone,
      telefone: phone,
      placa: quote.vehicle_plate || '—',
      servico: quote.reference,
      valor: result.valor || 'A definir',
      decisao: decision === 'aprovado' ? 'APROVADO ✅' : 'RECUSADO ❌',
    };
    await notifyOwner('quote', valueData,
      `Resposta ao orçamento\nCliente: ${valueData.nome}\nServiço: ${valueData.servico}\nDecisão: ${valueData.decisao}`,
      `quote-response:${quote.id}:${decision}`);
    logAction('Orçamento', `${quote.reference} (${quote.vehicle_plate || phone}) -> ${decision.toUpperCase()}${result.os_criada ? `; OS ${result.os_reference || ''} criada` : ''}`);
  }
  return result;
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
  const windowStart = new Date(startsAt.getTime() - 29 * 60 * 1000).toISOString();
  const windowEnd = new Date(startsAt.getTime() + 29 * 60 * 1000).toISOString();
  const { data: sameSlot, error: slotError } = await supabase
    .from('appointments')
    .select('id,status')
    .gte('starts_at', windowStart)
    .lte('starts_at', windowEnd)
    .limit(20);
  if (slotError) {
    logWarn('Agendamento', `Não foi possível verificar conflitos de horário: ${slotError.message}`);
    return { ok: false, indisponivel: true, mensagem: 'Não consegui confirmar se esse horário está disponível. Tente novamente em instantes.' };
  }
  if ((sameSlot || []).some((appointment) => !['cancelado', 'concluido'].includes(String(appointment.status || '').toLowerCase()))) {
    return { ok: false, ocupado: true, mensagem: 'Esse horário (ou um horário muito próximo) acabou de ficar ocupado. Escolha outro horário dentro do expediente.' };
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

export async function cancelarAgendamento({ data = '', placa = '', motivo = '' } = {}, context = {}) {
  const phone = String(context.telefone || '').replace(/\D/g, '');
  const variations = phone ? obterVariacoesTelefone(phone) : [];
  if (!variations.length) return { ok: false, mensagem: 'Não identifiquei seu número para localizar o agendamento.' };
  const cleanPlate = String(placa || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

  const { data: rows, error } = await supabase
    .from('appointments')
    .select('id,title,service_type,vehicle_plate,starts_at,status,contact_phone,notes')
    .in('contact_phone', variations)
    .not('status', 'in', '("cancelado","concluido")')
    .order('starts_at', { ascending: true })
    .limit(20);
  if (error) {
    logWarn('Agendamento', `Falha ao buscar agendamento para cancelar: ${error.message}`);
    return { ok: false, indisponivel: true, mensagem: 'Não consegui consultar seus agendamentos agora.' };
  }

  const matches = (rows || []).filter((row) => {
    if (!phoneMatchesVariations(row.contact_phone, variations)) return false;
    if (cleanPlate && String(row.vehicle_plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '') !== cleanPlate) return false;
    if (data && dataISOValida(data)) {
      const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(row.starts_at));
      if (ymd !== data) return false;
    }
    return true;
  });

  if (matches.length === 0) return { ok: false, nao_encontrado: true, mensagem: 'Não encontrei nenhum agendamento ativo para cancelar neste número.' };
  if (matches.length > 1) return { ok: false, ambiguo: true, mensagem: 'Encontrei mais de um agendamento ativo. Informe a data ou a placa do veículo.' };

  const target = matches[0];
  const reasonText = String(motivo || '').trim().slice(0, 300);
  const nextNotes = [target.notes, reasonText ? `Cancelado via WhatsApp: ${reasonText}` : 'Cancelado via WhatsApp'].filter(Boolean).join('\n');
  const { error: updateError } = await supabase
    .from('appointments')
    .update({ status: 'cancelado', notes: nextNotes })
    .eq('id', target.id);
  if (updateError) {
    logWarn('Agendamento', `Falha ao cancelar agendamento: ${updateError.message}`);
    return { ok: false, mensagem: 'Não consegui cancelar o agendamento agora.' };
  }

  const dt = new Date(target.starts_at);
  const dataStr = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric' }).format(dt);
  const horaStr = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(dt);
  logAction('Agendamento', `Cancelado via WhatsApp: ${target.service_type || target.title} (${dataStr} ${horaStr})`);
  return { ok: true, servico: target.service_type || target.title, data: dataStr, hora: horaStr };
}

export async function remarcarAgendamento({ data_atual = '', nova_data, nova_hora = '09:00', placa = '', servico = '' } = {}, context = {}) {
  const phone = String(context.telefone || '').replace(/\D/g, '');
  const variations = phone ? obterVariacoesTelefone(phone) : [];
  if (!variations.length) return { ok: false, mensagem: 'Não identifiquei seu número para localizar o agendamento.' };
  const cleanNewDate = String(nova_data || '').trim();
  const cleanNewHora = String(nova_hora || '').trim() || '09:00';
  if (!dataISOValida(cleanNewDate) || !/^\d{2}:\d{2}$/.test(cleanNewHora) || minutosDoDia(cleanNewHora) === null) {
    return { ok: false, mensagem: 'Nova data ou horário inválido.' };
  }
  if (cleanNewDate < hojeEmSaoPaulo()) return { ok: false, mensagem: 'A nova data já passou. Informe uma data futura.' };

  const schedule = await obterExpediente(cleanNewDate);
  if (!schedule.ok) return { ok: false, indisponivel: schedule.indisponivel, mensagem: schedule.erro };
  if (schedule.fechado) return { ok: false, fechado: true, mensagem: `Não consigo remarcar: ${schedule.motivo}.` };
  const minute = minutosDoDia(cleanNewHora);
  if (minute < schedule.start || minute >= schedule.end) {
    return { ok: false, fora_do_expediente: true, mensagem: `Esse horário fica fora do expediente (${schedule.dayCfg.start} às ${schedule.dayCfg.end}).` };
  }
  if (schedule.breakStart !== null && minute >= schedule.breakStart && minute < schedule.breakEnd) {
    return { ok: false, em_pausa: true, mensagem: `Esse horário fica durante a pausa (${schedule.dayCfg.breakStart} às ${schedule.dayCfg.breakEnd}).` };
  }
  if (schedule.holiday && minute >= schedule.holidayStart && minute < schedule.holidayEnd) {
    return { ok: false, folga_parcial: true, mensagem: `A oficina estará fechada nesse horário.` };
  }

  const startsAt = new Date(`${cleanNewDate}T${cleanNewHora}:00-03:00`);
  if (cleanNewDate === hojeEmSaoPaulo() && startsAt.getTime() <= Date.now()) {
    return { ok: false, mensagem: 'Esse horário já passou. Escolha um horário futuro.' };
  }

  const cleanPlate = String(placa || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const { data: rows, error } = await supabase
    .from('appointments')
    .select('id,title,service_type,vehicle_plate,starts_at,status,contact_phone,details')
    .in('contact_phone', variations)
    .not('status', 'in', '("cancelado","concluido")')
    .order('starts_at', { ascending: true })
    .limit(20);
  if (error) {
    logWarn('Agendamento', `Falha ao buscar agendamento para remarcar: ${error.message}`);
    return { ok: false, indisponivel: true, mensagem: 'Não consegui consultar seus agendamentos agora.' };
  }

  const matches = (rows || []).filter((row) => {
    if (!phoneMatchesVariations(row.contact_phone, variations)) return false;
    if (cleanPlate && String(row.vehicle_plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '') !== cleanPlate) return false;
    if (data_atual && dataISOValida(data_atual)) {
      const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(row.starts_at));
      if (ymd !== data_atual) return false;
    }
    return true;
  });

  if (matches.length === 0) return { ok: false, nao_encontrado: true, mensagem: 'Não encontrei um agendamento ativo neste número para remarcar.' };
  if (matches.length > 1) return { ok: false, ambiguo: true, mensagem: 'Encontrei mais de um agendamento ativo. Informe a data atual ou a placa do veículo.' };

  const target = matches[0];
  const windowStart = new Date(startsAt.getTime() - 29 * 60 * 1000).toISOString();
  const windowEnd = new Date(startsAt.getTime() + 29 * 60 * 1000).toISOString();
  const { data: sameSlot, error: slotError } = await supabase
    .from('appointments')
    .select('id,status')
    .gte('starts_at', windowStart)
    .lte('starts_at', windowEnd)
    .limit(20);
  if (slotError) {
    return { ok: false, indisponivel: true, mensagem: 'Não consegui confirmar a disponibilidade do novo horário.' };
  }
  if ((sameSlot || []).some((a) => a.id !== target.id && !['cancelado', 'concluido'].includes(String(a.status || '').toLowerCase()))) {
    return { ok: false, ocupado: true, mensagem: 'Esse novo horário já está ocupado. Escolha outro horário.' };
  }

  const cleanService = String(servico || '').trim().slice(0, 180);
  const nextDetails = {
    ...(target.details || {}),
    data: cleanNewDate,
    hora: cleanNewHora,
    ...(cleanService ? { servico: cleanService } : {}),
  };
  const updatePayload = {
    starts_at: startsAt.toISOString(),
    details: nextDetails,
    ...(cleanService ? { title: cleanService, service_type: cleanService } : {}),
  };
  const { error: updateError } = await supabase
    .from('appointments')
    .update(updatePayload)
    .eq('id', target.id);
  if (updateError) {
    logWarn('Agendamento', `Falha ao remarcar agendamento: ${updateError.message}`);
    return { ok: false, mensagem: 'Não consegui remarcar o agendamento agora.' };
  }

  const finalService = cleanService || target.service_type || target.title;
  logAction('Agendamento', `Remarcado via WhatsApp: ${finalService} -> ${cleanNewDate} ${cleanNewHora}`);
  return { ok: true, servico: finalService, nova_data: cleanNewDate, nova_hora: cleanNewHora };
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
    let closeReason = 'fechada';
    let returnTime = null;

    if (holiday) {
      if (holiday.allDay) {
        isClosed = true;
        closeReason = 'folga';
      } else {
        const holidayStart = minutosDoDia(holiday.startTime);
        const holidayEnd = minutosDoDia(holiday.endTime);
        if (holidayStart === null || holidayEnd === null || holidayStart >= holidayEnd) {
          logWarn('Horário', `Folga parcial inválida em ${ymd}; resposta da IA bloqueada.`);
          return { fechada: false, indisponivel: true };
        }
        if (nowMin >= holidayStart && nowMin < holidayEnd) {
          isClosed = true;
          closeReason = 'folga';
          returnTime = holiday.endTime;
        }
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
          closeReason = 'fechada';
        } else {
          const startMin = minutosDoDia(dayCfg.start);
          const endMin = minutosDoDia(dayCfg.end);
          if (startMin === null || endMin === null || startMin >= endMin) {
            logWarn('Horário', `Expediente inválido para ${dayCfg.key || keyOrder[saoPauloWeekday]}; resposta da IA bloqueada.`);
            return { fechada: false, indisponivel: true };
          }
          if (nowMin < startMin || nowMin >= endMin) {
            isClosed = true;
            closeReason = 'fechada';
            if (nowMin < startMin) returnTime = dayCfg.start;
          } else if (
            dayCfg.hasBreak &&
            minutosDoDia(dayCfg.breakStart) !== null &&
            minutosDoDia(dayCfg.breakEnd) !== null &&
            nowMin >= minutosDoDia(dayCfg.breakStart) &&
            nowMin < minutosDoDia(dayCfg.breakEnd)
          ) {
            isClosed = true;
            closeReason = 'pausa';
            returnTime = dayCfg.breakEnd;
          } else if (dayCfg.hasBreak && (
            minutosDoDia(dayCfg.breakStart) === null ||
            minutosDoDia(dayCfg.breakEnd) === null ||
            minutosDoDia(dayCfg.breakStart) >= minutosDoDia(dayCfg.breakEnd) ||
            minutosDoDia(dayCfg.breakStart) < startMin ||
            minutosDoDia(dayCfg.breakEnd) > endMin
          )) {
            logWarn('Horário', `Pausa inválida para ${dayCfg.key || keyOrder[saoPauloWeekday]}; resposta da IA bloqueada.`);
            return { fechada: false, indisponivel: true };
          }
        }
      }
    }

    const defaultClosedMsg = closeReason === 'pausa' && returnTime
      ? `Olá! No momento estamos em horário de pausa na *${config.workshopName}* e retornamos às *${returnTime}*. Assim que voltarmos, respondemos sua mensagem! 👋`
      : returnTime
        ? `Olá! No momento a *${config.workshopName}* está fechada. Retomamos o atendimento às *${returnTime}* e já responderemos sua mensagem! 👋`
        : `Olá! No momento a *${config.workshopName}* está fechada. Assim que retomarmos o atendimento, responderemos sua mensagem! 👋`;

    const configuredMsg = String(botCfg?.closed_auto_reply_message || '').trim();
    const isDefaultConfigured = configuredMsg.startsWith('Olá! 👋 No momento a *Benittes Oficina Mecânica* está fechada.');
    const rawMsg = (!configuredMsg || (closeReason === 'pausa' && isDefaultConfigured))
      ? defaultClosedMsg
      : configuredMsg;

    const finalMsg = applyMessageTemplate(rawMsg, {
      oficina: config.workshopName,
      horario: returnTime || '',
      volta: returnTime || '',
    });

    return {
      fechada: isClosed,
      motivo: closeReason,
      voltaAs: returnTime,
      responder: botCfg?.closed_auto_reply_enabled !== false,
      botConfig: botCfg,
      mensagem: finalMsg || defaultClosedMsg,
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
      description: 'Consulta endereço, telefone, horários de funcionamento, pausas, folgas, garantia e informações comerciais (formas de pagamento, parcelamento, peças, guincho) da oficina.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'consultarStatusOS',
      description: 'Consulta em tempo real o status de Ordens de Serviço, orçamentos (com link da ficha online) e agendamentos ativos do cliente pelo número ou placa.',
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
      description: 'Registra a aprovação ou recusa de um orçamento que está aguardando resposta do mesmo número de WhatsApp. Use somente após uma decisão explícita do cliente.',
      parameters: {
        type: 'object',
        properties: {
          decisao: { type: 'string', enum: ['aprovado', 'recusado'] },
          placa: { type: 'string', description: 'Placa, se o cliente identificou um orçamento específico.' },
          servico: { type: 'string', description: 'Serviço ou título, se o cliente identificou um orçamento específico.' },
          motivo: { type: 'string', description: 'Motivo da recusa, se o cliente informou.' },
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
      description: 'Agenda uma visita, avaliação ou diagnóstico na oficina para qualquer horário dentro do funcionamento, mesmo que o serviço ou problema não exista no catálogo (ex.: "Avaliação / Luz no painel", "Barulho no carro").',
      parameters: {
        type: 'object',
        properties: {
          nome: { type: 'string' },
          servico: { type: 'string', description: 'Motivo da visita, problema relatado ou serviço desejado (não precisa existir no catálogo).' },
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
      name: 'remarcarAgendamento',
      description: 'Remarca data/horário ou corrige o serviço/motivo de um agendamento ativo do cliente.',
      parameters: {
        type: 'object',
        properties: {
          data_atual: { type: 'string', description: 'Data atual do agendamento (YYYY-MM-DD), se informada.' },
          nova_data: { type: 'string', description: 'Nova data desejada (YYYY-MM-DD).' },
          nova_hora: { type: 'string', description: 'Novo horário desejado (HH:MM, padrão 09:00).' },
          placa: { type: 'string', description: 'Placa opcional se houver mais de um agendamento.' },
          servico: { type: 'string', description: 'Novo serviço ou motivo atualizado da visita, se o cliente corrigiu.' },
        },
        required: ['nova_data'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cancelarAgendamento',
      description: 'Cancela um agendamento ativo do cliente na oficina.',
      parameters: {
        type: 'object',
        properties: {
          data: { type: 'string', description: 'Data do agendamento (YYYY-MM-DD), se informada.' },
          placa: { type: 'string', description: 'Placa opcional se houver mais de um agendamento.' },
          motivo: { type: 'string', description: 'Motivo opcional do cancelamento.' },
        },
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
      case 'responderOrcamento': {
        const result = await responderOrcamento(args, context);
        if (result.ok && !result.ja_registrada && context.socket && context.messageKey) {
          void reactToMessage(context.socket, context.messageKey, result.decisao === 'aprovado' ? '✅' : '❌');
        }
        return result;
      }
      case 'consultarHorarios':
        return await consultarHorarios(args);
      case 'agendarVisita':
        return await agendarVisita(args, context);
      case 'remarcarAgendamento':
        return await remarcarAgendamento(args, context);
      case 'cancelarAgendamento':
        return await cancelarAgendamento(args, context);
      case 'chamarAtendente':
        return await chamarAtendente(args, context);
      default:
        return { ok: false, erro: `Ferramenta desconhecida: ${nome}` };
    }
  } finally {
    logLatency(`Ferramenta ${nome || 'desconhecida'} (total)`, performance.now() - startedAt);
  }
}
