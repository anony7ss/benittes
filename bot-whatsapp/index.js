const _origInfo = console.info;
const _origWarn = console.warn;
const _origError = console.error;

console.info = function (...args) {
  if (
    typeof args[0] === 'string' &&
    (args[0].includes('Closing session') ||
      args[0].includes('Opening session') ||
      args[0].includes('Removing old closed session') ||
      args[0].includes('Migrating session to'))
  ) {
    return;
  }
  _origInfo.apply(console, args);
};

console.warn = function (...args) {
  if (
    typeof args[0] === 'string' &&
    (args[0].includes('Session already closed') ||
      args[0].includes('Session already open') ||
      args[0].includes('Closing open session in favor') ||
      args[0].includes('Decrypted message with closed session'))
  ) {
    return;
  }
  _origWarn.apply(console, args);
};

console.error = function (...args) {
  if (
    typeof args[0] === 'string' &&
    (args[0].includes('Failed to decrypt message with any known session') ||
      args[0].includes('Session error:Error: Bad MAC') ||
      args[0].includes('Session error: Error: Bad MAC'))
  ) {
    return;
  }
  _origError.apply(console, args);
};

import { initWhatsApp, stopWhatsAppSocket } from './src/whatsapp.js';

import { assertRuntimeConfig } from './src/config.js';
import { iniciarProcessadorOutbox } from './src/outbox.js';
import { iniciarProcessadorLembretes } from './src/reminders.js';
import { testarConexaoIA, processarMensagemComIA, detectarDecisaoExplicitaDeOrcamento } from './src/ai.js';
import { normalizeMessageContent } from '@whiskeysockets/baileys';
import { verificarOficinaFechadaAgora } from './src/tools.js';
import { sendHumanizedMessage } from './src/queue.js';
import {
  iniciarHeartbeat,
  escutarAcoesAdmin,
  publicarStatusBot,
  getBotControlState,
  isChatAiPaused,
  registrarMensagemChat,
} from './src/web-sync.js';
import {
  clearScreen,
  renderBanner,
  updateStatus,
  logSuccess,
  logInfo,
  logWarn,
  logError,
  stopSpinner,
  logLatency,
} from './src/terminal.js';
import {
  isLid,
  resolverLidParaTelefoneAsync,
  registrarMapeamentoLid,
  normalizarTelefoneBR,
  extrairPrimeiroNome,
} from './src/phone-utils.js';
import { addMessage } from './src/memory.js';
import { isSafeWhatsAppJid } from './src/security-utils.js';

clearScreen();

try {
  assertRuntimeConfig();
} catch (error) {
  console.error(`[Sistema] ${error?.message || error}`);
  process.exit(1);
}

process.on('uncaughtException', (error) => {
  logError('Sistema', `Exceção não tratada: ${error?.message || error}`);
  // The package supervisor restarts this process. Exiting avoids keeping a
  // partially corrupted Baileys socket alive; the saved auth files are kept.
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  logWarn('Sistema', `Promessa rejeitada: ${reason?.message || reason}`);
});

let isShuttingDown = false;
let botEnabled = true;
let qrRequested = false;
let socketStartPromise = null;
let startRetryTimer = null;
let startRetryCount = 0;
let runtimeGeneration = 0;
let currentSocket = null;
const closedReplyCooldown = new Map();
const CLOSED_REPLY_COOLDOWN_MS = 2 * 60 * 60 * 1000;
async function gracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  stopSpinner();
  console.log(`\n🛑 [Sistema] Encerrando com segurança (${signal})...`);
  try {
    await stopWhatsAppSocket();
    await publicarStatusBot({
      status: 'disconnected',
      qr_code: null,
    });
  } catch {}
  setTimeout(() => process.exit(0), 500);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

async function startBot() {
  renderBanner();
  updateStatus('whatsapp', 'Conectando...');
  updateStatus('supabase', 'Conectado');
  iniciarProcessadorLembretes();
  await testarConexaoIA();
  renderBanner();
  iniciarHeartbeat();

  const scheduleStartRetry = () => {
    if (startRetryTimer || !botEnabled || isShuttingDown) return;
    startRetryCount += 1;
    const delayMs = Math.min(1500 * 2 ** Math.min(startRetryCount - 1, 5), 45_000);
    logWarn('WhatsApp', `Nova tentativa de inicialização em ${Math.ceil(delayMs / 1000)}s.`);
    startRetryTimer = setTimeout(() => {
      startRetryTimer = null;
      startSocket().catch(() => {});
    }, delayMs);
    if (startRetryTimer.unref) startRetryTimer.unref();
  };

  const startSocket = async ({ requestQr = false } = {}) => {
    if (isShuttingDown) return;
    if (requestQr) {
      botEnabled = true;
      qrRequested = true;
    }
    if (socketStartPromise) {
      if (requestQr) {
        qrRequested = true;
        await socketStartPromise.catch(() => {});
        return startSocket({ requestQr: true });
      }
      return socketStartPromise;
    }

    const generation = runtimeGeneration;
    socketStartPromise = (async () => {
      try {
        const state = await getBotControlState();
        botEnabled = requestQr ? true : state.botEnabled;
        qrRequested = requestQr || state.qrRequested;
      } catch (error) {
        // Keep reconnecting an existing linked session if Supabase has a brief
        // outage, but never infer consent to create a QR from a database error.
        logWarn('Supabase', `Não foi possível ler os controles do bot: ${error?.message || error}`);
        if (!requestQr) qrRequested = false;
      }

      if (!botEnabled) {
        currentSocket = null;
        await stopWhatsAppSocket();
        await publicarStatusBot({ status: 'stopped', qr_code: null });
        return;
      }

      const result = await initWhatsApp(
      async (socket, message) => {
        const jid = message?.key?.remoteJid;
        if (!jid || message.key.fromMe || !isSafeWhatsAppJid(jid)) return;
        if (jid.endsWith('@g.us') || jid === 'status@broadcast') return;
        logInfo('Entrada', 'Mensagem privada recebida pelo bot; verificando controles de atendimento.');

        let telefone = '';
        if (isLid(jid)) {
          const pn = message?.key?.senderPn || message?.key?.remoteJidAlt;
          if (pn) {
            telefone = normalizarTelefoneBR(String(pn).split('@')[0].split(':')[0]);
            if (telefone) {
              await registrarMapeamentoLid({
                lid: jid,
                phone: telefone,
                name: message.pushName || null,
              });
            }
          } else {
            telefone = (await resolverLidParaTelefoneAsync(jid, message.pushName || '')) || '';
          }
        } else {
          telefone = normalizarTelefoneBR(String(jid).split('@')[0].split(':')[0]);
        }

        if (telefone && isChatAiPaused(telefone)) {
          logInfo('IA Pausada', `Ignorando resposta automática para ${telefone}`);
          return;
        }

        const inboundStartedAt = performance.now();
        const normalizedMessage = normalizeMessageContent(message?.message) || message?.message || {};
        const approvalText = normalizedMessage.conversation || normalizedMessage.extendedTextMessage?.text || '';
        if (detectarDecisaoExplicitaDeOrcamento(approvalText)) {
          await processarMensagemComIA({
            socket,
            message,
            jid,
            telefone,
            nomeCliente: message.pushName || '',
            messageLoggedBeforeAi: true,
          });
          return;
        }

        const closedState = await verificarOficinaFechadaAgora();
        if (closedState.indisponivel) {
          logWarn('Horário', 'Não foi possível confirmar o horário; resposta da IA bloqueada por segurança nesta mensagem.');
          return;
        }
        if (closedState.fechada) {
          const chatKey = telefone || jid;
          if (closedState.responder === false) {
            logInfo('Horário', `Oficina fechada e resposta automática desativada; IA não responderá (${chatKey}).`);
            return;
          }
          const lastSent = closedReplyCooldown.get(chatKey) || 0;
          if (Date.now() - lastSent >= CLOSED_REPLY_COOLDOWN_MS) {
            try {
              const primeiroNome = extrairPrimeiroNome(message.pushName || '');
              const nomeParaMsg = primeiroNome && primeiroNome !== 'Cliente' ? primeiroNome : '';
              const mensagemFechamento = String(closedState.mensagem || '')
                .replace(/\{\{\s*nome\s*\}\}/gi, nomeParaMsg)
                .replace(/\s{2,}/g, ' ')
                .trim();
              const sentMessage = await sendHumanizedMessage(socket, jid, mensagemFechamento, { immediate: true });
              closedReplyCooldown.set(chatKey, Date.now());
              addMessage(chatKey, 'assistant', mensagemFechamento);
              void registrarMensagemChat({
                phone: chatKey,
                direction: 'outgoing',
                senderName: closedState.motivo === 'pausa' ? 'Pausa / Almoço (Automático)' : 'Oficina Fechada (Automático)',
                body: mensagemFechamento,
                messageKey: sentMessage?.key?.id || null,
                insertOnly: true,
              });
              logInfo('Horário', `Mensagem automática enviada em ${Math.round(performance.now() - inboundStartedAt)}ms (${chatKey}).`);
              logLatency('Resposta automática / oficina fechada', performance.now() - inboundStartedAt);
              return;
            } catch (error) {
              logError('Horário', `Falha ao enviar a mensagem de oficina fechada: ${error?.message || error}`);
            }
            return;
          } else {
            logInfo('Horário', `Mensagem automática recente; IA bloqueada até reabrir ou encerrar o intervalo (${chatKey}).`);
            return;
          }
        }

        await processarMensagemComIA({
          socket,
          message,
          jid,
          telefone,
          nomeCliente: message.pushName || '',
          botConfig: closedState.botConfig,
          messageLoggedBeforeAi: true,
        });
      },
      async (socket, update) => {
        if (update?.connection === 'open') {
          currentSocket = socket;
          botEnabled = true;
          qrRequested = false;
          startRetryCount = 0;
          if (startRetryTimer) {
            clearTimeout(startRetryTimer);
            startRetryTimer = null;
          }
          const me = socket.user;
          const phone = me?.id ? String(me.id).split(':')[0].split('@')[0] : null;
          updateStatus('whatsapp', `Conectado (${phone || 'OK'})`);
          renderBanner();
          logSuccess('WhatsApp', `Conectado (${phone || 'OK'})`);
          iniciarProcessadorOutbox(socket);
        } else if (update?.connection === 'close') {
          currentSocket = null;
          iniciarProcessadorOutbox(null);
          updateStatus('whatsapp', 'Desconectado');
        }
      },
      { allowQr: qrRequested },
      );

      if (generation !== runtimeGeneration || !botEnabled) {
        await stopWhatsAppSocket();
        currentSocket = null;
        return;
      }
      currentSocket = result?.sock || null;
      startRetryCount = 0;
    })();

    try {
      await socketStartPromise;
    } catch (error) {
      logError('WhatsApp', `Falha ao inicializar: ${error?.message || error}`);
      scheduleStartRetry();
    } finally {
      socketStartPromise = null;
    }
  };

  const stopBot = async () => {
    runtimeGeneration += 1;
    botEnabled = false;
    qrRequested = false;
    if (startRetryTimer) {
      clearTimeout(startRetryTimer);
      startRetryTimer = null;
    }
    currentSocket = null;
    await stopWhatsAppSocket();
    iniciarProcessadorOutbox(null);
    await publicarStatusBot({
      status: 'stopped',
      qr_code: null,
      bot_enabled: false,
      qr_requested: false,
    });
    updateStatus('whatsapp', 'Desligado');
    logInfo('WhatsApp', 'Bot desligado pelo painel. A conta continua vinculada e salva.');
  };

  const restartBot = async () => {
    runtimeGeneration += 1;
    if (startRetryTimer) {
      clearTimeout(startRetryTimer);
      startRetryTimer = null;
    }
    if (socketStartPromise) await socketStartPromise.catch(() => {});
    currentSocket = null;
    await stopWhatsAppSocket();
    if (botEnabled) await startSocket({ requestQr: qrRequested });
  };

  escutarAcoesAdmin({
    getSocket: () => currentSocket,
    onStart: () => startSocket(),
    onStop: stopBot,
    onGenerateQr: () => startSocket({ requestQr: true }),
    onRestart: restartBot,
  });

  try {
    const state = await getBotControlState();
    botEnabled = state.botEnabled;
    qrRequested = state.qrRequested;
  } catch (error) {
    logWarn('Supabase', `Não foi possível ler o estado inicial do bot; QR ficará aguardando solicitação manual: ${error?.message || error}`);
    botEnabled = true;
    qrRequested = false;
  }

  if (botEnabled) {
    await startSocket({ requestQr: qrRequested });
  } else {
    await publicarStatusBot({ status: 'stopped', qr_code: null });
    updateStatus('whatsapp', 'Desligado');
  }
}

startBot().catch((err) => {
  logError('Sistema', err?.message || String(err));
  process.exit(1);
});
