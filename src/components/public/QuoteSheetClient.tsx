"use client";

import { useCallback, useEffect, useState, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import {
  Check,
  CheckCircle2,
  Moon,
  Sun,
  XCircle,
} from "lucide-react";
import "@fontsource/poppins/latin-400.css";
import "@fontsource/poppins/latin-ext-400.css";
import "@fontsource/poppins/latin-400-italic.css";
import "@fontsource/poppins/latin-ext-400-italic.css";
import "@fontsource/poppins/latin-500.css";
import "@fontsource/poppins/latin-ext-500.css";
import "@fontsource/poppins/latin-600.css";
import "@fontsource/poppins/latin-ext-600.css";
import "@fontsource/poppins/latin-700.css";
import "@fontsource/poppins/latin-ext-700.css";
import "@/components/admin/admin.css";
import { Checkbox } from "@/components/ui/checkbox";
import { AdminStatusBadge } from "@/components/admin/StatusBadge";
import { dateText, money } from "@/components/admin/utils";
import { SkeletonBox } from "@/components/admin/Skeletons";

type PublicQuoteData = {
  quote: {
    id: string;
    title: string;
    customer_name: string | null;
    vehicle_plate: string | null;
    vehicle_info: {
      plate: string | null;
      make: string | null;
      model: string | null;
      model_year: number | null;
    } | null;
    amount: number;
    description: string | null;
    status: string;
    valid_until: string | null;
    aprovacao: string;
    aprovado_em: string | null;
    recusado_em: string | null;
    observacao_cliente: string | null;
    motivo_recusa: string | null;
    aprovacao_parcial?: boolean;
    desconto_tipo?: "percentual" | "fixo";
    desconto_valor?: number;
    permitir_aprovacao_parcial?: boolean;
    items?: Array<{
      id: string;
      name: string;
      type: "servico" | "peca";
      qty: number;
      unit_price: number;
      approved?: boolean;
    }>;
    created_at: string;
    updated_at: string;
  };
  workOrder: {
    id: string;
    reference: string;
    status: string;
    diagnosis: string | null;
    notes: string | null;
    total: number;
    created_at: string;
    updated_at: string;
  } | null;
  workshop: {
    name: string;
    whatsapp: string;
  };
};

const OS_STEPS = [
  { key: "orcamento", label: "Orçamento" },
  { key: "aprovado", label: "Aprovado" },
  { key: "na_oficina", label: "Na oficina" },
  { key: "execucao", label: "Execução" },
  { key: "concluido", label: "Concluído" },
] as const;

function getOsStepIndex(aprovacao: string, osStatus: string | null): number {
  if (aprovacao !== "aprovado") return 0;
  if (!osStatus) return 1;
  if (osStatus === "novo") return 2;
  if (osStatus === "em_andamento" || osStatus === "aguardando") return 3;
  if (osStatus === "concluido") return 4;
  return 1;
}

function osStatusLabel(status: string): string {
  switch (status) {
    case "novo":
      return "Na oficina · Na fila";
    case "aguardando":
      return "Aguardando · Peça ou liberação";
    case "em_andamento":
      return "No box · Em execução";
    case "concluido":
      return "Pronto para retirada";
    case "cancelado":
      return "Cancelado";
    default:
      return status;
  }
}

export function QuoteSheetClient({ token }: { token: string }) {
  const [data, setData] = useState<PublicQuoteData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState<"approve" | "reject" | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [selectedItemIds, setSelectedItemIds] = useState<string[]>([]);
  const [dark, setDark] = useState(false);

  // Restaura a preferência de tema salva (padrão claro) e limpa ao sair da rota
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem("benittes-quote-theme");
      const isDark = saved === "dark";
      setDark(isDark);
      document.documentElement.classList.toggle("dark", isDark);
    } catch {
      document.documentElement.classList.remove("dark");
    }
    return () => {
      document.documentElement.classList.remove("dark");
    };
  }, []);

  const toggleTheme = (e: MouseEvent<HTMLButtonElement>) => {
    const nextDark = !dark;
    const x = e.clientX || window.innerWidth / 2;
    const y = e.clientY || 32;
    const endRadius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y),
    );

    const applyTheme = () => {
      document.documentElement.classList.toggle("dark", nextDark);
      setDark(nextDark);
      try {
        window.localStorage.setItem("benittes-quote-theme", nextDark ? "dark" : "light");
      } catch {
        // ignore storage errors
      }
    };

    const docWithTransition = document as Document & {
      startViewTransition?: (cb: () => void) => { ready: Promise<void> };
    };

    if (!docWithTransition.startViewTransition) {
      applyTheme();
      return;
    }

    const transition = docWithTransition.startViewTransition(() => {
      flushSync(applyTheme);
    });

    transition.ready
      .then(() => {
        document.documentElement.animate(
          {
            clipPath: [
              `circle(0px at ${x}px ${y}px)`,
              `circle(${endRadius}px at ${x}px ${y}px)`,
            ],
          },
          {
            duration: 520,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            pseudoElement: "::view-transition-new(root)",
          },
        );
      })
      .catch(() => {
        // ignore
      });
  };

  const fetchQuote = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await fetch(`/api/public/quote/${encodeURIComponent(token)}`, {
          cache: "no-store",
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          setError(String(json.error || "Não foi possível carregar este orçamento."));
          return;
        }
        const loaded = json as PublicQuoteData;
        setData(loaded);
        if (Array.isArray(loaded.quote.items) && loaded.quote.items.length > 0 && !silent) {
          setSelectedItemIds(
            loaded.quote.items
              .filter((it) => it.approved !== false)
              .map((it) => it.id),
          );
        }
        setError(null);
      } catch {
        setError("Falha de conexão ao buscar atualização do orçamento.");
      } finally {
        setLoading(false);
      }
    },
    [token],
  );

  useEffect(() => {
    void fetchQuote(false);
  }, [fetchQuote]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void fetchQuote(true);
      }
    }, 10000);

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void fetchQuote(true);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [fetchQuote]);

  async function handleDecision(action: "approve" | "reject") {
    if (action === "approve" && quote) {
      const items = quote.items ?? [];
      if (items.length > 0) {
        const selected = quote.permitir_aprovacao_parcial === false
          ? items.filter((item) => item.approved !== false)
          : items.filter((item) => selectedItemIds.includes(item.id));
        if (selected.length === 0) {
          setError("Selecione ao menos um item com valor definido para aprovar.");
          return;
        }
        if (selected.some((item) => !Number.isFinite(item.unit_price) || item.unit_price <= 0)) {
          setError("Há itens selecionados sem preço final. Desmarque-os ou fale com a oficina para atualizar o orçamento.");
          return;
        }
        if (selected.reduce((sum, item) => sum + item.qty * item.unit_price, 0) <= 0) {
          setError("O orçamento precisa ter um valor final maior que zero para ser aprovado.");
          return;
        }
      } else if (!Number.isFinite(quote.amount) || quote.amount <= 0) {
        setError("Este orçamento ainda não tem um valor final. Fale com a oficina para atualizar a proposta.");
        return;
      }
    }

    setSubmitting(action);
    setActionMsg(null);
    setError(null);
    try {
      const res = await fetch(`/api/public/quote/${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          note,
          ...(action === "approve" && quote && (quote.items?.length ?? 0) > 0 && quote.permitir_aprovacao_parcial !== false
            ? { approved_item_ids: selectedItemIds }
            : {}),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(String(json.error || "Não foi possível registrar sua resposta."));
        return;
      }
      setData(json as PublicQuoteData);
      setNote("");
      setActionMsg(
        action === "approve"
          ? "Orçamento aprovado! Assim que o veículo entrar na oficina, o andamento será atualizado aqui."
          : "Orçamento recusado. Se quiser ajustar algum detalhe, fale conosco pelo WhatsApp.",
      );
    } catch {
      setError("Erro de conexão ao enviar sua decisão.");
    } finally {
      setSubmitting(null);
    }
  }

  const quote = data?.quote;
  const workOrder = data?.workOrder;
  const isApproved =
    quote?.aprovacao === "aprovado" || quote?.status === "concluido";
  const isRejected =
    quote?.aprovacao === "recusado" || quote?.status === "cancelado";
  const isPending = Boolean(quote && !isApproved && !isRejected);
  const quoteItems = quote?.items ?? [];
  const displayedItems = isPending && quote?.permitir_aprovacao_parcial !== false
    ? quoteItems.filter((item) => selectedItemIds.includes(item.id))
    : quoteItems.filter((item) => item.approved !== false);
  const displayedTotal = isApproved && workOrder && Number.isFinite(workOrder.total) && workOrder.total > 0
    ? workOrder.total
    : quoteItems.length > 0
      ? displayedItems.length > 0 && displayedItems.every((item) => Number.isFinite(item.unit_price) && item.unit_price > 0)
        ? (() => {
            const subtotal = displayedItems.reduce((sum, item) => sum + item.qty * item.unit_price, 0);
            const fullSubtotal = quoteItems.reduce((sum, item) => sum + item.qty * Math.max(0, item.unit_price), 0);
            const requestedDiscount = Math.max(0, Number(quote?.desconto_valor ?? 0) || 0);
            const discount = quote?.desconto_tipo === "fixo"
              ? fullSubtotal > 0 ? requestedDiscount * subtotal / fullSubtotal : 0
              : subtotal * Math.min(100, requestedDiscount) / 100;
            return Math.max(0, Math.round((subtotal - discount) * 100) / 100);
          })()
        : null
      : quote && quote.amount > 0 ? quote.amount : null;
  const selectedItemsHavePendingPrice = displayedItems.some((item) => !Number.isFinite(item.unit_price) || item.unit_price <= 0);
  const canApprove = quoteItems.length > 0
    ? displayedItems.length > 0 && !selectedItemsHavePendingPrice && displayedTotal !== null && displayedTotal > 0
    : Boolean(quote && quote.amount > 0);
  const currentStepIdx = quote
    ? getOsStepIndex(quote.aprovacao, workOrder?.status ?? null)
    : 0;
  const stepRatio = currentStepIdx / Math.max(1, OS_STEPS.length - 1);

  const vehicleParts = quote?.vehicle_info
    ? [
        quote.vehicle_info.make,
        quote.vehicle_info.model,
        quote.vehicle_info.model_year ? String(quote.vehicle_info.model_year) : null,
      ].filter(Boolean)
    : [];

  const vehicleSummary =
    vehicleParts.length > 0
      ? `${vehicleParts.join(" ")}${quote?.vehicle_plate ? ` · ${quote.vehicle_plate}` : ""}`
      : quote?.vehicle_plate || "Não informado";

  const whatsappHref =
    data?.workshop.whatsapp && quote
      ? `https://wa.me/${data.workshop.whatsapp}?text=${encodeURIComponent(
          `Olá! Estou acompanhando o orçamento "${quote.title}" pela ficha online.`,
        )}`
      : null;

  return (
    <div
      className={`admin-root quote-sheet-root ph-no-capture ${dark ? "dark" : "admin-login-light"}`}
      style={{
        display: "block",
        minHeight: "100dvh",
      }}
    >
      <div
        className="admin-page"
        style={{
          maxWidth: 980,
          margin: "0 auto",
          padding: "24px clamp(16px, 3vw, 32px) 48px",
        }}
      >
        {/* Topbar limpa apenas com a logo e controles */}
        <header
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            marginBottom: 22,
          }}
        >
          <img
            src="/benittes-logo-transparent.png"
            alt="Benittes Oficina Mecânica"
            style={{
              height: 44,
              width: "auto",
              objectFit: "contain",
              display: "block",
            }}
          />

          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="button"
              className="admin-icon-btn"
              style={{
                width: 34,
                height: 34,
                background: "var(--quote-card)",
                borderColor: "var(--quote-line)",
                color: "var(--quote-ink)",
              }}
              onClick={toggleTheme}
              aria-label={dark ? "Ativar modo claro" : "Ativar modo escuro"}
              title={dark ? "Modo claro" : "Modo escuro"}
            >
              <motion.span
                key={dark ? "sun" : "moon"}
                initial={{ rotate: -65, scale: 0.65, opacity: 0 }}
                animate={{ rotate: 0, scale: 1, opacity: 1 }}
                transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
                style={{ display: "inline-flex" }}
              >
                {dark ? <Sun size={15} /> : <Moon size={15} />}
              </motion.span>
            </button>
          </div>
        </header>

        {loading ? (
          <div className="quote-sheet-card" style={{ padding: 28 }}>
            <SkeletonBox height={26} width="35%" />
            <div style={{ height: 18 }} />
            <SkeletonBox height={64} width="100%" />
            <div style={{ height: 18 }} />
            <SkeletonBox height={180} width="100%" />
          </div>
        ) : error && !quote ? (
          <div className="quote-sheet-card" style={{ padding: 40, textAlign: "center" }}>
            <XCircle size={32} style={{ color: "#ef4444", margin: "0 auto 10px" }} />
            <h2 style={{ fontSize: 18, fontWeight: 600, marginBottom: 6 }}>
              Ficha indisponível
            </h2>
            <p style={{ color: "var(--quote-muted)", fontSize: 13.5 }}>{error}</p>
          </div>
        ) : quote ? (
          <>
            {/* Título principal limpo */}
            <div style={{ marginBottom: 20 }}>
              <h1
                style={{
                  fontSize: "clamp(24px, 3vw, 29px)",
                  fontWeight: 700,
                  letterSpacing: "-0.025em",
                  lineHeight: 1.2,
                  color: "var(--quote-ink)",
                  margin: 0,
                }}
              >
                {isApproved ? "Acompanhamento do serviço" : "Seu orçamento"}
              </h1>
            </div>

            {error && (
              <p className="admin-form-error" style={{ marginBottom: 16 }}>
                {error}
              </p>
            )}
            <AnimatePresence>
              {actionMsg && (
                <motion.p
                  initial={{ opacity: 0, y: -6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  className="admin-form-success"
                  style={{ marginBottom: 16 }}
                >
                  {actionMsg}
                </motion.p>
              )}
            </AnimatePresence>

            {/* Card de Andamento Horizontal */}
            <section
              className="quote-sheet-card"
              style={{ padding: "20px 24px 24px", marginBottom: 20 }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                  marginBottom: 22,
                  flexWrap: "wrap",
                }}
              >
                <h2
                  style={{
                    fontSize: 15,
                    fontWeight: 600,
                    color: "var(--quote-ink)",
                    margin: 0,
                  }}
                >
                  Andamento do serviço
                </h2>
                {!isRejected && workOrder?.status === "aguardando" && (
                  <span
                    style={{
                      fontSize: 12.5,
                      fontWeight: 600,
                      color: "var(--quote-accent)",
                    }}
                  >
                    Aguardando peça ou liberação
                  </span>
                )}
              </div>

              {isRejected ? (
                <div
                  style={{
                    padding: "14px 16px",
                    borderRadius: 10,
                    border: "1px solid rgba(239, 68, 68, 0.28)",
                    background: "rgba(239, 68, 68, 0.06)",
                    fontSize: 13.5,
                  }}
                >
                  <strong>Orçamento recusado</strong>
                  {quote.recusado_em ? ` em ${dateText(quote.recusado_em)}` : ""}.
                  {quote.motivo_recusa && (
                    <p style={{ marginTop: 6, color: "var(--quote-muted)", marginBottom: 0 }}>
                      Motivo informado: {quote.motivo_recusa}
                    </p>
                  )}
                </div>
              ) : (
                <div style={{ position: "relative" }}>
                  <div
                    className="quote-stepper-track"
                    style={{
                      position: "absolute",
                      top: 20,
                      left: "10%",
                      right: "10%",
                      height: 3,
                      borderRadius: 999,
                      background: "var(--quote-step-idle)",
                      zIndex: 0,
                      overflow: "hidden",
                    }}
                  >
                    <motion.div
                      initial={{ width: 0 }}
                      animate={{ width: `${stepRatio * 100}%` }}
                      transition={{ duration: 0.65, ease: [0.22, 1, 0.36, 1] }}
                      style={{
                        height: "100%",
                        borderRadius: 999,
                        background:
                          currentStepIdx === OS_STEPS.length - 1
                            ? "#16a34a"
                            : "var(--quote-accent)",
                      }}
                    />
                  </div>

                  <div className="quote-stepper">
                    {OS_STEPS.map((step, idx) => {
                      const isCompleted = idx < currentStepIdx || (idx === OS_STEPS.length - 1 && currentStepIdx === OS_STEPS.length - 1);
                      const isCurrent = idx === currentStepIdx;
                      const isActiveOrDone = idx <= currentStepIdx;
                      const stepBg =
                        currentStepIdx === OS_STEPS.length - 1
                          ? "#16a34a"
                          : isActiveOrDone
                            ? "var(--quote-accent)"
                            : "var(--quote-step-idle)";

                      return (
                        <div
                          key={step.key}
                          style={{
                            position: "relative",
                            zIndex: 1,
                            display: "flex",
                            flexDirection: "column",
                            alignItems: "center",
                            textAlign: "center",
                            gap: 10,
                            padding: "0 4px",
                          }}
                        >
                          <motion.div
                            animate={{ scale: isCurrent ? 1.06 : 1 }}
                            transition={{
                              type: "spring",
                              stiffness: 360,
                              damping: 26,
                            }}
                            style={{
                              width: 40,
                              height: 40,
                              borderRadius: 999,
                              display: "grid",
                              placeItems: "center",
                              background: stepBg,
                              color: isActiveOrDone
                                ? "#ffffff"
                                : "var(--quote-step-idle-ink)",
                              fontSize: 15,
                              fontWeight: 600,
                              boxShadow: isCurrent
                                ? "0 0 0 4px var(--quote-card)"
                                : "0 0 0 3px var(--quote-card)",
                            }}
                          >
                            {isCompleted ? <Check size={17} strokeWidth={2.5} /> : idx + 1}
                          </motion.div>

                          <div
                            style={{
                              fontSize: 13.5,
                              fontWeight: isCurrent ? 600 : 500,
                              color: isCurrent
                                ? currentStepIdx === OS_STEPS.length - 1
                                  ? "#16a34a"
                                  : "var(--quote-accent)"
                                : isActiveOrDone
                                  ? "var(--quote-ink)"
                                  : "var(--quote-muted)",
                              lineHeight: 1.25,
                            }}
                          >
                            {step.label}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>

            {/* Grade 2 colunas */}
            <div className="quote-sheet-grid">
              {/* Coluna esquerda: Detalhes do orçamento */}
              <section className="quote-sheet-card" style={{ padding: 24 }}>
                <div
                  style={{
                    paddingBottom: 18,
                    borderBottom: "1px solid var(--quote-line)",
                  }}
                >
                  <div style={{ marginBottom: 10 }}>
                    <AdminStatusBadge
                      status={
                        isApproved
                          ? workOrder?.status ?? "concluido"
                          : isRejected
                            ? "cancelado"
                            : "aguardando"
                      }
                      label={
                        isApproved
                          ? workOrder
                            ? osStatusLabel(workOrder.status)
                            : "Aprovado"
                          : isRejected
                            ? "Recusado"
                            : "Aguardando aprovação"
                      }
                    />
                  </div>
                  <h2
                    style={{
                      fontSize: "clamp(18px, 2.2vw, 21px)",
                      fontWeight: 700,
                      letterSpacing: "-0.015em",
                      lineHeight: 1.3,
                      color: "var(--quote-ink)",
                      margin: 0,
                    }}
                  >
                    {quote.title}
                  </h2>
                </div>

                {/* Cliente / Veículo / Validade */}
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                    gap: 16,
                    padding: "18px 0",
                    borderBottom: "1px solid var(--quote-line)",
                  }}
                >
                  <div>
                    <span
                      style={{
                        display: "block",
                        fontSize: 12.5,
                        color: "var(--quote-muted)",
                        marginBottom: 2,
                      }}
                    >
                      Cliente
                    </span>
                    <strong style={{ fontSize: 14.5, fontWeight: 600, color: "var(--quote-ink)" }}>
                      {quote.customer_name || "Não informado"}
                    </strong>
                  </div>

                  <div>
                    <span
                      style={{
                        display: "block",
                        fontSize: 12.5,
                        color: "var(--quote-muted)",
                        marginBottom: 2,
                      }}
                    >
                      Veículo
                    </span>
                    <strong style={{ fontSize: 14.5, fontWeight: 600, color: "var(--quote-ink)" }}>
                      {vehicleSummary}
                    </strong>
                  </div>

                  {quote.valid_until && (
                    <div>
                      <span
                        style={{
                          display: "block",
                          fontSize: 12.5,
                          color: "var(--quote-muted)",
                          marginBottom: 2,
                        }}
                      >
                        Validade
                      </span>
                      <strong style={{ fontSize: 14.5, fontWeight: 600, color: "var(--quote-ink)" }}>
                        {dateText(quote.valid_until)}
                      </strong>
                    </div>
                  )}
                </div>

                {/* Serviços e peças */}
                <div
                  style={{
                    padding: "18px 0",
                    borderBottom: "1px solid var(--quote-line)",
                  }}
                >
                  <span
                    style={{
                      display: "block",
                      fontSize: 13.5,
                      fontWeight: 600,
                      color: "var(--quote-ink)",
                      marginBottom: 12,
                    }}
                  >
                    Serviços e peças
                  </span>

                  {quote.items && quote.items.length > 0 ? (
                    <div style={{ display: "grid", gap: 10, marginBottom: quote.description ? 14 : 0 }}>
                      {quote.items.map((item) => {
                        const checked = isPending
                          ? selectedItemIds.includes(item.id)
                          : item.approved !== false;
                        const itemTotal = Math.max(1, item.qty) * Math.max(0, item.unit_price);
                        const showSubtitle =
                          item.qty > 1 ||
                          (!isPending && item.approved === false);

                        return (
                          <label
                            key={item.id}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 12,
                              cursor: isPending && quote.permitir_aprovacao_parcial !== false ? "pointer" : "default",
                              opacity: checked ? 1 : 0.48,
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                              {isPending && quote.permitir_aprovacao_parcial !== false && (
                                <Checkbox
                                  checked={checked}
                                  onCheckedChange={(val) => {
                                    setSelectedItemIds((prev) =>
                                      val === true
                                        ? [...prev, item.id]
                                        : prev.filter((id) => id !== item.id),
                                    );
                                  }}
                                />
                              )}
                              <div style={{ minWidth: 0 }}>
                                <div style={{ fontSize: 14, fontWeight: 500, color: "var(--quote-ink)" }}>
                                  {item.name}
                                </div>
                                {showSubtitle && (
                                  <div style={{ fontSize: 12, color: "var(--quote-muted)" }}>
                                    {item.type === "peca" ? "Peça" : "Serviço"}
                                    {item.qty > 1 ? ` · Qtd: ${item.qty}` : ""}
                                    {!isPending && item.approved === false ? " · Não aprovado" : ""}
                                  </div>
                                )}
                              </div>
                            </div>
                            <strong
                              style={{
                                fontSize: 14,
                                fontWeight: 600,
                                color: "var(--quote-ink)",
                                flexShrink: 0,
                              }}
                            >
                              {item.unit_price > 0 ? money(itemTotal) : "A definir"}
                            </strong>
                          </label>
                        );
                      })}

                      {isPending && selectedItemsHavePendingPrice && (
                        <p style={{ margin: "4px 0 0", color: "var(--quote-muted)", fontSize: 12 }}>
                          A oficina ainda está confirmando o valor deste item. Você pode aprovar os itens com valor confirmado e pedir a atualização dos demais.
                        </p>
                      )}
                    </div>
                  ) : null}

                  {quote.description && (
                    <p
                      style={{
                        fontSize: 14,
                        lineHeight: 1.6,
                        whiteSpace: "pre-wrap",
                        color: "var(--quote-ink)",
                        margin: 0,
                      }}
                    >
                      {quote.description}
                    </p>
                  )}

                  {!quote.description && (!quote.items || quote.items.length === 0) && (
                    <p
                      style={{
                        fontSize: 14,
                        lineHeight: 1.6,
                        color: "var(--quote-muted)",
                        margin: 0,
                      }}
                    >
                      Detalhes conforme alinhado com a oficina.
                    </p>
                  )}
                </div>

                {/* Total na base do card */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "baseline",
                    justifyContent: "space-between",
                    gap: 12,
                    paddingTop: 18,
                  }}
                >
                  <span style={{ fontSize: 14.5, fontWeight: 500, color: "var(--quote-muted)" }}>
                    {isPending && quote.items && quote.items.length > 0 && quote.permitir_aprovacao_parcial !== false
                      ? `Total (${displayedItems.length}/${quote.items.length} itens)`
                      : "Total"}
                  </span>
                  <strong
                    style={{
                      fontSize: 22,
                      fontWeight: 700,
                      letterSpacing: "-0.02em",
                      color: "var(--quote-ink)",
                    }}
                  >
                    {displayedTotal === null ? "A definir" : money(displayedTotal)}
                  </strong>
                </div>
              </section>

              {/* Coluna direita: Aprovação ou Informações da OS */}
              <div style={{ display: "grid", gap: 16 }}>
                <section className="quote-sheet-card" style={{ padding: 24 }}>
                  {isPending ? (
                    <>
                      <h2
                        style={{
                          fontSize: 16,
                          fontWeight: 700,
                          color: "var(--quote-ink)",
                          margin: "0 0 8px",
                        }}
                      >
                        Aprovação
                      </h2>
                      <span
                        style={{
                          display: "block",
                          fontSize: 13,
                          color: "var(--quote-muted)",
                          marginBottom: 4,
                        }}
                      >
                        Valor total
                      </span>
                      <div
                        style={{
                          fontSize: 26,
                          fontWeight: 700,
                          letterSpacing: "-0.02em",
                          color: "var(--quote-ink)",
                          marginBottom: 16,
                        }}
                      >
                        {displayedTotal === null ? "A definir" : money(displayedTotal)}
                      </div>

                      <div style={{ marginBottom: 14 }}>
                        <textarea
                          id="quote-client-note"
                          className="admin-textarea"
                          rows={2}
                          placeholder="Observação..."
                          aria-label="Observação"
                          value={note}
                          onChange={(e) => setNote(e.target.value)}
                          disabled={submitting !== null}
                          style={{
                            width: "100%",
                            minHeight: 68,
                            padding: "10px 12px",
                            borderRadius: 8,
                            border: "1px solid var(--quote-line)",
                            background: "var(--quote-card)",
                            color: "var(--quote-ink)",
                            fontSize: 13.5,
                            lineHeight: 1.45,
                            resize: "vertical",
                          }}
                        />
                      </div>

                      <div style={{ display: "grid", gap: 6 }}>
                        <button
                          type="button"
                          className="quote-sheet-primary"
                          disabled={submitting !== null || !canApprove}
                          onClick={() => void handleDecision("approve")}
                        >
                          {submitting === "approve" ? "Aprovando..." : "Aprovar orçamento"}
                        </button>

                        <button
                          type="button"
                          className="quote-sheet-reject"
                          disabled={submitting !== null}
                          onClick={() => void handleDecision("reject")}
                        >
                          {submitting === "reject" ? "Registrando..." : "Recusar"}
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <h2
                        style={{
                          fontSize: 16,
                          fontWeight: 700,
                          color: "var(--quote-ink)",
                          margin: "0 0 12px",
                        }}
                      >
                        Informações da OS
                      </h2>
                      <div style={{ display: "grid", gap: 10, fontSize: 13.5 }}>
                        {quote.aprovado_em && (
                          <div>
                            <span style={{ color: "var(--quote-muted)" }}>
                              Aprovado em:{" "}
                            </span>
                            <strong style={{ color: "var(--quote-ink)" }}>
                              {dateText(quote.aprovado_em)}
                            </strong>
                          </div>
                        )}
                        {workOrder?.diagnosis && (
                          <div
                            style={{
                              padding: "10px 12px",
                              borderRadius: 8,
                              border: "1px solid var(--quote-line)",
                              background: "var(--quote-soft)",
                            }}
                          >
                            <strong style={{ display: "block", marginBottom: 4, color: "var(--quote-ink)" }}>
                              Diagnóstico técnico
                            </strong>
                            <span style={{ color: "var(--quote-muted)" }}>
                              {workOrder.diagnosis}
                            </span>
                          </div>
                        )}
                        {quote.observacao_cliente && (
                          <div
                            style={{
                              padding: "10px 12px",
                              borderRadius: 8,
                              border: "1px solid var(--quote-line)",
                              background: "var(--quote-soft)",
                            }}
                          >
                            <strong style={{ display: "block", marginBottom: 4, color: "var(--quote-ink)" }}>
                              Sua observação
                            </strong>
                            <span style={{ color: "var(--quote-muted)" }}>
                              {quote.observacao_cliente}
                            </span>
                          </div>
                        )}
                        {!workOrder?.diagnosis && !quote.observacao_cliente && (
                          <p style={{ color: "var(--quote-muted)", margin: 0, lineHeight: 1.5 }}>
                            Qualquer atualização da oficina aparece automaticamente aqui nesta página.
                          </p>
                        )}
                      </div>
                    </>
                  )}

                  {whatsappHref && (
                    <div
                      style={{
                        marginTop: 18,
                        paddingTop: 16,
                        borderTop: "1px solid var(--quote-line)",
                      }}
                    >
                      <div
                        style={{
                          fontSize: 13.5,
                          fontWeight: 600,
                          color: "var(--quote-ink)",
                          marginBottom: 4,
                        }}
                      >
                        Precisa de ajuda?
                      </div>
                      <a
                        href={whatsappHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        style={{
                          fontSize: 13.5,
                          fontWeight: 500,
                          color: "var(--quote-accent)",
                          textDecoration: "none",
                        }}
                      >
                        Fale com a oficina
                      </a>
                    </div>
                  )}
                </section>
              </div>
            </div>

            {/* Rodapé discreto */}
            <footer
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 6,
                marginTop: 28,
                fontSize: 12.5,
                color: "var(--quote-muted)",
              }}
            >
              <CheckCircle2 size={14} />
              <span>{data?.workshop.name || "Benittes Oficina Mecânica"}</span>
            </footer>
          </>
        ) : null}
      </div>
    </div>
  );
}
