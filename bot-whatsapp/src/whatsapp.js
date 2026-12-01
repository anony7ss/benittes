import NodeCache from '@cacheable/node-cache';
import baileysPkg, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  isJidBroadcast,
  isJidStatusBroadcast,
  isJidNewsletter,
  normalizeMessageContent,
  proto,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { Writable } from 'node:stream';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Use a stable platform volume when configured; otherwise keep auth beside the bot.
const authPath = process.env.WHATSAPP_AUTH_DIR
  ? path.resolve(process.env.WHATSAPP_AUTH_DIR)
  : path.resolve(__dirname, '../auth_info_baileys');

import { logInfo, logLatency, logSuccess, logWarn, logError, startSpinner, stopSpinner } from './terminal.js';
import {
  publicarStatusBot,
  registrarMensagemChat,
  salvarMidiaChat,
  mensagemInboundJaProcessada,
  marcarMensagemInboundProcessada,
} from './web-sync.js';
import { isLid, registrarMapeamentoLid, resolverLidParaTelefone, resolverLidParaTelefoneAsync } from './phone-utils.js';
import { isSafeWhatsAppJid, isSupportedMediaBuffer, sanitizeUntrustedText } from './security-utils.js';
import { downloadMediaBuffer } from './media-cache.js';
import { supabase } from './supabase.js';

const makeWASocket = typeof baileysPkg === 'function' ? baileysPkg : (baileysPkg?.default || baileysPkg);
const diagnosticChatLabels = new Map();
let nextDiagnosticChatLabel = 1;

function diagnosticChatRef(jid) {
  const key = String(jid || '');
  if (!key) return 'chat-unknown';
  let label = diagnosticChatLabels.get(key);
  if (!label) {
    label = `chat-${nextDiagnosticChatLabel++}`;
    diagnosticChatLabels.set(key, label);
    if (diagnosticChatLabels.size > 1000) diagnosticChatLabels.delete(diagnosticChatLabels.keys().next().value);
  }
  return label;
}

function messageRef(id) {
  return String(id || '').replace(/[^a-z0-9]/gi, '').slice(-8) || 'sem-id';
}

function outboundKind(content = {}) {
  if (content.react) return 'reação';
  if (content.text) return 'texto';
  if (content.image) return 'imagem';
  if (content.audio) return 'áudio';
  if (content.video) return 'vídeo';
  if (content.document) return 'documento';
  return 'outro';
}

const baileysErrorSink = new Writable({
  write(chunk, _encoding, callback) {
    try {
      const entry = JSON.parse(String(chunk));
      const event = String(entry.msg || 'erro Baileys').replace(/[\r\n]+/g, ' ').slice(0, 100);
      const level = Number(entry.level || 0);
      // Falhas temporárias de descriptografia Signal já são tratadas e logadas
      // de forma estruturada em messages.upsert (Falha E2E ...).
      if (/^failed to decrypt message$/i.test(event)) {
        callback();
        return;
      }
      const isRetryDiagnostic = /recv retry request|recv retry for not fromMe message|will not send message again|received unavailable message/i.test(event);
      // Baileys only reports its resend decisions at debug/info. Keep the
      // normal warning/error stream and forward only these targeted events.
      if (level < 40 && !isRetryDiagnostic) {
        callback();
        return;
      }
      const error = entry.err || entry.error || {};
      const reason = String(error.message || '').replace(/[\r\n]+/g, ' ').slice(0, 140);
      const trace = String(error.stack || '').split(/\r?\n/).slice(1, 3).join(' <- ').replace(/[\r\n]+/g, ' ').slice(0, 180);
      const key = entry.key || entry.node?.key || {};
      const attrs = entry.attrs || entry.node?.attrs || {};
      const ref = messageRef(key.id || entry.ids?.[0] || attrs.id);
      const chat = diagnosticChatRef(key.remoteJid || key.participant || attrs.from || '');
      const participant = key.participant || attrs.participant || attrs.from || '';
      const peerType = String(participant).endsWith('@lid') ? 'LID' : participant ? 'PN' : 'sem-participante';
      const retry = isRetryDiagnostic
        ? `; retransmissão ${key.fromMe === false ? 'recebida' : 'solicitada'}; destino ${peerType}`
        : '';
      logWarn('Baileys', `${event}${reason ? `: ${reason}` : ''} (${chat}; msg ${ref}${retry}${trace ? `; origem ${trace}` : ''}).`);
    } catch {
      logWarn('Baileys', 'O Baileys registrou um erro; detalhe estruturado indisponível.');
    }
    callback();
  },
});
const baileysLogger = pino(
  {
    level: 'debug',
    serializers: {
      err: pino.stdSerializers.err,
      error: pino.stdSerializers.err,
    },
  },
  baileysErrorSink,
);

let activeSocket = null;
let activeSaveCreds = null;
let credentialSaveChain = Promise.resolve();
let reconnectTimer = null;
let socketInitializationPromise = null;
let socketInitializationGeneration = 0;
let socketLifecycleGeneration = 0;

function isCiphertextStub(message) {
  return message?.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT;
}

// Armazena as mensagens recentes (enviadas e recebidas) para responder a pedidos de retransmissão/retry do WhatsApp
// Isso impede o erro "Aguardando mensagem. Essa ação pode levar alguns instantes. Saiba mais"
const messageStore = new Map();
const MAX_MESSAGE_STORE = 5000;
const MAX_MESSAGE_STORE_ITEM_CHARS = 128 * 1024;
const MAX_CHAT_MEDIA_BYTES = 16 * 1024 * 1024;

async function registrarMensagemRecebidaNoChat(sock, msg, jid) {
  try {
    const content = normalizeMessageContent(msg.message) || msg.message || {};
    const text = String(
      content.conversation ||
      content.extendedTextMessage?.text ||
      content.imageMessage?.caption ||
      content.videoMessage?.caption ||
      content.documentMessage?.caption ||
      content.buttonsResponseMessage?.selectedDisplayText ||
      content.listResponseMessage?.title ||
      '',
    ).trim();
    const image = content.imageMessage || content.stickerMessage ||
      (String(content.documentMessage?.mimetype || '').startsWith('image/') ? content.documentMessage : null);
    const audio = content.audioMessage || content.pttMessage;
    const video = content.videoMessage;
    const mediaType = image ? 'image' : audio ? 'audio' : video ? 'video' : null;
    const jidUser = jid.split('@', 1)[0].split(':', 1)[0];
    let phone = jidUser.replace(/\D/g, '');
    if (isLid(jid)) {
      const senderPn = msg.key?.senderPn || msg.key?.remoteJidAlt;
      const senderPhone = senderPn ? String(senderPn).split('@', 1)[0].split(':', 1)[0].replace(/\D/g, '') : '';
      phone = senderPhone || String(await resolverLidParaTelefoneAsync(jid, msg.pushName) || phone).replace(/\D/g, '');
    }
    if (phone.length === 10 || phone.length === 11) phone = `55${phone}`;
    if (!/^55\d{10,11}$/.test(phone)) return;

    const body = sanitizeUntrustedText(text, 4000) || (mediaType === 'image' ? '[Imagem recebida]' : mediaType === 'audio' ? '[Áudio recebido]' : mediaType === 'video' ? '[Vídeo recebido]' : '[Mensagem recebida]');
    await registrarMensagemChat({
      phone,
      direction: 'incoming',
      senderName: sanitizeUntrustedText(String(msg.pushName || ''), 80) || null,
      body,
      mediaType,
      mediaUrl: null,
      messageKey: msg.key?.id || null,
      status: 'received',
      insertOnly: true,
    });

    // Arquivar o anexo não bloqueia a resposta. A análise/ transcrição usa o
    // próprio payload do WhatsApp, enquanto este envio ao painel ocorre em paralelo.
    if (mediaType && msg.key?.id) {
      void (async () => {
        try {
          const declaredLength = Number(image?.fileLength || audio?.fileLength || video?.fileLength || 0);
          if (declaredLength > MAX_CHAT_MEDIA_BYTES) return;
          const buffer = await downloadMediaBuffer(msg, sock, MAX_CHAT_MEDIA_BYTES);
          if (!isSupportedMediaBuffer(buffer, mediaType)) return;
          const mime = String(image?.mimetype || audio?.mimetype || video?.mimetype || '');
          const mediaUrl = await salvarMidiaChat(phone, buffer, mediaType, mime);
          if (!mediaUrl) return;
          const { error } = await supabase
            .from('whatsapp_messages')
            .update({ media_url: mediaUrl })
            .eq('message_key', String(msg.key.id))
            .eq('direction', 'incoming');
          if (error) throw error;
        } catch (error) {
          console.warn(`[whatsapp] Não foi possível guardar mídia recebida (${mediaType}):`, error?.message || error);
        }
      })();
    }
  } catch (error) {
    console.warn('[whatsapp] Não foi possível registrar mensagem recebida no chat:', error?.message || error);
  }
}

function saveToMessageStore(id, message, remoteJid = null) {
  if (!id || !message) return;
  if (remoteJid && !isSafeWhatsAppJid(String(remoteJid))) return;
  const idText = String(id);
  if (idText.length > 200) return;
  try {
    if (JSON.stringify(message).length > MAX_MESSAGE_STORE_ITEM_CHARS) return;
  } catch {
    return;
  }
  messageStore.set(idText, message);
  if (messageStore.size > MAX_MESSAGE_STORE) {
    const oldestKey = messageStore.keys().next().value;
    messageStore.delete(oldestKey);
  }
}

// Cache de contadores de retry conforme especificação do Baileys (usa NodeCache para del e flushAll)
const msgRetryCounterCache = new NodeCache({
  stdTTL: 3600, // 1 hora
  useClones: false,
});

// Cache anti-duplicação de mensagens recebidas (evita repetição em retries ou retransmissões do WhatsApp)
const mensagensProcessadas = new Map();
const TTL_DEDUP_MS = 10 * 60 * 1000; // 10 minutos

function ehMensagemDuplicada(msgId) {
  if (!msgId) return false;
  const now = Date.now();
  if (mensagensProcessadas.has(msgId)) {
    return true;
  }
  mensagensProcessadas.set(msgId, now);

  // Limpeza periódica leve
  if (mensagensProcessadas.size > 2000) {
    for (const [id, timestamp] of mensagensProcessadas.entries()) {
      if (now - timestamp > TTL_DEDUP_MS) {
        mensagensProcessadas.delete(id);
      }
    }
  }
  while (mensagensProcessadas.size > 10000) {
    mensagensProcessadas.delete(mensagensProcessadas.keys().next().value);
  }
  return false;
}

let consecutiveDisconnectCount = 0;

export function limparSessaoGeral(motivo = 'Sessão corrompida') {
  logWarn('WhatsApp', `Auto-recuperação: ${motivo}. Deletando chaves inválidas e renovando sessão do zero...`);
  try {
    if (fs.existsSync(authPath)) {
      fs.rmSync(authPath, { recursive: true, force: true });
    }
  } catch {}
  publicarStatusBot({
    status: 'disconnected',
    qr_code: null,
    phone_connected: null,
    profile_name: null,
  });
}

function agendarReconexao(sock, onMessageReceived, onConnectionUpdate, delay, options) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (activeSocket !== sock) return;
    initWhatsApp(onMessageReceived, onConnectionUpdate, options).catch((err) => {
      logError('WhatsApp', `Falha ao iniciar reconexão: ${err?.message || err}`);
      agendarReconexao(sock, onMessageReceived, onConnectionUpdate, 5000, options);
    });
  }, delay);
  if (reconnectTimer.unref) reconnectTimer.unref();
}

/**
 * Inicializa a conexão com o WhatsApp usando Baileys
 * @param {Function} onMessageReceived Callback executado quando uma mensagem válida é recebida: (sock, msg) => Promise<void>
 * @param {Function} [onConnectionUpdate] Callback executado em mudanças de conexão: (sock, update) => void
 * @returns {Promise<{ sock: any }>}
 */
export async function initWhatsApp(onMessageReceived, onConnectionUpdate, options = {}) {
  const generation = socketLifecycleGeneration;
  if (socketInitializationPromise) {
    if (socketInitializationGeneration === generation) return socketInitializationPromise;
    await socketInitializationPromise.catch(() => {});
    if (generation !== socketLifecycleGeneration) return { sock: null, cancelled: true };
  }

  const promise = createWhatsAppSocket(onMessageReceived, onConnectionUpdate, options, generation);
  socketInitializationPromise = promise;
  socketInitializationGeneration = generation;
  try {
    return await promise;
  } finally {
    if (socketInitializationPromise === promise) {
      socketInitializationPromise = null;
      socketInitializationGeneration = 0;
    }
  }
}

async function createWhatsAppSocket(onMessageReceived, onConnectionUpdate, { allowQr = false } = {}, generation) {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  // Limpa socket anterior se houver para evitar listeners duplicados
  if (activeSocket) {
    try {
      activeSocket.ev?.removeAllListeners();
      activeSocket.end?.();
      activeSocket.ws?.close?.();
    } catch {
      // silencioso
    }
  }

  // Garante que o diretório de autenticação existe
  if (!fs.existsSync(authPath)) {
    fs.mkdirSync(authPath, { recursive: true });
  }

  let state, saveCreds;
  try {
    // O código 515 pode chegar enquanto a atualização das credenciais ainda
    // está sendo gravada. Aguarde a fila antes de abrir outro socket para não
    // carregar uma versão antiga ou incompleta da sessão.
    await credentialSaveChain.catch(() => {});
    const auth = await useMultiFileAuthState(authPath);
    state = auth.state;
    saveCreds = auth.saveCreds;
  } catch (errAuth) {
    // Filesystem or transient read failures do not prove that credentials are
    // invalid. Preserve the auth directory and let the caller retry safely.
    logError('WhatsApp', `Não foi possível ler as credenciais; arquivos preservados: ${errAuth?.message || errAuth}`);
    throw errAuth;
  }

  if (generation !== socketLifecycleGeneration) return { sock: null, cancelled: true };

  const persistCredentials = () => {
    // Serialize writes and let shutdown wait for any in-flight credential update.
    credentialSaveChain = credentialSaveChain
      .catch(() => {})
      .then(() => saveCreds());
    return credentialSaveChain;
  };
  activeSaveCreds = persistCredentials;
  const authFileCount = fs.readdirSync(authPath).length;
  const credsFile = path.join(authPath, 'creds.json');
  logInfo('WhatsApp', `Sessão lida de ${authPath}: ${state?.creds?.registered ? 'vinculada' : 'sem vínculo'}; creds.json ${fs.existsSync(credsFile) ? 'presente' : 'ausente'} (${authFileCount} arquivos).`);

  const savedAccount = state?.creds?.registered ? state.creds.me : null;
  const savedPhone = savedAccount?.id
    ? String(savedAccount.id).split(':')[0].split('@')[0].replace(/\D/g, '') || null
    : null;
  const savedProfile = savedAccount?.name || null;

  // Baileys creates a QR immediately when credentials are not linked. Keep an
  // unpaired worker idle until an authorized panel action explicitly requests it.
  if (!state?.creds?.registered && !allowQr) {
    await publicarStatusBot({
      status: 'qr_pending',
      qr_code: null,
      phone_connected: null,
      profile_name: null,
    });
    logInfo('WhatsApp', 'Conta ainda não vinculada. Gere o QR Code pelo painel quando estiver pronto.');
    return { sock: null, waitingForQr: true };
  }

  const FALLBACK_WA_VERSION = [2, 3000, 1043857760];
  let version = FALLBACK_WA_VERSION;
  try {
    const fetched = await fetchLatestBaileysVersion();
    if (Array.isArray(fetched?.version) && fetched.version.length === 3) {
      version = fetched.version;
    } else {
      logWarn('WhatsApp', `fetchLatestBaileysVersion sem versão válida; usando fallback ${FALLBACK_WA_VERSION.join('.')}.`);
    }
  } catch (err) {
    logWarn('WhatsApp', `Falha ao buscar versão mais recente do WhatsApp Web (${err?.message || 'rede'}); usando fallback ${FALLBACK_WA_VERSION.join('.')}.`);
  }

  if (generation !== socketLifecycleGeneration) return { sock: null, cancelled: true };

  const sock = makeWASocket({
    version,
    logger: baileysLogger,
    printQRInTerminal: false,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, baileysLogger.child({ component: 'signal-keys' })),
    },
    // Identifica a sessão como a aplicação da oficina, como no bot Astra,
    // em vez de expor o rótulo genérico "Chrome (Ubuntu)" no WhatsApp.
    browser: ['Benittes Oficina', 'Chrome', '131.0.0'],
    generateHighQualityLinkPreview: false,
    syncFullHistory: false,
    // O bootstrap/recent contém os vínculos iniciais PN↔LID usados pelo
    // Signal. Bloquear todos os tipos deixa a sessão sem esses mapeamentos e
    // causa repetidos "No session record" / "Bad MAC" em mensagens LID.
    // FULL e ON_DEMAND continuam desativados para não importar histórico longo.
    shouldSyncHistoryMessage: (histNotification = {}) => {
      const { syncType, mediaKey } = histNotification;
      // Baileys 6.7.x sempre chama downloadContentFromMessage(msg, 'md-msg-hist'),
      // que exige mediaKey preenchida (payloads apenas inline falham com empty media key).
      if (!mediaKey?.length) return false;
      const historyTypes = proto.HistorySync.HistorySyncType;
      return syncType === historyTypes.INITIAL_BOOTSTRAP ||
        syncType === historyTypes.RECENT ||
        syncType === historyTypes.PUSH_NAME;
    },
    shouldIgnoreJid: (jid) => isJidBroadcast(jid) || isJidStatusBroadcast(jid) || isJidNewsletter(jid) || String(jid || '').endsWith('@g.us'),
    msgRetryCounterCache,
    markOnlineOnConnect: true,
    fireInitQueries: false,
    keepAliveIntervalMs: 30000,
    // Detecta falhas de conexão sem manter o socket preso por minutos.
    // Baileys mantém o tempo padrão para consultas e retries curtos.
    connectTimeoutMs: 30000,
    defaultQueryTimeoutMs: 60000,
    retryRequestDelayMs: 250,
    getMessage: async (key) => {
      if (!key?.id) return undefined;
      const chatRef = diagnosticChatRef(key.remoteJid || key.participant || '');
      const jidType = String(key.remoteJid || '').endsWith('@lid') ? 'LID' : 'PN';

      // 1. Tenta recuperar do cache recente em memória
      if (messageStore.has(key.id)) {
        logInfo('WhatsApp / retransmissão', `Mensagem encontrada na memória (${chatRef}; ${jidType}; msg ${messageRef(key.id)}).`);
        return messageStore.get(key.id);
      }

      // Retries podem chegar depois de uma reinicialização, quando o cache RAM
      // foi perdido. Busca apenas pelo ID exato e só reconstrói mensagens de
      // texto; nunca usa a mensagem mais recente nem dados de outro contato.
      const lookupStartedAt = performance.now();
      try {
        const { data, error } = await supabase
          .from('whatsapp_messages')
          .select('body,media_type')
          .eq('message_key', String(key.id))
          .eq('direction', 'outgoing')
          .maybeSingle();
        if (error) throw error;
        const body = typeof data?.body === 'string' ? data.body : '';
        if (body && (!data?.media_type || data.media_type === 'text')) {
          const recoveredMessage = { conversation: body };
          saveToMessageStore(key.id, recoveredMessage, key.remoteJid);
          logInfo('WhatsApp / retransmissão', `Mensagem recuperada do Supabase (${chatRef}; ${jidType}; msg ${messageRef(key.id)}).`);
          return recoveredMessage;
        }
        logWarn('WhatsApp / retransmissão', `Mensagem solicitada não encontrada no cache nem no Supabase (${chatRef}; ${jidType}; msg ${messageRef(key.id)}).`);
      } catch (error) {
        logWarn('WhatsApp / retransmissão', `Falha ao recuperar mensagem (${chatRef}; ${jidType}; msg ${messageRef(key.id)}): ${error?.message || error}`);
      } finally {
        logLatency('WhatsApp / recuperar mensagem para retry', performance.now() - lookupStartedAt);
      }
      return undefined;
    },
  });

  // Intercepta sock.sendMessage para registrar mensagens enviadas no messageStore
  const originalSendMessage = sock.sendMessage.bind(sock);
  sock.sendMessage = async (...args) => {
    const kind = outboundKind(args[1]);
    let sent;
    try {
      sent = await originalSendMessage(...args);
    } catch (error) {
      logError('WhatsApp / envio', `Falha ao enviar ${kind} (${diagnosticChatRef(args[0])}): ${error?.message || error}`);
      throw error;
    }
    if (sent?.key?.id && sent?.message) {
      saveToMessageStore(sent.key.id, sent.message, args[0]);
    }
    logInfo('WhatsApp / envio', `${kind} enviado (${diagnosticChatRef(args[0])}; msg ${messageRef(sent?.key?.id)}).`);
    return sent;
  };

  activeSocket = sock;

  // Notifica início da conexão (limpando qualquer número pendente)
  publicarStatusBot({
    status: 'connecting',
    phone_connected: savedPhone,
    profile_name: savedProfile,
  });

  // Salva credenciais sempre que atualizadas
  let previouslyRegistered = Boolean(state?.creds?.registered);
  sock.ev.on('creds.update', () => {
    const registered = Boolean(state?.creds?.registered);
    persistCredentials().then(() => {
      if (registered && !previouslyRegistered) {
        previouslyRegistered = true;
        logSuccess('WhatsApp', 'Vínculo e credenciais da conta gravados na sessão local.');
      }
    }).catch((error) => {
      logError('WhatsApp', `Falha ao persistir atualização da sessão: ${error?.message || error}`);
    });
  });

  // Monitora atualização de conexão e exibição de QR Code
  let openHandled = false;
  sock.ev.on('connection.update', async (update) => {
    // Ignore late events from a socket that has already been replaced, and
    // avoid starting duplicate sync/outbox work for repeated `open` updates.
    if (activeSocket !== sock) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      stopSpinner();
      console.log('\n+-----------------------------------------------+');
      console.log('|   >> ESCANEIE O QR CODE NO SEU WHATSAPP:      |');
      console.log('+-----------------------------------------------+\n');
      qrcode.generate(qr, { small: true });
      logInfo('WhatsApp', 'Aguardando leitura do QR Code no aplicativo...');

      // Publica QR Code no Supabase para visualização no painel admin
      publicarStatusBot({
        status: 'qr_ready',
        qr_code: qr,
        phone_connected: null,
        profile_name: null,
      });
    }

    if (connection === 'connecting') {
      startSpinner('WhatsApp', 'Sincronizando chaves e conectando...');
    }

    if (connection === 'open') {
      if (openHandled) return;
      openHandled = true;
      stopSpinner();
      consecutiveDisconnectCount = 0;
      const me = sock.user || sock.authState?.creds?.me;
      // An open authenticated socket is authoritative: persist the linked
      // identity even if the preceding creds.update event was missed.
      if (me?.id) {
        state.creds.registered = true;
        state.creds.me = {
          ...(state.creds.me || {}),
          id: me.id,
          ...(me.name ? { name: me.name } : {}),
        };
      }
      try {
        await persistCredentials();
        logInfo('WhatsApp', `Credenciais salvas após a conexão ser aberta (vínculo ${state.creds.registered ? 'confirmado' : 'não confirmado'}).`);
      } catch (error) {
        logError('WhatsApp', `Não foi possível confirmar a gravação das credenciais: ${error?.message || error}`);
      }
      const rawJid = me?.id || '';
      // Baileys IDs: "555199999999:2@s.whatsapp.net" ou "555199999999@s.whatsapp.net"
      const phoneRaw = rawJid ? rawJid.split(':')[0].split('@')[0].replace(/\D/g, '') : null;
      const profileName = me?.name || sock.user?.name || 'Benittes Oficina';

      if (phoneRaw) {
        logSuccess('WhatsApp', `Conectado com sucesso ao número: +${phoneRaw} (PID ${process.pid})`);
      } else {
        logSuccess('WhatsApp', `Conectado com sucesso! (PID ${process.pid})`);
      }

      publicarStatusBot({
        status: 'connected',
        qr_code: null,
        phone_connected: phoneRaw,
        profile_name: profileName,
        bot_enabled: true,
        qr_requested: false,
      });
    }

    if (typeof onConnectionUpdate === 'function') {
      try {
        await onConnectionUpdate(sock, update);
      } catch (err) {
        logError('WhatsApp', `Erro no listener de conexão: ${err?.message || err}`);
      }
    }

    if (connection === 'close') {
      if (activeSocket !== sock) return;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errorMsg = String(lastDisconnect?.error?.message || lastDisconnect?.error || '');

      // 1. Reinicialização de stream padrão do WhatsApp Multi-Device (515 / restart required / Stream Errored)
      // NUNCA DELETAR SESSÃO! Baileys precisa apenas reconectar mantendo os arquivos intactos.
      const isRestartRequired =
        statusCode === DisconnectReason?.restartRequired ||
        statusCode === 515 ||
        (!statusCode && /Stream Errored.*(?:515|restart required)|restart required/i.test(errorMsg));

      if (isRestartRequired) {
        logInfo('WhatsApp', `WhatsApp solicitou reinicialização de stream (código ${statusCode || 'desconhecido'}; PID ${process.pid}). Reconectando mantendo credenciais...`);
        agendarReconexao(sock, onMessageReceived, onConnectionUpdate, 1000, { allowQr });
        return;
      }

      consecutiveDisconnectCount++;

      // Only an explicit logged-out response proves that the saved credentials
      // have been revoked. Network failures, conflicts, 403/405 and repeated
      // reconnects can be transient and must not erase a usable session.
      const isLoggedOut = statusCode === DisconnectReason?.loggedOut || statusCode === 401;
      const isReplaced = statusCode === DisconnectReason?.connectionReplaced || statusCode === 440;

      if (isReplaced) {
        logWarn('WhatsApp', `Sessão substituída por outra instância ativa (440; PID ${process.pid}). Verifique se há outro bot rodando.`);
        publicarStatusBot({ status: 'disconnected', qr_code: null });
        return;
      }

      if (isLoggedOut) {
        limparSessaoGeral('Desconectado pelo WhatsApp (401)');
        consecutiveDisconnectCount = 0;
        agendarReconexao(sock, onMessageReceived, onConnectionUpdate, 1500, { allowQr });
      } else if (statusCode === 405 && !state.creds?.registered && consecutiveDisconnectCount >= 3) {
        limparSessaoGeral('Falha 405 antes do pareamento; limpando chaves temporárias');
        consecutiveDisconnectCount = 0;
        agendarReconexao(sock, onMessageReceived, onConnectionUpdate, 2000, { allowQr });
      } else {
        publicarStatusBot({
          status: 'connecting',
          qr_code: null,
        });
        logWarn('WhatsApp', `Conexão encerrada (código: ${statusCode || 'rede'}; PID ${process.pid}). Reconectando automaticamente, tentativa ${consecutiveDisconnectCount}...`);
        const retryDelay = Math.min(2500 * 2 ** Math.min(consecutiveDisconnectCount - 1, 5), 60000);
        agendarReconexao(sock, onMessageReceived, onConnectionUpdate, retryDelay, { allowQr });
      }
    }
  });


  // Filtra e processa mensagens recebidas
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (activeSocket !== sock) return;
    if (!Array.isArray(messages)) return;
    // Armazena todas as mensagens recebidas para responder a retries caso o WhatsApp requisite
    for (const msg of messages) {
      if (!isCiphertextStub(msg) && msg?.key?.id && msg?.message) {
        saveToMessageStore(msg.key.id, msg.message, msg.key.remoteJid);
      }
    }

    // Processa mensagens em tempo real ('notify') e também mensagens recentes que chegaram
    // durante o handshake/reconexão ('append'), descartando apenas mensagens históricas antigas (>3 min).
    for (const msg of messages) {
      if (activeSocket !== sock) return;
      const jid = msg.key?.remoteJid;

      // Bad MAC/sem chave é um evento temporário do protocolo E2E. O Baileys
      // já solicita retransmissão; não grave o placeholder nem o entregue à IA.
      if (isCiphertextStub(msg)) {
        const stubReason = String(msg.messageStubParameters?.[0] || '').toLowerCase();
        const reason = stubReason.includes('bad mac')
          ? 'Bad MAC'
          : stubReason.includes('key')
            ? 'chave ausente'
            : 'falha Signal';
        const jidType = String(jid || '').endsWith('@lid') ? 'LID' : 'PN';
        const retryKey = msg.key?.id ? `${msg.key.id}:${msg.key.participant || ''}` : '';
        const retries = retryKey ? Number(msgRetryCounterCache.get(retryKey) || 0) : 0;
        logWarn('WhatsApp', `Falha E2E ${reason} (${diagnosticChatRef(jid)}; ${jidType}; ${type || 'sem-tipo'}; msg ${messageRef(msg.key?.id)}${retries ? `; tentativa ${retries}` : ''}); retransmissão automática em andamento.`);
        continue;
      }

      // Se a mensagem chegou sem corpo decriptado (stanzas de protocolo, recibos ou negociação em andamento)
      if (!msg.message) {
        continue;
      }

      // 1. Ignora mensagens enviadas pelo próprio bot
      if (msg.key?.fromMe) continue;

      // Se for append (sincronização de backlog), ignora mensagens antigas
      if (type === 'append') {
        const msgTime = Number(msg.messageTimestamp || 0);
        const nowSec = Math.floor(Date.now() / 1000);
        if (!msgTime || (nowSec - msgTime > 180)) {
          continue;
        }
      }

      // 2. Anti-duplicação: descarta se esse mesmo ID de mensagem já foi processado
      const msgId = msg.key?.id;
      if (!jid) continue;
      if (!isSafeWhatsAppJid(jid)) continue;
      const inboundStartedAt = performance.now();

      // 2. Ignora mensagens de grupos (@g.us)
      if (jid.endsWith('@g.us')) continue;

      // 3. Ignora status e broadcasts (@broadcast)
      if (jid.includes('@broadcast')) continue;

      if (msgId) {
        const dedupeStartedAt = performance.now();
        try {
          if (await mensagemInboundJaProcessada(msgId)) {
            logInfo('Entrada', `Mensagem já processada anteriormente; ignorada (${msgId}).`);
            continue;
          }
        } catch (error) {
          logWarn('Entrada', `Não foi possível consultar deduplicação persistente (${msgId}): ${error?.message || error}`);
        } finally {
          logLatency('WhatsApp / deduplicação Supabase', performance.now() - dedupeStartedAt);
        }
      }
      if (msgId && ehMensagemDuplicada(msgId)) continue;

      // Se o cliente respondeu, marca mensagens enviadas anteriormente por nós como 'read' (lido)
      if (supabase) {
        let readPhone = jid.split('@', 1)[0].split(':', 1)[0].replace(/\D/g, '');
        if (isLid(jid)) {
          const senderPn = msg.key?.senderPn || msg.key?.remoteJidAlt;
          const pnDigits = senderPn ? String(senderPn).split('@', 1)[0].split(':', 1)[0].replace(/\D/g, '') : '';
          readPhone = pnDigits || String(resolverLidParaTelefone(jid) || '').replace(/\D/g, '');
        }
        if (readPhone.length === 10 || readPhone.length === 11) readPhone = `55${readPhone}`;
        if (/^55\d{10,11}$/.test(readPhone)) {
          void supabase
            .from('whatsapp_messages')
            .update({ status: 'read' })
            .eq('phone', readPhone)
            .eq('direction', 'outgoing')
            .neq('status', 'read')
            .then(() => {}, () => {});
        }
      }

      const chatPersistStartedAt = performance.now();
      await registrarMensagemRecebidaNoChat(sock, msg, jid);
      logLatency('WhatsApp / registro da mensagem', performance.now() - chatPersistStartedAt);
      logInfo('WhatsApp / diagnóstico', `Entrada descriptografada encaminhada (${diagnosticChatRef(jid)}; ${isLid(jid) ? 'LID' : 'PN'}; ${type || 'sem-tipo'}; msg ${messageRef(msgId)}).`);

      // Repassa mensagem filtrada para o callback de negócio
      if (typeof onMessageReceived === 'function') {
        let handled = false;
        const callbackStartedAt = performance.now();
        try {
          await onMessageReceived(sock, msg);
          handled = true;
        } catch (err) {
          console.error(`[whatsapp] Erro no processamento de mensagem de ${jid}:`, err);
        } finally {
          logLatency('WhatsApp / processamento total', performance.now() - inboundStartedAt, `callback ${Math.round(performance.now() - callbackStartedAt)}ms`);
        }
        if (handled && msgId) {
          const markStartedAt = performance.now();
          await marcarMensagemInboundProcessada(msgId);
          logLatency('WhatsApp / marcar processada Supabase', performance.now() - markStartedAt);
        }
      }
    }
  });

  // Atualiza recibos de entrega e leitura (tiques do WhatsApp)
  sock.ev.on('messages.update', async (updates) => {
    if (!Array.isArray(updates)) return;
    for (const update of updates) {
      const jid = update.key?.remoteJid;
      if (!jid || jid.endsWith('@g.us') || jid.includes('@broadcast')) continue;
      const statusNum = update.update?.status;
      // Baileys WAMessageStatus:
      // 2 = SERVER_ACK (enviado - 1 tique cinza)
      // 3 = DELIVERY_ACK (entregue no aparelho - 2 tiques cinza)
      // 4 = READ, 5 = PLAYED (lido pelo cliente - 2 tiques azuis)
      let mappedStatus = null;
      if (statusNum === 4 || statusNum === 5) mappedStatus = 'read';
      else if (statusNum === 3) mappedStatus = 'delivered';
      else if (statusNum === 2) mappedStatus = 'sent';

      if (mappedStatus && supabase) {
        const messageKey = update.key?.id ? String(update.key.id) : null;
        try {
          if (messageKey) {
            await supabase
              .from('whatsapp_messages')
              .update({ status: mappedStatus })
              .eq('message_key', messageKey)
              .eq('direction', 'outgoing')
              .neq('status', 'read');
          } else {
            let cleanP = jid.split('@', 1)[0].split(':', 1)[0].replace(/\D/g, '');
            if (isLid(jid)) {
              cleanP = String(resolverLidParaTelefone(jid) || '').replace(/\D/g, '');
            }
            if (cleanP.length === 10 || cleanP.length === 11) cleanP = `55${cleanP}`;
            if (/^55\d{10,11}$/.test(cleanP)) {
              await supabase
                .from('whatsapp_messages')
                .update({ status: mappedStatus })
                .eq('phone', cleanP)
                .eq('direction', 'outgoing')
                .neq('status', 'read');
            }
          }
        } catch {}
      }
    }
  });

  return { sock };
}

export async function stopWhatsAppSocket() {
  socketLifecycleGeneration += 1;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const socket = activeSocket;
  activeSocket = null;
  try {
    if (activeSaveCreds) await activeSaveCreds();
  } catch (error) {
    logError('WhatsApp', `Não foi possível salvar as credenciais antes de encerrar: ${error?.message || error}`);
  }
  if (!socket) return;

  // Ending the transport preserves auth_info_baileys; deliberately do not call logout().
  try { socket.ev?.removeAllListeners(); } catch {}
  try { socket.end?.(new Error('Bot pausado pelo painel')); } catch {}
  try { socket.ws?.close?.(); } catch {}
}

export default initWhatsApp;
