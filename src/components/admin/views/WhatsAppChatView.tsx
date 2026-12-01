"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import { motion, useReducedMotion } from "framer-motion";
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  Bot,
  Calendar,
  Car,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  ClipboardList,
  Clock3,
  FileText,
  Info,
  LoaderCircle,
  Lock,
  MessageCircle,
  Mic,
  MoreHorizontal,
  PanelRightClose,
  Paperclip,
  Pause,
  Pencil,
  Play,
  Plus,
  Search,
  Send,
  SlidersHorizontal,
  SquarePen,
  Trash2,
  Wallet,
  X,
  Zap,
} from "lucide-react";
import type { PanelMember } from "../../../lib/supabase";
import { hasModulePermission } from "../../../admin/permissions";
import { routeFor } from "../../../admin/navigation";
import { getChatUploadClient } from "../../../lib/chatUploadClient";
import { confirmModal } from "../ConfirmDialog";
import { saveVehicleOwnerLookup } from "../utils";

type ChatMessage = {
  id: string;
  phone: string;
  direction: "incoming" | "outgoing";
  senderName: string | null;
  body: string;
  mediaType: "image" | "audio" | "video" | "text" | null;
  mediaUrl: string | null;
  status: string;
  createdAt: string;
  outboxId?: string | null;
  kind?: string | null;
};

type ChatVehicle = { id: string; plate: string; make: string | null; model: string; year: number | null };
type ChatConversation = {
  phone: string;
  resolvedName?: string | null;
  unread: number;
  lastMessage: ChatMessage;
  client: { id: string; name: string; vehicles: ChatVehicle[] } | null;
  control: {
    aiPaused: boolean;
    aiPausedUntil: string | null;
    archived: boolean;
    assignedTo: string | null;
    note: string;
    lastReadAt: string | null;
  };
};
type ChatMember = { user_id: string; full_name: string | null; email: string };
type SavedChatSelection = { phone: string; archived: boolean };

const CHAT_SELECTION_STORAGE_KEY = "benittes_whatsapp_chat_last_selection";
type BotStatus = { status: string; profileName: string | null; phoneConnected: string | null; lastHeartbeat: string | null } | null;
type ConversationSyncResponse = {
  conversations?: ChatConversation[];
  members?: ChatMember[];
  bot?: BotStatus;
  incremental?: boolean;
  cursor?: string;
  syncCursor?: string;
  syncMessageIds?: string[];
  events?: ChatMessage[];
  controls?: Array<{ phone: string; control: ChatConversation["control"] }>;
  resetRequired?: boolean;
};

const PAUSE_OPTIONS = [
  { value: 15, label: "15 minutos" },
  { value: 30, label: "30 minutos" },
  { value: 60, label: "1 hora" },
  { value: 240, label: "4 horas" },
  { value: 1440, label: "24 horas" },
  { value: 10080, label: "7 dias" },
  { value: 0, label: "Até eu reativar" },
];

function normalizeMessage(value: Record<string, unknown>): ChatMessage | null {
  if (typeof value.id !== "string" || typeof value.phone !== "string") return null;
  const mediaType = value.mediaType ?? value.media_type;
  const storedPath = value.mediaUrl ?? value.media_url;
  let mediaUrl: string | null = null;
  if (typeof storedPath === "string") {
    if (storedPath.startsWith("/api/admin/chat/media?")) mediaUrl = storedPath;
    else if (/^[0-9]{12,13}\/[0-9a-f-]{36}\.(jpg|png|webp|gif|ogg|opus|mp3|m4a|webm|mp4)$/i.test(storedPath)) {
      mediaUrl = `/api/admin/chat/media?path=${encodeURIComponent(storedPath)}&type=${encodeURIComponent(String(mediaType || "image"))}`;
    }
  }
  const direction = value.direction === "outgoing" ? "outgoing" : "incoming";
  return {
    id: value.id,
    phone: value.phone,
    direction,
    senderName: typeof value.senderName === "string" ? value.senderName : typeof value.sender_name === "string" ? value.sender_name : null,
    body: typeof value.body === "string" ? value.body : "",
    mediaType: mediaType === "image" || mediaType === "audio" || mediaType === "video" || mediaType === "text" ? mediaType : null,
    mediaUrl,
    status: typeof value.status === "string" ? value.status : "received",
    createdAt: typeof value.createdAt === "string" ? value.createdAt : typeof value.created_at === "string" ? value.created_at : new Date().toISOString(),
    outboxId: typeof value.outboxId === "string" ? value.outboxId : typeof value.outbox_id === "string" ? value.outbox_id : null,
    kind: typeof value.kind === "string" ? value.kind : null,
  };
}


function formatPhone(phone: string) {
  const digits = phone.replace(/\D/g, "");
  if (digits.startsWith("55") && digits.length >= 12) {
    const local = digits.slice(2);
    return `+55 (${local.slice(0, 2)}) ${local.slice(2, local.length - 4)}-${local.slice(-4)}`;
  }
  return phone;
}

function initials(name: string) {
  const words = name.trim().split(/\s+/).map((word) => word.match(/[\p{L}\p{N}]/u)?.[0] ?? "").filter(Boolean);
  return (words.length > 1 ? `${words[0]}${words.at(-1)}` : name.trim().replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2) || "CL").toUpperCase();
}

function conversationDisplayName(conversation: ChatConversation) {
  const savedName = conversation.client?.name.trim();
  if (savedName) return savedName;
  const resolved = conversation.resolvedName?.trim();
  if (resolved) return resolved;
  const senderName = conversation.lastMessage.direction === "incoming"
    ? conversation.lastMessage.senderName?.trim()
    : "";
  if (senderName && !/^(?:cliente|contato|oficina fechada(?:\s*\(autom[aá]tico\))?|pausa \/ almoço(?:\s*\(autom[aá]tico\))?|mensagem autom[aá]tica|sistema|bot ia|equipe)$/i.test(senderName)) return senderName;
  return "Cliente";
}

const QUICK_REPLIES = [
  "Olá! Como posso ajudar com o seu veículo hoje?",
  "Seu orçamento já está pronto! Posso enviar os detalhes por aqui?",
  "Seu veículo já está pronto para retirada na oficina!",
  "Para agilizar, pode me informar a placa ou modelo/ano do veículo?",
];

function shortTime(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) {
    return date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  }
  if (date.toDateString() === yesterday.toDateString()) {
    return "Ontem";
  }
  return date.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
}

function formatAudioClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function AudioMessagePlayer({ src }: { src: string }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [rate, setRate] = useState<1 | 1.5 | 2>(1);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    const onTime = () => setCurrentTime(el.currentTime || 0);
    const onMeta = () => setDuration(Number.isFinite(el.duration) ? el.duration : 0);
    const onEnd = () => { setPlaying(false); setCurrentTime(0); };
    const onPause = () => setPlaying(false);
    const onPlay = () => setPlaying(true);
    el.addEventListener("timeupdate", onTime);
    el.addEventListener("loadedmetadata", onMeta);
    el.addEventListener("durationchange", onMeta);
    el.addEventListener("ended", onEnd);
    el.addEventListener("pause", onPause);
    el.addEventListener("play", onPlay);
    return () => {
      el.removeEventListener("timeupdate", onTime);
      el.removeEventListener("loadedmetadata", onMeta);
      el.removeEventListener("durationchange", onMeta);
      el.removeEventListener("ended", onEnd);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("play", onPlay);
    };
  }, []);

  function togglePlay() {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      el.playbackRate = rate;
      void el.play().catch(() => setPlaying(false));
    } else {
      el.pause();
    }
  }

  function seek(event: ChangeEvent<HTMLInputElement>) {
    const el = audioRef.current;
    const next = Number(event.target.value);
    if (!el || !Number.isFinite(next)) return;
    el.currentTime = next;
    setCurrentTime(next);
  }

  function cycleRate() {
    const next: 1 | 1.5 | 2 = rate === 1 ? 1.5 : rate === 1.5 ? 2 : 1;
    setRate(next);
    if (audioRef.current) audioRef.current.playbackRate = next;
  }

  const maxDuration = duration > 0 ? duration : 0;
  const progress = maxDuration > 0 ? Math.min(100, (currentTime / maxDuration) * 100) : 0;

  return (
    <div className="wa-audio-player">
      <audio ref={audioRef} preload="metadata" src={src} />
      <button
        type="button"
        className="wa-audio-toggle"
        onClick={togglePlay}
        aria-label={playing ? "Pausar áudio" : "Reproduzir áudio"}
      >
        {playing ? <Pause size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" />}
      </button>
      <div className="wa-audio-track-wrap">
        <input
          type="range"
          className="wa-audio-range"
          min={0}
          max={maxDuration || 100}
          step={0.1}
          value={maxDuration ? currentTime : 0}
          onChange={seek}
          disabled={!maxDuration}
          aria-label="Progresso do áudio"
          style={{ ["--wa-audio-progress" as string]: `${progress}%` }}
        />
        <div className="wa-audio-meta">
          <span>{formatAudioClock(playing || currentTime > 0 ? currentTime : maxDuration)}</span>
          {maxDuration > 0 && currentTime > 0 && <span>{formatAudioClock(maxDuration)}</span>}
        </div>
      </div>
      <button
        type="button"
        className="wa-audio-rate"
        onClick={cycleRate}
        title="Velocidade de reprodução"
      >
        {rate}x
      </button>
    </div>
  );
}

function mediaKind(file: File): { type: "image" | "audio" | "video"; mime: string } | null {
  const mime = (file.type || "").toLowerCase().split(";", 1)[0];
  if (mime.startsWith("image/")) return { type: "image", mime };
  if (mime.startsWith("audio/")) return { type: "audio", mime };
  if (mime.startsWith("video/")) return { type: "video", mime };
  const ext = file.name.split(".").at(-1)?.toLowerCase();
  const byExtension: Record<string, { type: "image" | "audio" | "video"; mime: string }> = {
    jpg: { type: "image", mime: "image/jpeg" }, jpeg: { type: "image", mime: "image/jpeg" }, png: { type: "image", mime: "image/png" }, webp: { type: "image", mime: "image/webp" }, gif: { type: "image", mime: "image/gif" },
    ogg: { type: "audio", mime: "audio/ogg" }, opus: { type: "audio", mime: "audio/opus" }, mp3: { type: "audio", mime: "audio/mpeg" }, m4a: { type: "audio", mime: "audio/mp4" }, mp4: { type: "video", mime: "video/mp4" }, webm: { type: "video", mime: "video/webm" },
  };
  return ext ? byExtension[ext] ?? null : null;
}

async function parseApiResponse<T>(response: Response): Promise<T> {
  const result = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw new Error(result.error || "Não foi possível concluir a ação.");
  return result;
}

function Avatar({ name, small = false }: { name: string; small?: boolean }) {
  return <span className={`wa-avatar${small ? " small" : ""}`} aria-hidden="true">{initials(name)}</span>;
}

export function WhatsAppChatView({ member }: { member: PanelMember }) {
  const reducedMotion = useReducedMotion();
  const canWriteChat = member.role === "owner" || hasModulePermission(member.permissions, "chat", "write");
  const selectionStorageKey = `${CHAT_SELECTION_STORAGE_KEY}:${member.user_id}`;
  const [conversations, setConversations] = useState<ChatConversation[]>([]);
  const [team, setTeam] = useState<ChatMember[]>([]);
  const [bot, setBot] = useState<BotStatus>(null);
  const [selectedPhone, setSelectedPhone] = useState<string | null>(null);
  const [archivedView, setArchivedView] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [savedSelection, setSavedSelection] = useState<SavedChatSelection | null>(null);
  const [selectionRestoreReady, setSelectionRestoreReady] = useState(false);
  const [search, setSearch] = useState("");
  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [threadSearch, setThreadSearch] = useState("");
  const [quickRepliesOpen, setQuickRepliesOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const [pauseMinutes, setPauseMinutes] = useState(30);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [noteSaving, setNoteSaving] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [nameSaving, setNameSaving] = useState(false);
  const [inboxMenuOpen, setInboxMenuOpen] = useState(false);
  const listBusy = useRef(false);
  const syncCursor = useRef<string | null>(null);
  const seenSyncMessageIds = useRef(new Map<string, number>());
  const lastFullConversationSyncAt = useRef(0);
  const conversationsRef = useRef(conversations);
  const selectionRestoreAttempted = useRef(false);
  const messagesBusy = useRef(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const messagesRef = useRef(messages);
  const previousScrollHeight = useRef<number | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recordingChunks = useRef<BlobPart[]>([]);
  const recorderSendRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const selected = useMemo(() => conversations.find((conversation) => conversation.phone === selectedPhone) ?? null, [conversations, selectedPhone]);
  messagesRef.current = messages;
  conversationsRef.current = conversations;

  const loadConversations = useCallback(async (silent = false, mode: "full" | "incremental" = "full") => {
    if (listBusy.current) return;
    listBusy.current = true;
    if (!silent) setLoading(true);
    try {
      const canIncrement = mode === "incremental" && Boolean(syncCursor.current);
      const query = new URLSearchParams({ archived: archivedView ? "1" : "0" });
      if (canIncrement) query.set("after", syncCursor.current!);
      let response = await fetch(`/api/admin/chat/conversations?${query}`, { credentials: "same-origin", cache: "no-store" });
      let result = await parseApiResponse<ConversationSyncResponse>(response);

      let needsFullRefresh = !canIncrement || !result.incremental || result.resetRequired === true;
      if (canIncrement && needsFullRefresh) {
        query.delete("after");
        response = await fetch(`/api/admin/chat/conversations?${query}`, { credentials: "same-origin", cache: "no-store" });
        result = await parseApiResponse<ConversationSyncResponse>(response);
      }
      if (!needsFullRefresh) {
        const current = conversationsRef.current;
        const currentByPhone = new Map(current.map((conversation) => [conversation.phone, conversation]));
        const effectiveControls = new Map<string, ChatConversation["control"]>();

        for (const item of result.controls ?? []) {
          const existing = currentByPhone.get(item.phone);
          if (!existing) {
            if (item.control.archived === archivedView) needsFullRefresh = true;
            continue;
          }
          effectiveControls.set(item.phone, item.control);
        }

        const freshEvents: ChatMessage[] = [];
        for (const event of result.events ?? []) {
          if (seenSyncMessageIds.current.has(event.id)) continue;
          const existing = currentByPhone.get(event.phone);
          const eventControl = effectiveControls.get(event.phone) ?? existing?.control;
          if (!existing) {
            if (eventControl && eventControl.archived !== archivedView) continue;
            needsFullRefresh = true;
            break;
          }
          if ((eventControl?.archived ?? existing.control.archived) === archivedView) freshEvents.push(event);
        }

        if (!needsFullRefresh) {
          if (effectiveControls.size || freshEvents.length) {
            const now = Date.now();
            for (const event of freshEvents) seenSyncMessageIds.current.set(event.id, now);
            while (seenSyncMessageIds.current.size > 5000) {
              seenSyncMessageIds.current.delete(seenSyncMessageIds.current.keys().next().value!);
            }
            const eventsByPhone = new Map<string, ChatMessage[]>();
            for (const event of freshEvents) {
              const chatEvents = eventsByPhone.get(event.phone) ?? [];
              chatEvents.push(event);
              eventsByPhone.set(event.phone, chatEvents);
            }

            setConversations((items) => {
              const next = items.flatMap((conversation) => {
                const control = effectiveControls.get(conversation.phone);
                if (control?.archived !== undefined && control.archived !== archivedView) return [];
                let updated = control ? { ...conversation, control, ...(control.lastReadAt !== conversation.control.lastReadAt ? { unread: 0 } : {}) } : conversation;
                const chatEvents = eventsByPhone.get(conversation.phone) ?? [];
                if (chatEvents.length) {
                  let unread = updated.unread;
                  let lastMessage = updated.lastMessage;
                  for (const event of chatEvents) {
                    const eventTime = new Date(event.createdAt).getTime();
                    const lastReadTime = updated.control.lastReadAt ? new Date(updated.control.lastReadAt).getTime() : 0;
                    if (event.direction === "incoming" && eventTime > lastReadTime) unread += 1;
                    if (eventTime >= new Date(lastMessage.createdAt).getTime()) lastMessage = event;
                  }
                  updated = { ...updated, unread, lastMessage };
                }
                return [updated];
              });
              return next.sort((a, b) => new Date(b.lastMessage.createdAt).getTime() - new Date(a.lastMessage.createdAt).getTime());
            });
          }
          if (result.cursor) syncCursor.current = result.cursor;
          if (result.bot !== undefined) setBot(result.bot);
          setError("");
          return;
        }

        // Novas conversas precisam da contagem histórica e dos dados de cliente;
        // recarregamos o snapshot para incorporá-las sem contagens aproximadas.
        query.delete("after");
        response = await fetch(`/api/admin/chat/conversations?${query}`, { credentials: "same-origin", cache: "no-store" });
        result = await parseApiResponse<ConversationSyncResponse>(response);
      }

      setConversations(result.conversations ?? []);
      conversationsRef.current = result.conversations ?? [];
      setTeam(result.members ?? []);
      setBot(result.bot ?? null);
      syncCursor.current = result.syncCursor ?? null;
      seenSyncMessageIds.current = new Map((result.syncMessageIds ?? []).map((id) => [id, Date.now()]));
      lastFullConversationSyncAt.current = Date.now();
      setError("");
    } catch (reason) {
      if (!silent) setError(reason instanceof Error ? reason.message : "Não foi possível carregar as conversas.");
    } finally {
      setLoading(false);
      listBusy.current = false;
    }
  }, [archivedView]);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(selectionStorageKey);
      if (stored) {
        const parsed = JSON.parse(stored) as Partial<SavedChatSelection>;
        if (typeof parsed.phone === "string" && parsed.phone && typeof parsed.archived === "boolean") {
          setSavedSelection({ phone: parsed.phone, archived: parsed.archived });
          setArchivedView(parsed.archived);
        }
      }
    } catch {
      // The chat remains usable when browser storage is unavailable or invalid.
    } finally {
      setSelectionRestoreReady(true);
    }
  }, [selectionStorageKey]);

  const fetchThread = useCallback(async (phone: string, mode: "initial" | "new" = "initial") => {
    if (messagesBusy.current) return;
    messagesBusy.current = true;
    if (mode === "initial") setLoadingMessages(true);
    try {
      const last = mode === "new" ? messagesRef.current.at(-1)?.createdAt : undefined;
      const params = new URLSearchParams({ phone, limit: mode === "new" ? "80" : "80" });
      if (mode === "new" && last) params.set("after", last);
      const response = await fetch(`/api/admin/chat/messages?${params}`, { credentials: "same-origin", cache: "no-store" });
      const result = await parseApiResponse<{ messages?: Record<string, unknown>[]; hasMore?: boolean }>(response);
      const incoming = (result.messages ?? []).map(normalizeMessage).filter((message): message is ChatMessage => Boolean(message));
      if (mode === "initial") setMessages(incoming);
      else if (incoming.length) {
        setMessages((current) => {
          const byId = new Map(current.map((message) => [message.id, message]));
          for (const message of incoming) byId.set(message.id, message);
          return [...byId.values()].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
        });
      }
      if (mode === "initial") setHasOlderMessages(Boolean(result.hasMore));
    } catch (reason) {
      if (mode === "initial") setError(reason instanceof Error ? reason.message : "Não foi possível abrir a conversa.");
    } finally {
      if (mode === "initial") setLoadingMessages(false);
      messagesBusy.current = false;
    }
  }, []);

  useEffect(() => {
    if (!selectionRestoreReady) return;
    syncCursor.current = null;
    seenSyncMessageIds.current.clear();
    void loadConversations();
    const interval = window.setInterval(() => {
      const fullSyncDue = Date.now() - lastFullConversationSyncAt.current >= 60_000;
      void loadConversations(true, fullSyncDue ? "full" : "incremental");
    }, 4500);
    return () => window.clearInterval(interval);
  }, [loadConversations, selectionRestoreReady]);

  useEffect(() => {
    if (!selectionRestoreReady || loading || error || selectionRestoreAttempted.current) return;
    selectionRestoreAttempted.current = true;
    if (!savedSelection) return;
    if (conversations.some((conversation) => conversation.phone === savedSelection.phone)) {
      setSelectedPhone(savedSelection.phone);
      return;
    }
    try {
      window.localStorage.removeItem(selectionStorageKey);
    } catch {
      // Ignore unavailable browser storage.
    }
  }, [conversations, error, loading, savedSelection, selectionRestoreReady, selectionStorageKey]);

  useEffect(() => {
    if (!selectedPhone) return;
    try {
      window.localStorage.setItem(selectionStorageKey, JSON.stringify({ phone: selectedPhone, archived: archivedView }));
    } catch {
      // The chat remains usable when browser storage is unavailable.
    }
  }, [archivedView, selectedPhone, selectionStorageKey]);

  useEffect(() => {
    if (!selectedPhone) {
      setMessages([]);
      return;
    }
    setMessages([]);
    void fetchThread(selectedPhone, "initial");
    fetch("/api/admin/chat/control", {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: selectedPhone, action: "read" }),
    }).then(() => {
      setConversations((items) => items.map((item) => item.phone === selectedPhone ? { ...item, unread: 0 } : item));
    }).catch(() => {});
  }, [selectedPhone, fetchThread]);

  useEffect(() => {
    if (!selectedPhone) return;
    const interval = window.setInterval(() => {
      void fetchThread(selectedPhone, "new");
    }, 2600);
    return () => window.clearInterval(interval);
  }, [selectedPhone, fetchThread]);

  useEffect(() => {
    if (selected) {
      setNoteDraft(selected.control.note);
      setEditingName(false);
      setNameDraft(conversationDisplayName(selected) === "Cliente" ? "" : conversationDisplayName(selected));
    }
  }, [selected?.phone, selected?.control.note]);

  useEffect(() => {
    if (!scrollRef.current || !messages.length) return;
    if (previousScrollHeight.current !== null) {
      scrollRef.current.scrollTop += scrollRef.current.scrollHeight - previousScrollHeight.current;
      previousScrollHeight.current = null;
      return;
    }
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [messages.length, selectedPhone]);

  useEffect(() => {
    if (!recording) return;
    const interval = window.setInterval(() => setRecordSeconds((seconds) => seconds + 1), 1000);
    return () => window.clearInterval(interval);
  }, [recording]);

  useEffect(() => () => {
    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
    streamRef.current?.getTracks().forEach((track) => track.stop());
  }, []);

  const unreadConversationsCount = useMemo(
    () => conversations.filter((conversation) => conversation.unread > 0).length,
    [conversations],
  );

  const filtered = useMemo(() => {
    const query = search.trim().toLocaleLowerCase("pt-BR");
    return [...conversations]
      .filter((conversation) => {
        if (unreadOnly && !archivedView && conversation.unread <= 0) return false;
        if (!query) return true;
        const name = conversationDisplayName(conversation);
        return `${name} ${conversation.phone} ${conversation.lastMessage.body}`.toLocaleLowerCase("pt-BR").includes(query);
      })
      .sort((a, b) => new Date(b.lastMessage.createdAt).getTime() - new Date(a.lastMessage.createdAt).getTime());
  }, [conversations, search, unreadOnly, archivedView]);

  async function patchControl(action: string, extra: Record<string, unknown> = {}) {
    if (!selected) return;
    const response = await fetch("/api/admin/chat/control", {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: selected.phone, action, ...extra }),
    });
    await parseApiResponse(response);
    await loadConversations(true);
  }

  function mergeMessage(value: Record<string, unknown> | undefined) {
    const message = value ? normalizeMessage(value) : null;
    if (!message) return;
    setMessages((current) => {
      const index = current.findIndex((item) => item.id === message.id);
      if (index < 0) return [...current, message].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      return current.map((item) => item.id === message.id ? message : item);
    });
    void loadConversations(true);
  }

  async function sendText() {
    if (!selected || !draft.trim() || busy) return;
    const text = draft.trim();
    const clientId = crypto.randomUUID();
    setBusy(true);
    setError("");
    setDraft("");
    try {
      const response = await fetch("/api/admin/chat/messages", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: selected.phone, text, pauseMinutes, clientId }),
      });
      const result = await parseApiResponse<{ message?: Record<string, unknown> }>(response);
      mergeMessage(result.message);
    } catch (reason) {
      setDraft(text);
      setError(reason instanceof Error ? reason.message : "A mensagem não pôde ser enviada.");
    } finally {
      setBusy(false);
    }
  }

  async function sendMedia(file: File) {
    if (!selected || busy) return;
    const kind = mediaKind(file);
    if (!kind) {
      setError("Escolha uma imagem, um vídeo MP4/WebM ou um áudio compatível.");
      return;
    }
    if (file.size > 16 * 1024 * 1024) {
      setError("O limite por arquivo é 16 MB.");
      return;
    }
    const caption = draft.trim();
    setBusy(true);
    setError("");
    try {
      const signResponse = await fetch("/api/admin/chat/uploads", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: selected.phone, type: kind.type, mime: kind.mime, size: file.size }),
      });
      const signed = await parseApiResponse<{ path: string; token: string }>(signResponse);
      const storage = getChatUploadClient().storage.from("whatsapp-chat-media");
      const { error: uploadError } = await storage.uploadToSignedUrl(signed.path, signed.token, file, { contentType: kind.mime, upsert: false });
      if (uploadError) throw new Error("Não foi possível carregar o arquivo. Tente novamente.");

      const response = await fetch("/api/admin/chat/uploads", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: selected.phone, path: signed.path, type: kind.type, caption, pauseMinutes }),
      });
      const result = await parseApiResponse<{ message?: Record<string, unknown> }>(response);
      mergeMessage(result.message);
      setDraft("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "O arquivo não pôde ser enviado.");
    } finally {
      setBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  async function toggleRecorder() {
    if (!selected || busy) return;
    if (recording) {
      recorderSendRef.current = true;
      recorderRef.current?.stop();
      setRecording(false);
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError("Este navegador não permite gravar áudio. Você ainda pode anexar um arquivo de áudio.");
      return;
    }
    try {
      setError("");
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      recordingChunks.current = [];
      recorderSendRef.current = false;
      const preferred = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4"].find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = preferred ? new MediaRecorder(stream, { mimeType: preferred }) : new MediaRecorder(stream);
      recorderRef.current = recorder;
      recorder.ondataavailable = (event) => { if (event.data.size) recordingChunks.current.push(event.data); };
      recorder.onstop = () => {
        const shouldSend = recorderSendRef.current;
        const blob = new Blob(recordingChunks.current, { type: recorder.mimeType || "audio/webm" });
        stream.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
        if (shouldSend && blob.size > 0) {
          const ext = blob.type.includes("ogg") ? "ogg" : blob.type.includes("mp4") ? "m4a" : "webm";
          void sendMedia(new File([blob], `audio-${Date.now()}.${ext}`, { type: blob.type.split(";", 1)[0] }));
        }
        setRecordSeconds(0);
      };
      recorder.start();
      setRecording(true);
      setRecordSeconds(0);
    } catch {
      setError("Não foi possível acessar o microfone. Confira a permissão do navegador.");
    }
  }

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (file) await sendMedia(file);
  }

  async function handleComposerKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      await sendText();
    }
  }

  async function loadOlderMessages() {
    if (!selected || !messages.length || busy) return;
    const oldest = messages[0].createdAt;
    previousScrollHeight.current = scrollRef.current?.scrollHeight ?? null;
    setBusy(true);
    try {
      const response = await fetch(`/api/admin/chat/messages?phone=${encodeURIComponent(selected.phone)}&limit=60&before=${encodeURIComponent(oldest)}`, { credentials: "same-origin", cache: "no-store" });
      const result = await parseApiResponse<{ messages?: Record<string, unknown>[]; hasMore?: boolean }>(response);
      const older = (result.messages ?? []).map(normalizeMessage).filter((message): message is ChatMessage => Boolean(message));
      setMessages((current) => {
        const map = new Map(older.map((message) => [message.id, message]));
        for (const message of current) map.set(message.id, message);
        return [...map.values()].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      });
      setHasOlderMessages(Boolean(result.hasMore));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível carregar o histórico.");
    } finally {
      setBusy(false);
    }
  }

  async function toggleArchive() {
    if (!selected) return;
    const action = selected.control.archived ? "unarchive" : "archive";
    try {
      await patchControl(action);
      setSelectedPhone(null);
      setMenuOpen(false);
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível arquivar a conversa.");
    }
  }

  async function deleteConversation() {
    if (!selected) return;
    const accepted = await confirmModal({
      title: "Excluir histórico da conversa",
      message: `Isso apaga do painel as mensagens e os anexos de ${conversationDisplayName(selected)}. Não apaga as mensagens no WhatsApp do cliente. Essa ação não pode ser desfeita.`,
      confirmLabel: "Excluir histórico",
      danger: true,
    });
    if (!accepted) return;
    setBusy(true);
    try {
      const response = await fetch("/api/admin/chat/control", {
        method: "DELETE",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: selected.phone, confirm: true }),
      });
      await parseApiResponse(response);
      setSelectedPhone(null);
      setMessages([]);
      setMenuOpen(false);
      await loadConversations(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível excluir o histórico.");
    } finally {
      setBusy(false);
    }
  }

  async function saveNote() {
    if (!selected || noteSaving) return;
    setNoteSaving(true);
    try {
      await patchControl("note", { note: noteDraft });
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível salvar a observação.");
    } finally {
      setNoteSaving(false);
    }
  }

  async function setPause(minutes: number) {
    try {
      await patchControl("pause", { minutes });
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível pausar o bot.");
    }
  }

  async function saveContactName() {
    if (!selected || nameSaving) return;
    const clean = nameDraft.trim();
    if (clean.length < 2) {
      setError("Informe um nome ou apelido com pelo menos 2 caracteres.");
      return;
    }
    setNameSaving(true);
    try {
      const response = await fetch("/api/admin/chat/control", {
        method: "PATCH",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone: selected.phone, action: "rename", name: clean }),
      });
      await parseApiResponse(response);
      setEditingName(false);
      setError("");
      await loadConversations(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível salvar o apelido.");
    } finally {
      setNameSaving(false);
    }
  }

  async function deleteUnnamedConversations() {
    const unnamedPhones = conversations
      .filter((c) => conversationDisplayName(c) === "Cliente")
      .map((c) => c.phone);
    if (unnamedPhones.length === 0) {
      setInboxMenuOpen(false);
      return;
    }
    const accepted = await confirmModal({
      title: "Limpar conversas sem nome",
      message: `Isso apagará do painel ${unnamedPhones.length} conversa(s) exibidas como "Cliente" (sem nome identificado). Essa ação não apaga mensagens no WhatsApp dos contatos.`,
      confirmLabel: `Excluir ${unnamedPhones.length}`,
      danger: true,
    });
    if (!accepted) return;
    setBusy(true);
    setInboxMenuOpen(false);
    try {
      const response = await fetch("/api/admin/chat/control", {
        method: "DELETE",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phones: unnamedPhones, confirm: true }),
      });
      await parseApiResponse(response);
      if (selectedPhone && unnamedPhones.includes(selectedPhone)) {
        setSelectedPhone(null);
        setMessages([]);
      }
      await loadConversations(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível limpar as conversas sem nome.");
    } finally {
      setBusy(false);
    }
  }

  const botConnected = bot?.status === "connected";
  const connectionLabel = botConnected ? "WhatsApp conectado" : bot?.status === "connecting" || bot?.status === "qr_ready" ? "WhatsApp conectando" : "WhatsApp desconectado";
  const visibleMessages = useMemo(() => {
    const q = threadSearch.trim().toLocaleLowerCase("pt-BR");
    if (!threadSearchOpen || !q) return messages;
    return messages.filter((m) => m.body.toLocaleLowerCase("pt-BR").includes(q));
  }, [messages, threadSearchOpen, threadSearch]);

  const selectedName = selected ? conversationDisplayName(selected) : "";

  return (
    <div className={`whatsapp-chat${selected ? " has-selection" : ""}${detailsOpen ? " details-open" : ""}`}>
      {/* Coluna Esquerda: Conversas */}
      <aside className={`wa-inbox${selected ? " mobile-hidden" : ""}`} aria-label="Lista de conversas">
        <div className="wa-inbox-head">
          <div className="wa-inbox-title-row">
            <h1>Conversas</h1>
            <div className="wa-inbox-head-actions">
              <button
                type="button"
                className="wa-ghost-icon"
                onClick={() => void loadConversations(false, "full")}
                title="Atualizar conversas"
                aria-label="Atualizar conversas"
              >
                <SquarePen size={16} />
              </button>
              <div className="wa-action-anchor">
                <button
                  type="button"
                  className="wa-ghost-icon"
                  onClick={() => setInboxMenuOpen((v) => !v)}
                  title="Opções da lista"
                  aria-label="Opções da lista"
                >
                  <MoreHorizontal size={16} />
                </button>
                {inboxMenuOpen && (
                  <div className="wa-action-menu">
                    <button
                      type="button"
                      onClick={() => { setArchivedView((v) => !v); setUnreadOnly(false); setSelectedPhone(null); setInboxMenuOpen(false); }}
                    >
                      <Archive size={14} />{archivedView ? "Ver conversas ativas" : "Ver arquivadas"}
                    </button>
                    {canWriteChat && conversations.some((c) => conversationDisplayName(c) === "Cliente") && (
                      <button
                        type="button"
                        className="danger"
                        onClick={() => void deleteUnnamedConversations()}
                      >
                        <Trash2 size={14} />Limpar sem nome ({conversations.filter((c) => conversationDisplayName(c) === "Cliente").length})
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>

          <div className="wa-search-row">
            <label className="wa-search">
              <Search size={14} />
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Buscar nome ou telefone..."
                aria-label="Buscar nome ou telefone"
              />
              {search && (
                <button type="button" onClick={() => setSearch("")} aria-label="Limpar busca">
                  <X size={13} />
                </button>
              )}
            </label>
            <button
              type="button"
              className={`wa-filter-btn${unreadOnly ? " active" : ""}`}
              onClick={() => { setArchivedView(false); setUnreadOnly((v) => !v); }}
              title="Filtrar não lidas"
              aria-label="Filtrar não lidas"
            >
              <SlidersHorizontal size={15} />
            </button>
          </div>

          <nav className="wa-inbox-tabs" aria-label="Filtros de conversa">
            <button
              type="button"
              className={!archivedView && !unreadOnly ? "active" : ""}
              onClick={() => { setArchivedView(false); setUnreadOnly(false); setSelectedPhone(null); }}
            >
              Todas {!archivedView ? conversations.length : ""}
            </button>
            <button
              type="button"
              className={!archivedView && unreadOnly ? "active" : ""}
              onClick={() => { setArchivedView(false); setUnreadOnly(true); setSelectedPhone(null); }}
            >
              Não lidas {!archivedView && unreadConversationsCount > 0 ? unreadConversationsCount : ""}
            </button>
            <button
              type="button"
              className={archivedView ? "active" : ""}
              onClick={() => { setArchivedView(true); setUnreadOnly(false); setSelectedPhone(null); }}
            >
              Arquivadas
            </button>
          </nav>
        </div>

        <div className="wa-conversation-list">
          {loading ? Array.from({ length: 7 }, (_, index) => <div className="wa-conversation-skeleton" key={index}><i /><span><b /><em /></span><small /></div>) : filtered.length ? filtered.map((conversation, index) => {
            const name = conversationDisplayName(conversation);
            const selectedItem = selectedPhone === conversation.phone;
            const preview = conversation.lastMessage.mediaType === "image" ? "Imagem" : conversation.lastMessage.mediaType === "audio" ? "Áudio" : conversation.lastMessage.mediaType === "video" ? "Vídeo" : conversation.lastMessage.body;
            return (
              <motion.button
                type="button"
                key={conversation.phone}
                className={`wa-conversation${selectedItem ? " active" : ""}${conversation.unread ? " unread" : ""}`}
                onClick={() => { setSelectedPhone(conversation.phone); setDetailsOpen(false); setMenuOpen(false); setThreadSearchOpen(false); setThreadSearch(""); }}
                initial={reducedMotion ? false : { opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: reducedMotion ? 0 : 0.15, delay: reducedMotion ? 0 : Math.min(index * 0.015, 0.18) }}
              >
                <Avatar name={name} />
                <span className="wa-conversation-copy">
                  <span className="wa-conversation-name">
                    <span className="wa-conversation-title">{name}</span>
                    <small>{shortTime(conversation.lastMessage.createdAt)}</small>
                  </span>
                  <span className="wa-conversation-bottom">
                    <span className="wa-conversation-preview">{preview || "Mensagem recebida"}</span>
                    {conversation.unread > 0 && (
                      <span className="wa-unread-count">{conversation.unread > 99 ? "99+" : conversation.unread}</span>
                    )}
                  </span>
                </span>
              </motion.button>
            );
          }) : (
            <div className="wa-inbox-empty">
              <MessageCircle size={22} />
              <strong>{search ? "Nenhuma conversa encontrada" : archivedView ? "Sem conversas arquivadas" : unreadOnly ? "Nenhuma mensagem não lida" : "Ainda não há conversas"}</strong>
              <span>{search ? "Tente buscar pelo nome ou telefone." : "Quando alguém enviar uma mensagem pelo WhatsApp, ela aparecerá aqui."}</span>
            </div>
          )}
        </div>

        <footer className="wa-inbox-footer">
          <span className={`wa-status-chip ${botConnected ? "connected" : "disconnected"}`}>
            <i />
            {connectionLabel}
          </span>
          {!botConnected && (
            <a href={routeFor("bot")} className="wa-reconnect-link">
              Reconectar
            </a>
          )}
        </footer>
      </aside>

      {/* Coluna Central: Mensagens + Composer */}
      <section className={`wa-thread${!selected ? " no-selection" : ""}${detailsOpen ? " mobile-thread-hidden" : ""}`} aria-label="Conversa">
        {selected ? (
          <>
            <header className="wa-thread-head">
              <button type="button" className="wa-mobile-back" onClick={() => setSelectedPhone(null)} aria-label="Voltar às conversas">
                <ArrowLeft size={18} />
              </button>
              <Avatar small name={selectedName} />
              <div className="wa-thread-contact">
                <strong>{selectedName}</strong>
                <span>{formatPhone(selected.phone)}</span>
              </div>
              <div className="wa-thread-actions">
                <button
                  type="button"
                  className={`wa-ghost-icon${threadSearchOpen ? " active" : ""}`}
                  onClick={() => { setThreadSearchOpen((v) => !v); if (threadSearchOpen) setThreadSearch(""); }}
                  aria-label="Buscar na conversa"
                  title="Buscar na conversa"
                >
                  <Search size={16} />
                </button>

                <button
                  type="button"
                  className={`wa-ghost-icon wa-details-toggle${detailsOpen ? " active" : ""}`}
                  onClick={() => setDetailsOpen((value) => !value)}
                  aria-label="Detalhes do contato"
                  title="Detalhes do contato"
                >
                  <Info size={16} />
                </button>

                <div className="wa-action-anchor">
                  <button
                    type="button"
                    className="wa-ghost-icon"
                    onClick={() => setMenuOpen((value) => !value)}
                    aria-label="Mais ações"
                    disabled={!canWriteChat}
                  >
                    <MoreHorizontal size={17} />
                  </button>
                  {menuOpen && (
                    <div className="wa-action-menu">
                      <button type="button" onClick={() => void toggleArchive()} disabled={!canWriteChat}>
                        <Archive size={14} />{selected.control.archived ? "Restaurar conversa" : "Arquivar conversa"}
                      </button>
                      <button type="button" className="danger" onClick={() => void deleteConversation()} disabled={!canWriteChat}>
                        <Trash2 size={14} />Excluir histórico
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </header>

            {threadSearchOpen && (
              <div className="wa-thread-search-bar">
                <Search size={14} />
                <input
                  value={threadSearch}
                  onChange={(e) => setThreadSearch(e.target.value)}
                  placeholder="Buscar mensagem nesta conversa..."
                  autoFocus
                />
                {threadSearch && (
                  <button type="button" onClick={() => setThreadSearch("")} aria-label="Limpar busca">
                    <X size={13} />
                  </button>
                )}
              </div>
            )}

            <div className="wa-message-scroll" ref={scrollRef}>
              {loadingMessages ? (
                <div className="wa-message-skeleton"><i /><i /><i /><i /></div>
              ) : visibleMessages.length ? (
                <>
                  {hasOlderMessages && !threadSearch && (
                    <button type="button" className="wa-load-older" onClick={() => void loadOlderMessages()} disabled={busy}>
                      <ArrowDown size={13} /> Carregar mensagens anteriores
                    </button>
                  )}
                  {visibleMessages.map((message, index) => {
                    const previous = visibleMessages[index - 1];
                    const dateLabel = new Date(message.createdAt).toLocaleDateString("pt-BR", { day: "2-digit", month: "long", year: "numeric" });
                    const previousDateLabel = previous ? new Date(previous.createdAt).toLocaleDateString("pt-BR", { day: "2-digit", month: "long", year: "numeric" }) : null;
                    const showDate = !previous || dateLabel !== previousDateLabel;
                    const attachmentBody = /^\[(imagem|áudio|video|vídeo).*(enviada|enviado|recebida|recebido)\]$/i.test(message.body.trim()) || /^🎤 Áudio enviado$/i.test(message.body.trim());
                    const isAiMessage = message.direction === "outgoing" && /^(?:bot ia|assistente virtual|oficina fechada|pausa \/ almoço)/i.test(String(message.senderName || "Bot IA"));
                    const showSenderTag = message.direction === "outgoing" && (!previous || previous.direction !== "outgoing" || showDate);
                    return (
                      <div key={message.id} className="wa-message-row-wrap">
                        {showDate && <span className="wa-date-separator">{dateLabel}</span>}
                        <motion.div
                          className={`wa-message-row ${message.direction === "outgoing" ? "outgoing" : "incoming"}`}
                          initial={reducedMotion ? false : { opacity: 0, y: 6, scale: 0.99 }}
                          animate={{ opacity: 1, y: 0, scale: 1 }}
                          transition={{ duration: reducedMotion ? 0 : 0.16 }}
                        >
                          <div className="wa-message-col">
                            {showSenderTag && (
                              <span className="wa-sender-tag">
                                <Bot size={12} />
                                {isAiMessage ? "Assistente virtual" : message.senderName || "Equipe"}
                              </span>
                            )}
                            <article className="wa-message-bubble">
                              {message.mediaType === "image" && message.mediaUrl && <a href={message.mediaUrl} target="_blank" rel="noreferrer" className="wa-message-image-link"><img src={message.mediaUrl} alt="Imagem enviada na conversa" loading="lazy" /></a>}
                              {message.mediaType === "audio" && message.mediaUrl && <AudioMessagePlayer src={message.mediaUrl} />}
                              {message.mediaType === "video" && message.mediaUrl && <video className="wa-message-video" controls preload="metadata" src={message.mediaUrl} />}
                              {message.body && (!attachmentBody || !message.mediaUrl) && <p>{message.body}</p>}
                              <footer>
                                <time dateTime={message.createdAt}>
                                  {new Date(message.createdAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}
                                </time>
                                {message.direction === "outgoing" && (
                                  <span
                                    className={message.status === "failed" ? "failed" : ""}
                                    title={message.status === "queued" ? "Na fila" : message.status === "failed" ? "Falha no envio" : message.status === "read" ? "Lida" : message.status === "delivered" ? "Entregue" : "Enviada"}
                                  >
                                    {message.status === "queued" ? <Clock3 size={12} /> : message.status === "failed" ? <CircleAlert size={13} /> : message.status === "read" ? <CheckCheck size={14} /> : <Check size={13} />}
                                  </span>
                                )}
                              </footer>
                            </article>
                          </div>
                        </motion.div>
                      </div>
                    );
                  })}
                </>
              ) : (
                <div className="wa-thread-empty">
                  <MessageCircle size={25} />
                  <strong>{threadSearch ? "Nenhuma mensagem encontrada" : "Comece o atendimento"}</strong>
                  <span>{threadSearch ? "Tente outro termo na busca." : "Envie uma mensagem para iniciar a conversa. O bot ficará pausado pelo tempo escolhido."}</span>
                </div>
              )}
            </div>

            {error && (
              <div className="wa-error" role="alert">
                <CircleAlert size={15} />
                <span>{error}</span>
                <button type="button" onClick={() => setError("")} aria-label="Fechar aviso"><X size={14} /></button>
              </div>
            )}

            <div className="wa-composer-area">
              <div className="wa-composer-status-strip">
                <span className="wa-pause-description">
                  <Bot size={14} />
                  {selected.control.aiPaused ? "Atendimento humano (bot pausado)" : "Atendimento automatizado"}
                </span>
                <div className="wa-composer-status-actions">
                  {selected.control.aiPaused ? (
                    <button
                      type="button"
                      className="wa-takeover-btn"
                      onClick={() => void patchControl("resume").catch((reason) => setError(reason.message))}
                      disabled={!canWriteChat}
                    >
                      Reativar bot
                    </button>
                  ) : (
                    <>
                      <label className="wa-pause-select-label">
                        <select
                          aria-label="Duração da pausa do bot"
                          value={pauseMinutes}
                          onChange={(event) => setPauseMinutes(Number(event.target.value))}
                          disabled={!canWriteChat}
                        >
                          {PAUSE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                        </select>
                        <ChevronDown size={12} />
                      </label>
                      <button
                        type="button"
                        className="wa-takeover-btn"
                        onClick={() => void setPause(pauseMinutes)}
                        disabled={!canWriteChat}
                      >
                        Assumir atendimento
                      </button>
                    </>
                  )}
                </div>
              </div>

              {busy && <div className="wa-upload-track"><motion.i initial={{ x: "-70%" }} animate={{ x: "160%" }} transition={{ repeat: Infinity, duration: 1.15, ease: "easeInOut" }} /></div>}
              {recording && (
                <div className="wa-recording-bar">
                  <span className="wa-record-dot" /> Gravando áudio{" "}
                  <b>{String(Math.floor(recordSeconds / 60)).padStart(2, "0")}:{String(recordSeconds % 60).padStart(2, "0")}</b>
                  <span>Toque no microfone para enviar</span>
                </div>
              )}

              <div className="wa-composer-box">
                <input ref={fileInputRef} type="file" accept="image/*,video/mp4,video/webm,audio/*" hidden onChange={(event) => void handleFileChange(event)} />
                <textarea
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => void handleComposerKey(event)}
                  placeholder={canWriteChat ? "Escreva uma mensagem..." : "Acesso somente para visualizar"}
                  rows={1}
                  aria-label="Mensagem para enviar"
                  disabled={!selected || recording || !canWriteChat}
                />
                <div className="wa-composer-toolbar">
                  <div className="wa-composer-tools-left">
                    <button
                      type="button"
                      className="wa-composer-icon"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={!selected || busy || recording || !canWriteChat}
                      aria-label="Anexar arquivo"
                      title="Enviar foto, vídeo ou áudio"
                    >
                      <Paperclip size={16} />
                    </button>
                    <div className="wa-action-anchor">
                      <button
                        type="button"
                        className={`wa-composer-icon${quickRepliesOpen ? " active" : ""}`}
                        onClick={() => setQuickRepliesOpen((v) => !v)}
                        disabled={!selected || !canWriteChat}
                        aria-label="Respostas rápidas"
                        title="Respostas rápidas"
                      >
                        <Zap size={16} />
                      </button>
                      {quickRepliesOpen && (
                        <div className="wa-quick-replies-menu">
                          <strong>Respostas rápidas</strong>
                          {QUICK_REPLIES.map((tpl) => (
                            <button
                              type="button"
                              key={tpl}
                              onClick={() => {
                                setDraft((prev) => (prev ? `${prev} ${tpl}` : tpl));
                                setQuickRepliesOpen(false);
                              }}
                            >
                              {tpl}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="wa-composer-tools-right">
                    <button
                      type="button"
                      className={`wa-composer-icon wa-mic-button${recording ? " recording" : ""}`}
                      onClick={() => void toggleRecorder()}
                      disabled={!selected || busy || !canWriteChat}
                      aria-label={recording ? "Parar e enviar áudio" : "Gravar áudio"}
                      title={recording ? "Parar e enviar" : "Gravar áudio"}
                    >
                      {recording ? <X size={16} /> : <Mic size={16} />}
                    </button>
                    <button
                      type="button"
                      className="wa-send-button"
                      onClick={() => void sendText()}
                      disabled={!selected || busy || !draft.trim() || !canWriteChat}
                      aria-label="Enviar mensagem"
                      title="Enviar mensagem"
                    >
                      {busy ? <LoaderCircle className="wa-spin" size={16} /> : <Send size={15} />}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="wa-no-thread">
            <div>
              <MessageCircle size={29} />
              <strong>{archivedView ? "Selecione uma conversa arquivada" : "Suas conversas do WhatsApp"}</strong>
              <span>Escolha uma conversa na lista para ver as mensagens e responder por aqui.</span>
            </div>
          </div>
        )}
      </section>

      {/* Coluna Direita: Detalhes do contato */}
      {selected && (
        <aside className="wa-contact-panel" aria-label="Detalhes do contato">
          <div className="wa-contact-head">
            <span>Detalhes do contato</span>
            <button type="button" className="wa-ghost-icon wa-contact-close" onClick={() => setDetailsOpen(false)} aria-label="Fechar detalhes">
              <PanelRightClose size={16} />
            </button>
          </div>

          <div className="wa-contact-profile">
            <Avatar name={selectedName} />
            <div className="wa-contact-profile-copy">
              {editingName ? (
                <div className="wa-inline-rename">
                  <input
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") { e.preventDefault(); void saveContactName(); }
                      if (e.key === "Escape") setEditingName(false);
                    }}
                    placeholder="Nome ou apelido..."
                    maxLength={120}
                    autoFocus
                  />
                  <button type="button" onClick={() => void saveContactName()} disabled={nameSaving} title="Salvar nome">
                    {nameSaving ? <LoaderCircle className="wa-spin" size={13} /> : <Check size={13} />}
                  </button>
                  <button type="button" onClick={() => setEditingName(false)} title="Cancelar">
                    <X size={13} />
                  </button>
                </div>
              ) : (
                <div className="wa-contact-name-row">
                  <strong>{selectedName}</strong>
                  {canWriteChat && (
                    <button
                      type="button"
                      className="wa-rename-btn"
                      onClick={() => {
                        setNameDraft(selectedName === "Cliente" ? "" : selectedName);
                        setEditingName(true);
                      }}
                      title="Definir nome ou apelido"
                      aria-label="Definir nome ou apelido"
                    >
                      <Pencil size={12} />
                    </button>
                  )}
                </div>
              )}
              <span>{formatPhone(selected.phone)}</span>
              {selected.client ? (
                <a
                  href={`${routeFor("clientes")}?ver-proprietario=1`}
                  className="wa-contact-link"
                  onClick={(event) => {
                    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    if (selected.client?.name) saveVehicleOwnerLookup(selected.client.name);
                  }}
                >
                  Abrir cadastro
                </a>
              ) : canWriteChat ? (
                <button
                  type="button"
                  className="wa-contact-link-btn"
                  onClick={() => {
                    setNameDraft(selectedName === "Cliente" ? "" : selectedName);
                    setEditingName(true);
                  }}
                >
                  Definir apelido / salvar
                </button>
              ) : (
                <a href={routeFor("clientes")} className="wa-contact-link">
                  Vincular cadastro
                </a>
              )}
            </div>
          </div>

          <div className="wa-contact-section">
            <span className="wa-section-title">Atendimento</span>
            <div className="wa-contact-field">
              <label htmlFor="wa-assign-select">Responsável</label>
              <select
                id="wa-assign-select"
                value={selected.control.assignedTo || ""}
                onChange={(event) => void patchControl("assign", { memberId: event.target.value || null }).catch((reason) => setError(reason.message))}
                disabled={!canWriteChat}
              >
                <option value="">Sem responsável</option>
                {team.map((person) => <option key={person.user_id} value={person.user_id}>{person.full_name || person.email}</option>)}
              </select>
            </div>
          </div>

          <div className="wa-contact-section">
            <div className="wa-contact-row-between">
              <span className="wa-section-title">Veículos</span>
              <a href={routeFor("veiculos")} className="wa-ghost-icon small" title="Cadastrar veículo" aria-label="Cadastrar veículo">
                <Plus size={15} />
              </a>
            </div>
            {selected.client?.vehicles.length ? (
              <div className="wa-vehicle-list">
                {selected.client.vehicles.map((vehicle) => (
                  <div key={vehicle.id} className="wa-contact-vehicle-card">
                    <Car size={16} />
                    <div>
                      <b>{[vehicle.make, vehicle.model, vehicle.year].filter(Boolean).join(" ") || vehicle.plate}</b>
                      <span>{vehicle.plate}</span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="wa-contact-vehicle-card empty">
                <Car size={16} />
                <div>
                  <b>Nenhum veículo vinculado</b>
                  <span>Telefone sem veículo cadastrado</span>
                  <a href={routeFor("veiculos")} className="wa-contact-link">Cadastrar veículo</a>
                </div>
              </div>
            )}
          </div>

          <div className="wa-contact-section">
            <span className="wa-section-title">Ações rápidas</span>
            <nav className="wa-quick-actions" aria-label="Ações rápidas">
              <a href={routeFor("orcamentos")} className="wa-quick-action-row">
                <FileText size={15} />
                <span>Criar orçamento</span>
                <ChevronRight size={14} />
              </a>
              <a href={routeFor("agendamentos")} className="wa-quick-action-row">
                <Calendar size={15} />
                <span>Agendar serviço</span>
                <ChevronRight size={14} />
              </a>
              <a href={routeFor("ordens")} className="wa-quick-action-row">
                <ClipboardList size={15} />
                <span>Histórico de serviços</span>
                <ChevronRight size={14} />
              </a>
              <a href={routeFor("financeiro")} className="wa-quick-action-row">
                <Wallet size={15} />
                <span>Consultar pendências</span>
                <ChevronRight size={14} />
              </a>
            </nav>
          </div>

          <div className="wa-contact-section wa-note-section">
            <div className="wa-contact-row-between">
              <span className="wa-section-title">Observações internas</span>
              {noteDraft !== selected.control.note && (
                <button
                  type="button"
                  className="wa-save-note-inline"
                  onClick={() => void saveNote()}
                  disabled={!canWriteChat || noteSaving}
                  title="Salvar anotação"
                >
                  {noteSaving ? <LoaderCircle className="wa-spin" size={14} /> : <Check size={14} />}
                </button>
              )}
            </div>
            <textarea
              id="wa-internal-note"
              maxLength={2000}
              value={noteDraft}
              onChange={(event) => setNoteDraft(event.target.value)}
              onBlur={() => {
                if (canWriteChat && noteDraft !== selected.control.note && !noteSaving) {
                  void saveNote();
                }
              }}
              placeholder="Adicionar uma anotação sobre o cliente..."
              disabled={!canWriteChat}
            />
            <span className="wa-note-hint">
              <Lock size={12} /> Visível apenas para a equipe.
            </span>
          </div>
        </aside>
      )}
      {detailsOpen && <button type="button" className="wa-details-scrim" onClick={() => setDetailsOpen(false)} aria-label="Fechar detalhes do contato" />}
    </div>
  );
}
