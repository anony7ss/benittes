"use client";

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";

type ServiceOption = { id: string; name: string };

const QuoteRequestContext = createContext<{
  open: () => void;
  dialogId: string;
  isOpen: boolean;
} | null>(null);

export function QuoteRequestButton({ className = "btn primary" }: { className?: string }) {
  const context = useContext(QuoteRequestContext);
  if (!context) throw new Error("QuoteRequestButton requires QuoteRequestProvider.");

  return (
    <button
      type="button"
      className={className}
      data-site-quote
      aria-haspopup="dialog"
      aria-controls={context.dialogId}
      aria-expanded={context.isOpen}
      onClick={context.open}
    >
      Solicitar orçamento
    </button>
  );
}

export function QuoteRequestProvider({
  children,
  whatsappHref,
}: {
  children: ReactNode;
  whatsappHref?: string;
}) {
  const dialogId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const requestRef = useRef<AbortController | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [services, setServices] = useState<ServiceOption[]>([]);
  const [serviceId, setServiceId] = useState("");
  const [loading, setLoading] = useState(false);
  const [serviceError, setServiceError] = useState("");
  const [formError, setFormError] = useState("");
  const maxYear = new Date().getFullYear() + 1;

  useEffect(() => () => requestRef.current?.abort(), []);

  useEffect(() => {
    if (!isOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previousOverflow; };
  }, [isOpen]);

  async function loadServices() {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    setServiceError("");
    setServices([]);
    setServiceId("");

    try {
      const response = await fetch("/api/public/services", {
        cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      });
      const data = await response.json() as { services?: ServiceOption[] };
      if (!response.ok || !Array.isArray(data.services)) throw new Error("Services unavailable");
      if (!controller.signal.aborted) setServices(data.services);
    } catch {
      if (!controller.signal.aborted) {
        setServiceError("Não foi possível carregar os serviços. Tente novamente.");
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  function open() {
    if (!dialogRef.current || dialogRef.current.open) return;
    setFormError("");
    dialogRef.current.showModal();
    setIsOpen(true);
    void loadServices();
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get("name") ?? "").trim();
    const model = String(fields.get("model") ?? "").trim();
    const year = Number(fields.get("year"));
    const service = services.find((item) => item.id === serviceId);

    if (name.length < 2 || model.length < 2) {
      setFormError("Preencha seu nome e o modelo do veículo com pelo menos 2 caracteres.");
      return;
    }
    if (!Number.isInteger(year) || year < 1886 || year > maxYear) {
      setFormError(`Informe um ano entre 1886 e ${maxYear}.`);
      return;
    }
    if (!service || !whatsappHref) return;

    const message = [
      "Olá! Gostaria de solicitar um orçamento.",
      "",
      `Nome: ${name}`,
      `Modelo do veículo: ${model}`,
      `Ano: ${year}`,
      `Serviço: ${service.name}`,
    ].join("\n");

    window.location.assign(`${whatsappHref}?text=${encodeURIComponent(message)}`);
  }

  return (
    <QuoteRequestContext.Provider value={{ open, dialogId, isOpen }}>
      {children}
      <dialog
        id={dialogId}
        ref={dialogRef}
        className="quote-dialog"
        aria-labelledby={`${dialogId}-title`}
        aria-describedby={`${dialogId}-description`}
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
        onClose={() => {
          requestRef.current?.abort();
          setIsOpen(false);
        }}
      >
        <div className="quote-dialog-content">
          <div className="quote-dialog-heading">
            <h2 id={`${dialogId}-title`}>Solicitar orçamento</h2>
            <button
              type="button"
              className="quote-dialog-close"
              aria-label="Fechar solicitação de orçamento"
              onClick={() => dialogRef.current?.close()}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
          <p id={`${dialogId}-description`} className="quote-dialog-description">
            Preencha os dados e continue pelo WhatsApp.
          </p>

          <form className="quote-request-form" onSubmit={handleSubmit}>
            <label>
              <span>Seu nome</span>
              <input name="name" autoComplete="name" placeholder="Como você se chama?" minLength={2} maxLength={100} required />
            </label>
            <div className="quote-vehicle-fields">
              <label>
                <span>Modelo do veículo</span>
                <input name="model" placeholder="Ex.: Chevrolet Onix" minLength={2} maxLength={100} required />
              </label>
              <label>
                <span>Ano</span>
                <input name="year" type="number" inputMode="numeric" placeholder="Ex.: 2020" min={1886} max={maxYear} step={1} required />
              </label>
            </div>
            <label>
              <span>Serviço</span>
              <select
                name="service"
                value={serviceId}
                onChange={(event) => setServiceId(event.target.value)}
                disabled={loading || services.length === 0}
                aria-describedby={`${dialogId}-services-status`}
                aria-busy={loading}
                required
              >
                <option value="" disabled>
                  {loading ? "Carregando serviços…" : "Selecione o serviço"}
                </option>
                {services.map((service) => <option key={service.id} value={service.id}>{service.name}</option>)}
              </select>
            </label>
            <div id={`${dialogId}-services-status`} className="quote-services-status" role="status">
              {serviceError && (
                <>
                  <p>{serviceError}</p>
                  <button type="button" className="text-link" onClick={() => void loadServices()}>Tentar novamente</button>
                </>
              )}
              {!loading && !serviceError && services.length === 0 && (
                <p>Nenhum serviço disponível no momento. <a className="text-link" href="/contato/">Fale com a oficina</a>.</p>
              )}
            </div>
            {formError && <p className="quote-form-error" role="alert">{formError}</p>}
            {!whatsappHref && <p role="alert">WhatsApp indisponível no momento. <a className="text-link" href="/contato/">Fale com a oficina</a>.</p>}
            <button className="btn primary quote-submit" type="submit" disabled={loading || !serviceId || !whatsappHref}>
              Continuar pelo WhatsApp
            </button>
            <p className="quote-dialog-note">A mensagem vai abrir preenchida para você enviar.</p>
          </form>
        </div>
      </dialog>
    </QuoteRequestContext.Provider>
  );
}
