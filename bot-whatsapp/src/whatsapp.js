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
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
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

let activeSocket = null;
let activeSaveCreds = null;
let credentialSaveChain = Promise.resolve();
let preKeyInterval = null;
let reconnectTimer = null;
let socketInitializationPromise = null;
let socketInitializationGeneration = 0;
let socketLifecycleGeneration = 0;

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
    let phone = jid.split('@', 1)[0].replace(/\D/g, '');
    if (isLid(jid)) phone = String(await resolverLidParaTelefoneAsync(jid, msg.pushName) || phone).replace(/\D/g, '');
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

export function limparSessaoDesincronizada(idOuJid) {
  if (!idOuJid) return;
  try {
    const raw = String(idOuJid).split('@')[0].split(':')[0].replace(/\D/g, '');
    if (!raw || raw.length < 5) return;
    if (!fs.existsSync(authPath)) return;

    const files = fs.readdirSync(authPath);
    let remCount = 0;
    for (const f of files) {
      if (
        f.startsWith(`session-${raw}`) &&
        f.endsWith('.json')
      ) {
        try {
          fs.unlinkSync(path.join(authPath, f));
          remCount++;
        } catch {}
      }
    }
    if (remCount > 0) {
      logWarn('WhatsApp', `Auto-recuperação: ${remCount} chave(s) de sessão desincronizada(s) limpa(s) para ${raw}. Chaves renovadas!`);
    }
  } catch {}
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

  let version;
  try {
    const fetched = await fetchLatestBaileysVersion();
    version = fetched?.version;
  } catch {
    // Silencioso - usa fallback padrão do Baileys
  }

  if (generation !== socketLifecycleGeneration) return { sock: null, cancelled: true };

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
    },
    browser: ['Benittes Oficina', 'Chrome', '1.0.0'],
    generateHighQualityLinkPreview: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    shouldIgnoreJid: (jid) => isJidBroadcast(jid) || isJidStatusBroadcast(jid) || isJidNewsletter(jid) || String(jid || '').endsWith('@g.us'),
    msgRetryCounterCache,
    markOnlineOnConnect: true,
    keepAliveIntervalMs: 30000,
    connectTimeoutMs: 180000,
    defaultQueryTimeoutMs: 60000,
    retryRequestDelayMs: 2000,
    getMessage: async (key) => {
      if (!key?.id) return undefined;

      // 1. Tenta recuperar do cache recente em memória
      if (messageStore.has(key.id)) {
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
          logInfo('WhatsApp', `Conteúdo da mensagem ${key.id} recuperado para retransmissão.`);
          return recoveredMessage;
        }
      } catch (error) {
        logWarn('WhatsApp', `Falha ao recuperar mensagem ${key.id} para retransmissão: ${error?.message || error}`);
      } finally {
        logLatency('WhatsApp / recuperar mensagem para retry', performance.now() - lookupStartedAt);
      }
      return undefined;
    },
  });

  // Intercepta sock.sendMessage para registrar mensagens enviadas no messageStore
  const originalSendMessage = sock.sendMessage.bind(sock);
  sock.sendMessage = async (...args) => {
    const sent = await originalSendMessage(...args);
    if (sent?.key?.id && sent?.message) {
      saveToMessageStore(sent.key.id, sent.message, args[0]);
    }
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

      // Atualiza as pré-chaves em segundo plano. Não bloqueie o socket aberto
      // nem o processamento das primeiras mensagens aguardando esta rotina.
      if (typeof sock.uploadPreKeysToServerIfRequired === 'function') {
        sock.uploadPreKeysToServerIfRequired().catch((error) => {
          logWarn('WhatsApp', `Não foi possível atualizar as pré-chaves agora: ${error?.message || error}`);
        });
      }

      if (preKeyInterval) clearInterval(preKeyInterval);
      preKeyInterval = setInterval(() => {
        if (activeSocket && typeof activeSocket.uploadPreKeysToServerIfRequired === 'function') {
          activeSocket.uploadPreKeysToServerIfRequired().catch(() => {});
        }
      }, 2 * 3600 * 1000);
      if (preKeyInterval.unref) preKeyInterval.unref();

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
        onConnectionUpdate(sock, update);
      } catch (err) {
        logError('WhatsApp', `Erro no listener de conexão: ${err?.message || err}`);
      }
    }

    if (connection === 'close') {
      if (activeSocket !== sock) return;
      if (preKeyInterval) {
        clearInterval(preKeyInterval);
        preKeyInterval = null;
      }
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errorMsg = String(lastDisconnect?.error?.message || lastDisconnect?.error || '');

      // 1. Reinicialização de stream padrão do WhatsApp Multi-Device (515 / restart required / Stream Errored)
      // NUNCA DELETAR SESSÃO! Baileys precisa apenas reconectar mantendo os arquivos intactos.
      const isRestartRequired =
        statusCode === DisconnectReason?.restartRequired ||
        statusCode === 515 ||
        errorMsg.includes('Stream Errored') ||
        errorMsg.includes('restart required');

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
    if (!Array.isArray(messages)) return;
    // Armazena todas as mensagens recebidas para responder a retries caso o WhatsApp requisite
    for (const msg of messages) {
      if (msg?.key?.id && msg?.message) {
        saveToMessageStore(msg.key.id, msg.message, msg.key.remoteJid);
      }
    }

    // Processa mensagens em tempo real ('notify') e também mensagens recentes que chegaram
    // durante o handshake/reconexão ('append'), descartando apenas mensagens históricas antigas (>3 min).
    for (const msg of messages) {
      const jid = msg.key?.remoteJid;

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
      const cleanJidPhone = jid.replace(/\D/g, '');
      if (cleanJidPhone && supabase) {
        void supabase
          .from('whatsapp_messages')
          .update({ status: 'read' })
          .eq('phone', cleanJidPhone)
          .eq('from_me', true)
          .neq('status', 'read')
          .then(() => {}, () => {});
      }

      const chatPersistStartedAt = performance.now();
      await registrarMensagemRecebidaNoChat(sock, msg, jid);
      logLatency('WhatsApp / registro da mensagem', performance.now() - chatPersistStartedAt);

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
        const cleanP = jid.replace(/\D/g, '');
        try {
          await supabase
            .from('whatsapp_messages')
            .update({ status: mappedStatus })
            .eq('phone', cleanP)
            .eq('from_me', true)
            .neq('status', 'read')
            .order('created_at', { ascending: false })
            .limit(5);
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
  if (preKeyInterval) {
    clearInterval(preKeyInterval);
    preKeyInterval = null;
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
