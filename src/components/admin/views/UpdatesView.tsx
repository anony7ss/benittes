"use client";

import { useState } from "react";
import { ArrowLeft, ArrowRight, History } from "lucide-react";

const RELEASES = [
  {
    date: "2026-11-30",
    dateLabel: "30 nov. 2026",
    category: "Bot WhatsApp",
    title: "Conexão LID estabilizada e sem falhas de retransmissão",
    text: "O envio pelo WhatsApp passou a manter a mesma sessão criptográfica (LID) ao enviar orçamentos e responder clientes, eliminando falhas de retransmissão na aprovação, timeout inicial e avisos repetidos na sincronização.",
  },
  {
    date: "2026-11-30",
    dateLabel: "30 nov. 2026",
    category: "Bot WhatsApp e IA",
    title: "Dados ao vivo do painel, agendamentos flexíveis e mais naturalidade",
    text: "Consultas de OS, orçamentos (com link da ficha) e agendamentos agora leem o painel em tempo real. A IA agenda avaliações mesmo sem serviço cadastrado no catálogo, permite remarcar, corrigir ou cancelar horários, reage com emojis contextuais e diferencia pausa de almoço de oficina fechada.",
  },
  {
    date: "2026-11-30",
    dateLabel: "30 nov. 2026",
    category: "Bot e Painel",
    title: "Alertas do site, agrupamento de mensagens e regras comerciais",
    text: "Novas opções configuráveis e desligáveis no módulo Bot: aviso no WhatsApp ao receber contato pelo site (/contato), agrupamento de mensagens seguidas antes da IA responder e cadastro de informações comerciais (Pix, parcelamento, peças e guincho).",
  },
  {
    date: "2026-11-30",
    dateLabel: "30 nov. 2026",
    category: "Ficha Online e TV",
    title: "Novo visual da Ficha Online e logos transparentes em todo o site",
    text: "A ficha de acompanhamento (/f/) ganhou layout mais limpo em 5 etapas, exibe o valor atualizado da OS e salva a preferência de tema claro/escuro. A logo transparente foi aplicada em todo o site, painel e TV, e o Painel TV recebeu limite ampliado para múltiplas telas.",
  },
  {
    date: "2026-11-30",
    dateLabel: "30 nov. 2026",
    category: "Site público",
    title: "Central legal, gerenciamento de cookies, Como chegar e WhatsApp",
    text: "Adicionadas a central unificada de Termos, Privacidade e Cookies (LGPD) com banner interativo de preferências, a página Como chegar com mapa integrado e o atalho flutuante do WhatsApp no site.",
  },
  {
    date: "2026-11-29",
    dateLabel: "29 nov. 2026",
    category: "Bot WhatsApp",
    title: "Gere e leia o QR Code pelo próprio painel",
    text: "Na área Bot, clique em “Gerar QR Code”. O código aparece no painel para você vincular o WhatsApp pelo celular, sem precisar de ajuda externa. A tela também mostra quando o bot está conectando, aguardando o QR ou conectado.",
  },
  {
    date: "2026-11-29",
    dateLabel: "29 nov. 2026",
    category: "Bot WhatsApp e IA",
    title: "Respostas mais rápidas e tempos visíveis",
    text: "Saudações simples recebem resposta direta. O terminal agora mostra a duração da fila, das chamadas ao provedor de IA, das ferramentas e do envio pelo WhatsApp, ajudando a localizar esperas no atendimento.",
  },
  {
    date: "2026-11-29",
    dateLabel: "29 nov. 2026",
    category: "Chat WhatsApp",
    title: "Conversas atualizadas com menos espera",
    text: "O painel busca mensagens e mudanças de atendimento desde a última sincronização e atualiza as contagens de não lidas. Se a conversa mudar demais para uma atualização incremental, ele recarrega a lista completa para manter os dados corretos.",
  },
  {
    date: "2026-11-29",
    dateLabel: "29 nov. 2026",
    category: "Painel e relatórios",
    title: "Listas e indicadores sem corte de registros",
    text: "Listas, seletores e relatórios carregam os registros em páginas sucessivas. O indicador “A Receber” considera todas as contas, vendas e ordens em aberto, e o faturamento do painel acompanha até 12 meses.",
  },
  {
    date: "2026-11-29",
    dateLabel: "29 nov. 2026",
    category: "Bot WhatsApp",
    title: "Fila de mensagens e lembretes mais resiliente",
    text: "Envios interrompidos podem voltar à fila após uma falha do processador. Os lembretes percorrem lotes sucessivos, sem parar nos primeiros 200 registros, e continuam protegidos contra duplicação.",
  },
  {
    date: "2026-11-29",
    dateLabel: "29 nov. 2026",
    category: "Painel e bot",
    title: "Falhas de sincronização mais fáceis de identificar",
    text: "Erros ao registrar mensagens, status do bot e controles de conversa aparecem no terminal. Assim fica mais simples perceber quando o atendimento do WhatsApp não conseguiu atualizar o painel.",
  },
  {
    date: "2026-11-29",
    dateLabel: "29 nov. 2026",
    category: "Galeria do site",
    title: "Envios em lote atualizam a galeria ao terminar",
    text: "Ao adicionar vários arquivos, a lista da galeria é atualizada depois que o lote termina, reduzindo recargas repetidas durante o envio.",
  },
  {
    date: "2026-11-28",
    dateLabel: "28 nov. 2026",
    category: "WhatsApp",
    title: "Conversas atendidas pelo painel",
    text: "A nova aba Chat reúne as conversas e os contatos. A equipe pode responder por texto, enviar fotos, vídeos e áudios, gravar áudio, arquivar conversas e pausar o bot por um período escolhido. Quando não há nome salvo, o contato aparece como Cliente.",
  },
  {
    date: "2026-11-28",
    dateLabel: "28 nov. 2026",
    category: "Bot WhatsApp",
    title: "Sessão preservada ao reiniciar",
    text: "Ligar, desligar ou reiniciar o bot mantém a conta vinculada. Se a sessão precisar de conexão novamente, o painel mostra o estado e oferece a opção de reconectar.",
  },
  {
    date: "2026-11-28",
    dateLabel: "28 nov. 2026",
    category: "Orçamentos e WhatsApp",
    title: "Avisos automáticos sem repetição",
    text: "O vínculo entre orçamento aprovado e ordem de serviço foi reforçado para evitar ordens e pedidos de aprovação duplicados. O histórico do chat também agrupa avisos automáticos iguais enviados em sequência.",
  },
  {
    date: "2026-11-28",
    dateLabel: "28 nov. 2026",
    category: "Ordens de serviço",
    title: "Finalização mais segura",
    text: "Ao concluir uma OS, o sistema registra o recebimento, a venda e as peças usadas como uma única operação. Se faltar estoque, a conclusão é interrompida para você corrigir antes. Repetir o clique não cria lançamentos duplicados.",
  },
  {
    date: "2026-11-28",
    dateLabel: "28 nov. 2026",
    category: "Orçamentos",
    title: "Uma OS por orçamento aprovado",
    text: "Quando um cliente aprova um orçamento, o sistema evita criar duas ordens para a mesma aprovação, mesmo se o processo for repetido.",
  },
  {
    date: "2026-11-28",
    dateLabel: "28 nov. 2026",
    category: "Estoque e compras",
    title: "Compra ligada ao estoque e ao financeiro",
    text: "Ao registrar uma compra, a quantidade e o custo médio do item são atualizados juntos. Se você escolher criar uma conta a pagar, ela fica ligada à entrada da peça.",
  },
  {
    date: "2026-11-28",
    dateLabel: "28 nov. 2026",
    category: "Estoque",
    title: "Histórico de movimentações",
    text: "Entradas, ajustes e peças usadas em ordens de serviço passam a deixar um registro consultável, com quantidade, custo e motivo.",
  },
  {
    date: "2026-11-28",
    dateLabel: "28 nov. 2026",
    category: "Histórico da oficina",
    title: "Mais contexto dentro da OS",
    text: "A ficha da ordem reúne mudanças de etapa, atualizações, vistorias vinculadas e peças baixadas, para facilitar a consulta do que aconteceu.",
  },
  {
    date: "2026-11-28",
    dateLabel: "28 nov. 2026",
    category: "Clientes",
    title: "Lembretes de retorno",
    text: "Agora você pode combinar um próximo contato com o cliente, escolher o canal e a data, e marcar o lembrete como concluído no perfil dele.",
  },
  {
    date: "2026-11-28",
    dateLabel: "28 nov. 2026",
    category: "Relatórios",
    title: "Custos reais das peças por OS",
    text: "Os relatórios podem considerar o custo das peças que saíram do estoque para cada ordem e filtrar os dados por período e responsável.",
  },
  {
    date: "2026-11-28",
    dateLabel: "28 nov. 2026",
    category: "Painel e WhatsApp",
    title: "Falhas mais claras e mensagens recuperáveis",
    text: "Se o banco falhar, o painel mostra um aviso em vez de apresentar um zero enganoso. Mensagens interrompidas podem voltar à fila com novas tentativas; falhas também podem ser reenviadas pelo módulo do WhatsApp.",
  },
  {
    date: "2026-11-27",
    dateLabel: "27 nov. 2026",
    category: "Orçamentos e ordens de serviço",
    title: "Orçamento aprovado pode abrir uma OS automaticamente",
    text: "Com a opção ativada, a aprovação cria uma ordem vinculada ao orçamento. A automação pode ser desligada nas configurações, e o sistema evita repetir a mesma OS.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Galeria do site",
    title: "Fotos e vídeos gerenciados pelo painel",
    text: "A equipe pode adicionar e organizar as mídias da galeria pública e escolher quais aparecem na página inicial.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Privacidade e site",
    title: "Analytics respeita a escolha de cookies",
    text: "A ferramenta de métricas só inicia a coleta quando a pessoa autoriza a categoria de análise no aviso de cookies.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Configurações do site",
    title: "Contatos públicos atualizados pelas configurações",
    text: "Telefone, WhatsApp, e-mail e redes sociais configurados pela oficina agora alimentam os pontos de contato do site.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Site público",
    title: "Mapa da página Como chegar carrega direto",
    text: "A página de localização abre o mapa sem depender de uma etapa de carregamento que fazia a visualização demorar.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Desempenho",
    title: "Painel mais rápido ao abrir e atualizar",
    text: "As consultas do painel foram enxugadas e as funções do site passaram a rodar em uma região mais próxima do banco de dados.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Acesso e segurança",
    title: "Sessão do painel protegida por cookie",
    text: "O acesso autenticado fica em um cookie protegido pelo navegador. A verificação de sessão também retorna uma resposta clara quando não há login ativo.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Conta e equipe",
    title: "Cargos e permissões da equipe",
    text: "O proprietário pode cadastrar membros e definir quais áreas cada cargo pode consultar ou alterar.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Bot WhatsApp",
    title: "Pausas e rotinas configuráveis",
    text: "A equipe pode pausar a IA durante um atendimento e configurar automações e lembretes do WhatsApp para tarefas repetitivas.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Imagens do site",
    title: "Fotos públicas mais leves",
    text: "As fotos da oficina usam versões WebP em diferentes tamanhos, ajudando a carregar as páginas com menos dados.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Painel",
    title: "Navegação organizada por categorias",
    text: "Os módulos do painel ficam agrupados em categorias que podem ser abertas ou fechadas, e essa escolha permanece salva no navegador.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Agenda e ordens de serviço",
    title: "Quadros mais fáceis de usar no celular",
    text: "Os quadros e ações do painel receberam ajustes para caber melhor em telas menores e facilitar a navegação por toque.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "TV da oficina",
    title: "Tela da oficina com tema e atualização ajustados",
    text: "Os controles de tema e atualização da TV foram corrigidos para manter as informações da oficina legíveis e atualizadas.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Agenda",
    title: "Agendamentos mostram mais informações úteis",
    text: "Os cartões destacam o horário, o serviço, o cliente e o veículo, com ações para abrir a conversa ou cuidar do agendamento.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Serviços",
    title: "Catálogo organizado por categorias",
    text: "Os serviços da oficina podem ser organizados em categorias próprias, facilitando encontrar e manter o catálogo atualizado.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Ordens e orçamentos",
    title: "Formulários de cadastro mais claros",
    text: "Os fluxos de cadastro de ordens e orçamentos foram organizados para separar informações do veículo, serviço, execução e valores.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Aparência do painel",
    title: "Tema claro padrão e troca ajustada no celular",
    text: "O painel abre no tema claro por padrão, e a troca de tema no celular foi ajustada para funcionar melhor com o menu aberto.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Documentos legais",
    title: "Termos e políticas mais fáceis de acessar no celular",
    text: "O menu das páginas de termos, privacidade e cookies foi ajustado para permanecer visível e utilizável em telas menores.",
  },
  {
    date: "2026-11-26",
    dateLabel: "26 nov. 2026",
    category: "Mensagens de clientes",
    title: "Contatos do site disponíveis no painel",
    text: "As mensagens enviadas pelo formulário público podem ser consultadas pela equipe na área de contatos do painel.",
  },
  {
    date: "2026-11-25",
    dateLabel: "25 nov. 2026",
    category: "Preços e serviços",
    title: "Preço de serviço pode variar por veículo",
    text: "A oficina pode cadastrar uma tarifa para marca, modelo e ano. O sistema considera essa regra ao montar o orçamento e apresenta ao cliente o valor confirmado para o serviço.",
  },
  {
    date: "2026-11-25",
    dateLabel: "25 nov. 2026",
    category: "Carregamento do painel",
    title: "Indicadores mostram quando os dados estão carregando",
    text: "As áreas que dependem do banco exibem placeholders enquanto os dados chegam, sem trocar a página inteira por uma tela de espera.",
  },
  {
    date: "2026-11-25",
    dateLabel: "25 nov. 2026",
    category: "Clientes e auditoria",
    title: "Listas longas divididas em páginas",
    text: "Clientes e registros de auditoria podem ser consultados em páginas menores, facilitando encontrar itens sem carregar uma lista enorme de uma vez.",
  },
  {
    date: "2026-11-25",
    dateLabel: "25 nov. 2026",
    category: "Acesso e segurança",
    title: "Confirmação extra para proteger a conta",
    text: "Alterações de segurança pedem confirmação da senha, e a conta pode usar verificação em duas etapas para reforçar o acesso.",
  },
];

const PAGE_SIZE = 4;

const latestReleaseDate = RELEASES[0]?.date
  ? new Date(`${RELEASES[0].date}T12:00:00Z`).toLocaleDateString("pt-BR", {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    })
  : "30 de novembro de 2026";

export function UpdatesView() {
  const [page, setPage] = useState(0);
  const pageCount = Math.ceil(RELEASES.length / PAGE_SIZE);
  const first = page * PAGE_SIZE;
  const current = RELEASES.slice(first, first + PAGE_SIZE);

  return (
    <div className="admin-updates">
      <header className="admin-page-title">
        <div>
          <h1>Novidades</h1>
        </div>
        <span className="admin-updates-date">Atualizado até {latestReleaseDate}</span>
      </header>

      <section className="admin-updates-intro" aria-label="Resumo desta atualização">
        <span className="admin-updates-icon" aria-hidden="true"><History size={18} /></span>
        <p>Veja as melhorias recentes no atendimento pelo WhatsApp, no QR Code, na sincronização do chat e nos relatórios do painel.</p>
      </section>

      <section className="admin-updates-grid" aria-label={`Notas de atualização, página ${page + 1} de ${pageCount}`}>
        {current.map((release, index) => (
          <article className="admin-updates-card" key={release.title} style={{ animationDelay: `${index * 45}ms` }}>
            <div className="admin-updates-card-meta">
              <span className="admin-updates-category">{release.category}</span>
              <time className="admin-updates-entry-date" dateTime={release.date}>{release.dateLabel}</time>
            </div>
            <h2>{release.title}</h2>
            <p>{release.text}</p>
          </article>
        ))}
      </section>

      <nav className="admin-updates-pagination" aria-label="Paginação das novidades">
        <span>{first + 1}–{Math.min(first + PAGE_SIZE, RELEASES.length)} de {RELEASES.length} novidades</span>
        <div>
          <button type="button" className="admin-secondary" onClick={() => setPage((value) => Math.max(0, value - 1))} disabled={page === 0}>
            <ArrowLeft size={14} /> Anterior
          </button>
          <span aria-live="polite">Página {page + 1} de {pageCount}</span>
          <button type="button" className="admin-secondary" onClick={() => setPage((value) => Math.min(pageCount - 1, value + 1))} disabled={page >= pageCount - 1}>
            Próxima <ArrowRight size={14} />
          </button>
        </div>
      </nav>
    </div>
  );
}
