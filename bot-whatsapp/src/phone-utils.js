import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';
import config from './config.js';
import { getSessionClientName, setSessionClientName } from './memory.js';
import { isSafeWhatsAppJid, sanitizeSearchTerm, sanitizeUntrustedText } from './security-utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Use the same persistent auth directory as whatsapp.js. Otherwise LID JID
// selection silently checks an empty local folder when the bot is hosted with
// WHATSAPP_AUTH_DIR, and sends through the wrong identifier after restart.
const authPath = process.env.WHATSAPP_AUTH_DIR
  ? path.resolve(process.env.WHATSAPP_AUTH_DIR)
  : path.resolve(__dirname, '../auth_info_baileys');

// Cliente Supabase dedicado para operações seguras de mapeamento
const supabase = (config.supabaseUrl && config.supabaseServiceRoleKey)
  ? createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
  : null;

// In-memory cache de mapeamento bidirecional LID <-> Telefone (carregado dinamicamente do Supabase)
const lidToPhoneMap = new Map();
const phoneToLidMap = new Map();
const knownNamesMap = new Map();
const MAX_PHONE_CACHE_ENTRIES = 5000;

function setBounded(map, key, value) {
  if (!key || value == null) return;
  map.set(key, value);
  while (map.size > MAX_PHONE_CACHE_ENTRIES) {
    map.delete(map.keys().next().value);
  }
}

/**
 * Extrai APENAS o primeiro nome do cliente, limpando emojis, sobrenomes e caracteres especiais.
 * Ex: "Gabriel Segurity" -> "Gabriel"
 *     "Maria Eduarda Silva" -> "Maria"
 *     "Benittes Oficina ✨" -> "Benittes"
 */
export function extrairPrimeiroNome(nome) {
  if (!nome || typeof nome !== 'string') return 'Cliente';
  const limpo = nome.trim();
  if (!limpo) return 'Cliente';

  // Se for número de telefone ou formato numérico (ex: +55..., 519999...)
  const apenasDigitos = limpo.replace(/\D/g, '');
  if (apenasDigitos.length >= 8 && limpo.replace(/[\d\s+\-().]/g, '').length === 0) {
    return 'Cliente';
  }

  // Divide por espaços, traços, pontos ou underscores
  const partes = limpo.split(/[\s_\-\.]+/);
  for (const parte of partes) {
    const apenasLetras = parte.replace(/[^a-zA-ZÀ-ÿ]/g, '');
    if (apenasLetras.length >= 2) {
      const genericos = ['cliente', 'user', 'usuario', 'whatsapp', 'você', 'voce', 'unknown', 'contato'];
      if (genericos.includes(apenasLetras.toLowerCase())) {
        return 'Cliente';
      }
      return apenasLetras.charAt(0).toUpperCase() + apenasLetras.slice(1).toLowerCase();
    }
  }

  return 'Cliente';
}

/**
 * Resolve o primeiro nome do cliente de forma inteligente e persistente:
 * 1. Usa pushName do WhatsApp se for um nome humano válido.
 * 2. Se pushName for nulo/genérico, busca na sessão ativa de memória.
 * 3. Se não estiver na memória, busca no cache em RAM indexado por telefone e LID.
 * 4. Se não estiver no cache, busca no Supabase (whatsapp_lid_mapping, clients, appointments).
 * 5. Salva na memória e no cache para nunca mais esquecer.
 */
export async function resolverNomeCliente(jid, phone, rawPushName = '') {
  const cleanJid = String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
  const cleanPhone = String(phone || '').replace(/\D/g, '');
  const primeiroNome = extrairPrimeiroNome(sanitizeUntrustedText(rawPushName, 120));

  // 1. Se o WhatsApp enviou um nome real válido
  if (primeiroNome && primeiroNome !== 'Cliente' && primeiroNome !== 'Contato') {
    if (cleanJid) {
      setBounded(knownNamesMap, cleanJid, primeiroNome);
      setSessionClientName(jid, primeiroNome);
    }
    if (cleanPhone) setBounded(knownNamesMap, cleanPhone, primeiroNome);
    return primeiroNome;
  }

  // 2. Tenta recuperar da sessão ativa na memória
  const nomeSessao = getSessionClientName(jid);
  if (nomeSessao && nomeSessao !== 'Cliente' && nomeSessao !== 'Contato') {
    return nomeSessao;
  }

  // 3. Tenta recuperar do cache em memória por telefone ou JID
  if (cleanPhone && knownNamesMap.has(cleanPhone)) {
    const n = knownNamesMap.get(cleanPhone);
    setSessionClientName(jid, n);
    return n;
  }
  if (cleanJid && knownNamesMap.has(cleanJid)) {
    const n = knownNamesMap.get(cleanJid);
    setSessionClientName(jid, n);
    return n;
  }

  // 4. Tenta recuperar do Supabase
  if (supabase) {
    try {
      // 4a. Busca na tabela whatsapp_lid_mapping
      if (cleanJid && isLid(jid)) {
        const { data: lidRow } = await supabase
          .from('whatsapp_lid_mapping')
          .select('name')
          .eq('lid', cleanJid)
          .maybeSingle();

        const nomeLid = extrairPrimeiroNome(lidRow?.name);
        if (nomeLid && nomeLid !== 'Cliente' && nomeLid !== 'Contato') {
          setBounded(knownNamesMap, cleanJid, nomeLid);
          if (cleanPhone) setBounded(knownNamesMap, cleanPhone, nomeLid);
          setSessionClientName(jid, nomeLid);
          return nomeLid;
        }
      }

      // 4b. Busca na tabela clients
      if (cleanPhone) {
        const phoneVariants = obterVariacoesTelefone(cleanPhone);
        if (phoneVariants.length === 0) return 'Cliente';

        // As duas fontes são independentes; consultar em paralelo reduz a
        // latência da primeira mensagem de um contato sem nome visível.
        const [{ data: clientRow }, { data: aptRow }] = await Promise.all([
          supabase
            .from('clients')
            .select('full_name')
            .in('phone', phoneVariants)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle(),
          supabase
            .from('appointments')
            .select('customer_name')
            .in('contact_phone', phoneVariants)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle(),
        ]);

        const nomeClient = extrairPrimeiroNome(clientRow?.full_name);
        if (nomeClient && nomeClient !== 'Cliente' && nomeClient !== 'Contato') {
          setBounded(knownNamesMap, cleanPhone, nomeClient);
          if (cleanJid) setBounded(knownNamesMap, cleanJid, nomeClient);
          setSessionClientName(jid, nomeClient);
          return nomeClient;
        }

        const nomeApt = extrairPrimeiroNome(aptRow?.customer_name);
        if (nomeApt && nomeApt !== 'Cliente' && nomeApt !== 'Contato') {
          setBounded(knownNamesMap, cleanPhone, nomeApt);
          if (cleanJid) setBounded(knownNamesMap, cleanJid, nomeApt);
          setSessionClientName(jid, nomeApt);
          return nomeApt;
        }
      }
    } catch {}
  }

  return 'Cliente';
}

export function obterVariacoesTelefone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits || digits.length < 8 || digits.length > 15) return [];

  const variants = new Set();
  variants.add(digits);

  let with55 = digits.startsWith('55') ? digits : `55${digits}`;
  let sem55 = digits.startsWith('55') ? digits.slice(2) : digits;

  variants.add(with55);
  variants.add(sem55);

  if (with55.length === 13 && with55[4] === '9') {
    // 55 51 9 89741970 -> 555189741970
    const sem9 = `${with55.slice(0, 4)}${with55.slice(5)}`;
    variants.add(sem9);
    variants.add(sem9.slice(2));
  } else if (with55.length === 12) {
    // 55 51 89741970 -> 5551989741970
    const com9 = `${with55.slice(0, 4)}9${with55.slice(4)}`;
    variants.add(com9);
    variants.add(com9.slice(2));
  }

  return Array.from(variants);
}

/**
 * Compara telefones sem usar sufixos arbitrários. As únicas equivalências
 * aceitas são as variantes brasileiras canônicas (com/sem DDI 55 e o nono
 * dígito), sempre preservando o DDD completo.
 */
export function telefonesCorrespondemBR(first, second) {
  const firstDigits = String(first || '').replace(/\D/g, '');
  const secondDigits = String(second || '').replace(/\D/g, '');
  if (!firstDigits || !secondDigits) return false;
  const firstVariants = obterVariacoesTelefone(firstDigits);
  const secondVariants = new Set(obterVariacoesTelefone(secondDigits));
  return firstVariants.length > 0 && firstVariants.some((value) => secondVariants.has(value));
}

/**
 * Carrega todos os mapeamentos existentes no banco de dados Supabase na inicialização
 */
export async function carregarMapeamentosBanco() {
  if (!supabase) return;
  try {
    const { data, error } = await supabase
      .from('whatsapp_lid_mapping')
      .select('lid, phone');
    if (!error && Array.isArray(data)) {
      for (const row of data) {
        const cleanL = String(row.lid || '').replace(/\D/g, '');
        const cleanP = String(row.phone || '').replace(/\D/g, '');
        if (/^\d{6,20}$/.test(cleanL) && obterVariacoesTelefone(cleanP).length > 0) {
          setBounded(lidToPhoneMap, cleanL, cleanP);
          const vars = obterVariacoesTelefone(cleanP);
          for (const v of vars) {
            setBounded(phoneToLidMap, v, cleanL);
          }
        }
      }
    }
  } catch {}
}
carregarMapeamentosBanco();

/**
 * Detecta se uma string representa um LID (Linked Device Identifier do WhatsApp Multi-Device)
 * e não um telefone padrão.
 */
export function isLid(jidOrDigits) {
  if (!jidOrDigits) return false;
  const str = String(jidOrDigits).trim();
  if (str.endsWith('@lid')) return true;
  const digits = str.replace(/\D/g, '');
  // WhatsApp LIDs têm tipicamente 14 a 16 dígitos e NÃO começam com 55 (DDI Brasil)
  return digits.length >= 14 && !digits.startsWith('55');
}

/**
 * Verifica se um telefone pertence a um cliente cadastrado da oficina
 * (possui cadastro em clients, agendamento em appointments ou ficha em anamnese).
 */
export async function isClienteComprovado(phone) {
  if (!supabase || !phone) return { comprovado: false };
  try {
    const clean = String(phone).replace(/\D/g, '');
    if (!clean) return { comprovado: false };
    const variants = obterVariacoesTelefone(clean);
    if (variants.length === 0) return { comprovado: false };

    // 1. Verifica na tabela clients
    const { data: cData } = await supabase
      .from('clients')
      .select('id, full_name')
      .in('phone', variants)
      .limit(1)
      .maybeSingle();

    if (cData?.id) {
      return { comprovado: true, name: cData.full_name || null };
    }

    // 2. Verifica na tabela appointments
    const { data: aData } = await supabase
      .from('appointments')
      .select('id, customer_name')
      .in('contact_phone', variants)
      .limit(1)
      .maybeSingle();

    if (aData?.id) {
      return { comprovado: true, name: aData.customer_name || null };
    }

    return { comprovado: false };
  } catch {
    return { comprovado: false };
  }
}

/**
 * Registra dinamicamente na memória o vínculo entre um LID e o telefone real do usuário.
 * No banco de dados Supabase, SOMENTE persiste se for comprovadamente um cliente do estúdio,
 * jamais gravando contatos pessoais ou da agenda telefônica.
 */
export async function registrarMapeamentoLid({ lid, phone, name = null }) {
  if (!lid || !phone) return;
  const cleanLid = String(lid).replace(/\D/g, '');
  const cleanPhone = String(phone).replace(/\D/g, '');
  if (!cleanLid || !cleanPhone || cleanLid === cleanPhone) return;

  // 1. Mantém em memória de execução para permitir funcionamento dinâmico durante a sessão
  if (!/^\d{6,20}$/.test(cleanLid) || obterVariacoesTelefone(cleanPhone).length === 0) return;
  setBounded(lidToPhoneMap, cleanLid, cleanPhone);
  const vars = obterVariacoesTelefone(cleanPhone);
  for (const v of vars) {
    setBounded(phoneToLidMap, v, cleanLid);
  }

  // 2. No banco de dados Supabase, SOMENTE persiste se for comprovadamente cliente do estúdio
  if (supabase) {
    try {
      const checagem = await isClienteComprovado(cleanPhone);
      if (checagem?.comprovado) {
        const clientName = checagem.name || name || null;
        await supabase
          .from('whatsapp_lid_mapping')
          .upsert(
            {
              lid: cleanLid,
              phone: cleanPhone,
              name: clientName,
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'lid' }
          );
      }
    } catch {}
  }
}

/**
 * Retorna o telefone real associado a um LID a partir da memória
 */
export function resolverLidParaTelefone(lidOrJid) {
  if (!lidOrJid) return null;
  const clean = String(lidOrJid).replace(/\D/g, '');
  return lidToPhoneMap.get(clean) || null;
}

/**
 * Retorna o LID associado a um telefone real a partir da memória
 */
export function resolverTelefoneParaLid(phoneOrJid) {
  if (!phoneOrJid) return null;
  const clean = String(phoneOrJid).replace(/\D/g, '');
  if (!clean) return null;
  const vars = obterVariacoesTelefone(clean);
  for (const v of vars) {
    if (phoneToLidMap.has(v)) return phoneToLidMap.get(v);
  }
  return null;
}

/**
 * Resolução assíncrona inteligente do LID para telefone com Supabase
 */
export async function resolverTelefoneParaLidAsync(phoneOrJid) {
  if (!phoneOrJid) return null;
  const clean = String(phoneOrJid).replace(/\D/g, '');
  if (!clean) return null;

  // 1. Procura em memória
  const cached = resolverTelefoneParaLid(clean);
  if (cached) return cached;

  // 2. Consulta no Supabase na tabela whatsapp_lid_mapping
  if (supabase) {
    try {
      const variants = obterVariacoesTelefone(clean);
      const { data: lidRow } = await supabase
        .from('whatsapp_lid_mapping')
        .select('lid, phone')
        .in('phone', variants)
        .maybeSingle();

      if (lidRow?.lid) {
        const foundLid = String(lidRow.lid).replace(/\D/g, '');
        for (const v of variants) {
          setBounded(phoneToLidMap, v, foundLid);
        }
        setBounded(lidToPhoneMap, foundLid, clean);
        return foundLid;
      }

      // whatsapp_messages armazena telefone normalizado, não o remoteJid.
      // Vínculos LID confiáveis são recuperados exclusivamente da tabela dedicada.
    } catch {}
  }

  return null;
}

/**
 * Resolução assíncrona inteligente com consulta de contingência ao Supabase e tabela de clientes
 */
export async function resolverLidParaTelefoneAsync(lidOrJid, pushName = '') {
  if (!lidOrJid) return null;
  const cleanLid = String(lidOrJid).replace(/\D/g, '');

  if (lidToPhoneMap.has(cleanLid)) {
    return lidToPhoneMap.get(cleanLid);
  }

  if (supabase) {
    try {
      // 1. Busca na tabela de mapeamento oficial
      const { data: row } = await supabase
        .from('whatsapp_lid_mapping')
        .select('phone')
        .eq('lid', cleanLid)
        .maybeSingle();

      if (row?.phone) {
        const p = String(row.phone).replace(/\D/g, '');
        setBounded(lidToPhoneMap, cleanLid, p);
        setBounded(phoneToLidMap, p, cleanLid);
        return p;
      }

      // Nome de perfil não comprova vínculo entre LID e telefone.
    } catch {}
  }

  return null;
}

export function hasExistingSession(cleanDigits) {
  if (!cleanDigits) return false;
  try {
    if (!fs.existsSync(authPath)) return false;
    const files = fs.readdirSync(authPath);
    return files.some(f => f.startsWith(`session-${cleanDigits}`) && f.endsWith('.json'));
  } catch {
    return false;
  }
}

/**
 * Resolve o JID real do WhatsApp verificando na API do Baileys (sock.onWhatsApp)
 * e priorizando a sessão criptográfica ativa (LID ou Telefone)
 * 
 * @param {any} sock Socket ativo do Baileys
 * @param {string} telefoneRaw Número de telefone ou LID em qualquer formato
 * @returns {Promise<string|null>} JID oficial validado ou null
 */
export async function resolverJidWhatsApp(sock, telefoneRaw) {
  const raw = String(telefoneRaw || '').trim();
  if (!raw) return null;
  if (raw.endsWith('@lid')) return isSafeWhatsAppJid(raw) ? raw : null;
  if (raw.includes('@') && !isSafeWhatsAppJid(raw)) return null;
  const digits = raw.split('@')[0].split(':')[0].replace(/\D/g, '');
  const phone = normalizarTelefoneBR(digits);
  if (!/^55\d{10,11}$/.test(phone)) return null;
  // Um arquivo Signal pode pertencer a um aparelho antigo. A presença dele
  // não valida o destinatário e nunca deve selecionar PN/LID ou o nono dígito.
  const candidates = obterVariacoesTelefone(phone)
    .filter((value) => /^55\d{10,11}$/.test(value))
    .map((value) => `${value}@s.whatsapp.net`);
  if (!sock || typeof sock.onWhatsApp !== 'function') return null;
  const results = await Promise.all(candidates.map((jid) => sock.onWhatsApp(jid)));
  for (const result of results) {
    const match = result?.find((entry) => entry.exists && isSafeWhatsAppJid(entry.jid));
    if (match) {
      if (match.lid && isSafeWhatsAppJid(match.lid)) {
        const matchedPhone = String(match.jid).split('@')[0].split(':')[0].replace(/\D/g, '') || phone;
        void registrarMapeamentoLid({ lid: match.lid, phone: matchedPhone }).catch(() => {});
        return match.lid;
      }
      const cachedLid = await resolverTelefoneParaLidAsync(match.jid);
      if (cachedLid) {
        const lidJid = `${cachedLid}@lid`;
        if (isSafeWhatsAppJid(lidJid)) return lidJid;
      }
      return match.jid;
    }
  }
  return null;
}
export function normalizarTelefoneBR(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length < 10) return '';
  return digits.length <= 11 && !digits.startsWith('55') ? `55${digits}` : digits;
}
