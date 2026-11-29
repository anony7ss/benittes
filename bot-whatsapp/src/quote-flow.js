import { responderOrcamento } from './tools.js';
import { sendHumanizedMessage, reactToMessage } from './queue.js';
import { logAction, logError, logInfo, logLatency, logOutgoing, logWarn } from './terminal.js';

function normalizarDecisao(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function detectarDecisaoDeOrcamento(text) {
  const original = String(text || '').trim();
  const normalized = normalizarDecisao(original);
  if (!normalized) return null;
  if (original.endsWith('?') || /^(como|o que|quando|qual|posso|poderia|seria possivel)\b/.test(normalized)) return null;
  if (/\b(talvez|duvida|nao sei|vou pensar|vou verificar|vou consultar|depois|mais tarde|ainda nao|posso confirmar)\b/.test(normalized)) return null;

  const refusal =
    /^(nao|negativo|recuso|recusado|nao quero|nao obrigado|nao obrigada)$/.test(normalized) ||
    /\bnao (?:aprovo|aprovar|aceito|autorizo|confirmo|concordo|quero (?:aprovar|fazer|executar|seguir|esse servico|esse orcamento)|pode (?:fazer|executar|seguir|iniciar)|vou (?:aceitar|aprovar|autorizar|fazer|executar|seguir))\b/.test(normalized) ||
    /\b(?:recuso|recusado|recusar|cancelo|cancele|cancela|desisto|pode cancelar|vamos cancelar|melhor nao|deixa pra la|deixe pra la|nao precisa)\b/.test(normalized);
  const approval = /\b(?:aprovar|aprovo|aprovado|aprovada|aceito|aceita|autorizo|confirmo|concordo|fechado|combinado|de acordo|pode fazer|pode executar|pode seguir|pode prosseguir|pode tocar|pode iniciar|pode comecar|manda ver)\b/.test(normalized);
  if (approval && refusal) return null;
  if (refusal) return 'recusado';
  if (approval) return 'aprovado';
  if (/^(?:sim|s|ok|okay|sim obrigado|sim obrigada|ok obrigado|ok obrigada|aceito|aceita|aprovo|aprovado|aprovada|autorizo|confirmo|fechado|combinado)(?: por favor)?$/.test(normalized)) return 'aprovado';
  return null;
}

export function mensagemTemDecisaoExplicita(text, decision) {
  if (!decision) return false;
  const normalized = normalizarDecisao(text);
  return decision === 'aprovado'
    ? /\b(?:aprovar|aprovo|aprovado|aprovada|aceito|aceita|autorizo|confirmo|concordo|manda ver|de acordo|pode fazer|pode executar|pode seguir|pode prosseguir|pode iniciar|pode comecar|pode tocar|fechado|combinado)\b/.test(normalized)
    : /\b(?:recuso|recusado|recusar|cancelo|desisto|nao quero|nao obrigado|nao obrigada|deixa pra la|nao precisa)\b/.test(normalized);
}

function respostaParaCliente(result, decision) {
  if (result?.ok) {
    const title = decision === 'aprovado'
      ? result.ja_registrada ? 'Aprovação já confirmada' : result.tipo === 'Ordem de Serviço' ? 'Serviço aprovado' : 'Orçamento aprovado'
      : result.ja_registrada ? 'Recusa já registrada' : 'Recusa registrada';
    return `*${title}*${result.servico ? `\n${result.servico}` : ''}${result.ficha_url ? `\n\nAcompanhe sua ficha:\n${result.ficha_url}` : ''}`;
  }
  if (result?.indisponivel) return 'Não consegui confirmar sua resposta agora. Tente novamente em instantes.';
  if (result?.ambiguo) return result.mensagem || 'Encontrei mais de um orçamento pendente. Informe a placa ou o serviço para eu localizar o certo.';
  if (result?.encontrou === false) return 'Não encontrei um orçamento aguardando resposta neste número. Peça à oficina para reenviar a proposta por aqui.';
  if (result?.erro === 'Este orçamento ainda não tem todos os preços definidos. A oficina precisa atualizar o valor antes da aprovação.') {
    return 'A oficina ainda está atualizando os valores desse orçamento. Assim que estiver pronto, você poderá responder por aqui.';
  }
  return 'Não consegui confirmar essa resposta. Confira se o orçamento ainda está aguardando aprovação ou fale com a oficina por aqui.';
}

/** Decide and completes approval/refusal without passing the action to the LLM. */
export async function processarFluxoDecisaoOrcamento({
  socket,
  message,
  jid,
  telefone,
  nomeCliente,
  texto,
  decisao,
  apenasDecisao = false,
}) {
  const startedAt = performance.now();
  const contact = telefone || jid;
  if (!decisao) return false;

  let result;
  try {
    result = await responderOrcamento(
      { decisao, ...(apenasDecisao ? {} : { servico: texto }) },
      { telefone, nome: nomeCliente, jid },
    );
  } catch (error) {
    logError('Orçamento', `Falha no fluxo de aprovação: ${error?.message || error}`);
    if (!apenasDecisao) {
      try {
        await sendHumanizedMessage(socket, jid, 'Não consegui confirmar sua resposta agora. Tente novamente em instantes.', { immediate: true });
      } catch (sendError) {
        logError('Orçamento', `Falha ao enviar o retorno: ${sendError?.message || sendError}`);
      }
    }
    logLatency('Orçamento / fluxo com falha', performance.now() - startedAt);
    return true;
  }

  if (apenasDecisao) {
    if (result?.ok) {
      void reactToMessage(socket, message?.key, decisao === 'aprovado' ? '✅' : '❌').catch(() => {});
      logAction('Orçamento', `Resposta ${decisao} registrada sem mensagem ao cliente (${contact}).`);
    } else {
      logInfo('Orçamento', `Nenhuma resposta ${decisao} foi registrada (${contact}).`);
    }
    logLatency('Orçamento / decisão sem resposta', performance.now() - startedAt);
    return true;
  }

  const reply = respostaParaCliente(result, decisao);
  try {
    await sendHumanizedMessage(socket, jid, reply, { immediate: true, linkPreview: false });
  } catch (error) {
    logError('Orçamento', `Resultado processado, mas a confirmação não saiu no WhatsApp: ${error?.message || error}`);
    logLatency('Orçamento / envio da confirmação falhou', performance.now() - startedAt);
    return true;
  }

  if (result?.ok) {
    void reactToMessage(socket, message?.key, decisao === 'aprovado' ? '✅' : '❌').catch(() => {});
    logAction('Orçamento', `Resposta ${decisao} confirmada para ${contact}${result.os_id ? `; OS ${result.os_id}` : ''}.`);
  } else {
    logWarn('Orçamento', `Não foi possível confirmar ${decisao} para ${contact}: ${result?.mensagem || result?.erro || 'sem orçamento pendente'}`);
  }

  logOutgoing(nomeCliente || contact, reply);
  logLatency('Orçamento / confirmação completa', performance.now() - startedAt, `resultado ${result?.ok ? 'confirmado' : 'não confirmado'}`);
  return true;
}
