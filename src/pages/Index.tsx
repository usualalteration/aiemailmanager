import { useState, useRef, useEffect, useCallback } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { marked } from "marked";
import {
  Mail,
  RefreshCw,
  ArrowLeft,
  Plus,
  X,
  Trash2,
  Inbox,
  MessageSquare,
  Paperclip,
  LogOut,
  Loader2,
} from "lucide-react";

// Configure marked with tables enabled
marked.setOptions({
  gfm: true,
  breaks: true,
});

const CONTEXT_LIMIT = 20;

interface Message {
  id: number;
  role: "user" | "assistant";
  content: string;
}

interface EmailSummary {
  number: number;
  id: string;
  date: string;
  from: string;
  senderName: string;
  senderEmail: string;
  subject: string;
  preview: string;
  hasHtml: boolean;
}

interface EmailFull {
  id: string;
  number: number;
  subject: string;
  from: string;
  senderName: string;
  senderEmail: string;
  to: string;
  date: string;
  body: string;
  hasHtml: boolean;
}

// Structured context retained per selected email (sent to the chat action).
interface ContextEmail {
  id: string;
  subject: string;
  from: string;
  date: string;
  body: string;
}

interface ImapCreds {
  host: string;
  username: string;
  password: string;
}

// Unwrap the OpenServerless wrapper envelope ({ body: ... }) if present.
async function unwrap(res: Response) {
  const raw = await res.json();
  if (raw && typeof raw === "object" && "body" in raw) return raw.body;
  return raw;
}

const MAIL_LIST_API = "/api/my/v1/mail-list";
const MAIL_READ_API = "/api/my/v1/mail-read";
const CREDS_KEY = "aiemailmanager.imapCreds";

const Index = () => {
  // ---- Auth state (IMAP credentials from the login screen) ----
  const [creds, setCreds] = useState<ImapCreds | null>(null);
  const [bootState, setBootState] = useState<"checking" | "logged-out" | "logged-in">("checking");
  const [loginHost, setLoginHost] = useState("imap.gmail.com");
  const [loginUser, setLoginUser] = useState("");
  const [loginPass, setLoginPass] = useState("");
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  // ---- Chat state (preserved from existing app) ----
  const [messages, setMessages] = useState<Message[]>([]);
  const [inputValue, setInputValue] = useState("");
  // Single source of truth for "a request is in flight". A ref is used as the
  // synchronous guard (state is async and would let two rapid submits through);
  // the state mirrors it for UI. One explicit submit == at most one AI request.
  const [isSending, setIsSending] = useState(false);
  const isSendingRef = useRef(false);
  const lastReqIdRef = useRef<string | null>(null);
  const welcomeShownRef = useRef(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Unique id per submission, for idempotency / tracing. Never reused.
  const makeReqId = () =>
    (typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

  // ---- Email state ----
  const [emails, setEmails] = useState<EmailSummary[]>([]);
  const [loadingEmails, setLoadingEmails] = useState(false);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [openEmail, setOpenEmail] = useState<EmailFull | null>(null);
  const [loadingOpen, setLoadingOpen] = useState(false);
  // Inbox selection (checkboxes), independent of context.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  // Email context for the AI, maintained separately from chat messages.
  const [contextEmails, setContextEmails] = useState<ContextEmail[]>([]);

  // ---- Mobile pane toggle (Inbox | Email | Chat) ----
  const [mobilePane, setMobilePane] = useState<"inbox" | "email" | "chat">("inbox");

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  };

  useEffect(() => {
    scrollToBottom();
  }, [messages]);

  // ----- Email fetching (credential-per-request) -----
  const fetchEmails = useCallback(async (c: ImapCreds): Promise<boolean> => {
    setLoadingEmails(true);
    setEmailError(null);
    try {
      const res = await fetch(MAIL_LIST_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...c, limit: 20 }),
      });
      const data = await unwrap(res);
      if (data && data.ok === false) {
        return false;
      }
      if (data && Array.isArray(data.emails)) {
        setEmails(data.emails);
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      setLoadingEmails(false);
    }
  }, []);

  // ----- Auth boot: validate stored credentials by listing the inbox -----
  useEffect(() => {
    const stored = sessionStorage.getItem(CREDS_KEY);
    if (!stored) {
      setBootState("logged-out");
      return;
    }
    let parsed: ImapCreds | null = null;
    try {
      parsed = JSON.parse(stored);
    } catch {
      parsed = null;
    }
    if (!parsed || !parsed.username || !parsed.password) {
      sessionStorage.removeItem(CREDS_KEY);
      setBootState("logged-out");
      return;
    }
    setCreds(parsed);
    setBootState("checking");
    (async () => {
      const ok = await fetchEmails(parsed!);
      if (ok) {
        setBootState("logged-in");
      } else {
        sessionStorage.removeItem(CREDS_KEY);
        setCreds(null);
        setBootState("logged-out");
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loginLoading) return;
    const username = loginUser.trim();
    const password = loginPass;
    const host = loginHost.trim() || "imap.gmail.com";
    if (!username || !password) {
      setLoginError("Inserisci username e password.");
      return;
    }
    setLoginLoading(true);
    setLoginError(null);
    const c: ImapCreds = { host, username, password };
    const ok = await fetchEmails(c);
    if (ok) {
      sessionStorage.setItem(CREDS_KEY, JSON.stringify(c));
      setCreds(c);
      setBootState("logged-in");
      setLoginPass("");
      setLoginError(null);
      setContextEmails([]);
      setMessages([]);
    } else {
      setLoginError(
        emailError ||
          "Login IMAP fallito. Controlla le credenziali (per Gmail usa una password per app)."
      );
    }
    setLoginLoading(false);
  };

  const handleLogout = () => {
    if (abortControllerRef.current) abortControllerRef.current.abort();
    sessionStorage.removeItem(CREDS_KEY);
    setCreds(null);
    setBootState("logged-out");
    setEmails([]);
    setOpenEmail(null);
    setSelectedIds(new Set());
    setContextEmails([]);
    setMessages([]);
    welcomeShownRef.current = false;
    isSendingRef.current = false;
    setIsSending(false);
  };

  const refreshEmails = () => {
    if (creds) fetchEmails(creds);
  };

  // ----- Email reader -----
  const openEmailByNumber = async (em: EmailSummary) => {
    if (!creds) return;
    setLoadingOpen(true);
    try {
      const res = await fetch(MAIL_READ_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...creds, number: em.number }),
      });
      const data = await unwrap(res);
      if (data && data.ok === false) {
        toast.error(data.error || "Impossibile aprire l'email");
        return;
      }
      if (data && data.id) {
        setOpenEmail(data);
        setMobilePane("email");
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Errore di rete");
    } finally {
      setLoadingOpen(false);
    }
  };

  // ----- Email context management (separate from chat state) -----
  const addToContext = (email: EmailFull) => {
    setContextEmails((prev) => {
      if (prev.some((e) => e.id === email.id)) return prev;
      if (prev.length >= CONTEXT_LIMIT) {
        return prev; // enforced + toasted by callers via the limit check
      }
      return [
        ...prev,
        {
          id: email.id,
          subject: email.subject,
          from: email.from,
          date: email.date,
          body: email.body || "",
        },
      ];
    });
  };

  const addEmailFullToContextWithFeedback = (email: EmailFull) => {
    if (contextEmails.some((e) => e.id === email.id)) return;
    if (contextEmails.length >= CONTEXT_LIMIT) {
      toast.error(
        `Limite massimo di ${CONTEXT_LIMIT} email nel contesto AI. Rimuovine qualcuna per aggiungerne altre.`
      );
      return;
    }
    addToContext(email);
    toast.success("Email aggiunta al contesto");
  };

  const addSummaryToContext = async (em: EmailSummary) => {
    if (!creds) return;
    if (contextEmails.some((e) => e.id === em.id)) return;
    if (contextEmails.length >= CONTEXT_LIMIT) {
      toast.error(
        `Limite massimo di ${CONTEXT_LIMIT} email nel contesto AI. Rimuovine qualcuna per aggiungerne altre.`
      );
      return;
    }
    try {
      const res = await fetch(MAIL_READ_API, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...creds, number: em.number }),
      });
      const data = await unwrap(res);
      if (data && data.ok === false) {
        toast.error(data.error || "Impossibile aprire l'email");
        return;
      }
      if (data && data.id) {
        addEmailFullToContextWithFeedback(data);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Errore di rete");
    }
  };

  const addSelectedToContext = async () => {
    if (!creds) return;
    const ids = Array.from(selectedIds);
    const toAdd = ids.filter((id) => !contextEmails.some((e) => e.id === id));
    if (toAdd.length === 0) {
      toast.info("Nessuna nuova email da aggiungere");
      return;
    }
    const available = CONTEXT_LIMIT - contextEmails.length;
    if (available <= 0) {
      toast.error(
        `Limite massimo di ${CONTEXT_LIMIT} email nel contesto AI. Rimuovine qualcuna per aggiungerne altre.`
      );
      return;
    }
    const willAddIds = new Set(toAdd.slice(0, available));
    const overflow = toAdd.length > available;
    const summaries = emails.filter((e) => willAddIds.has(e.id));

    let added = 0;
    for (const em of summaries) {
      try {
        const res = await fetch(MAIL_READ_API, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...creds, number: em.number }),
        });
        const data = await unwrap(res);
        if (data && data.id) {
          setContextEmails((prev) =>
            prev.some((x) => x.id === data.id)
              ? prev
              : [
                  ...prev,
                  {
                    id: data.id,
                    subject: data.subject,
                    from: data.from,
                    date: data.date,
                    body: data.body || "",
                  },
                ]
          );
          added += 1;
        }
      } catch {
        // skip single failures
      }
    }

    if (overflow) {
      toast.error(
        `Limite massimo di ${CONTEXT_LIMIT} email nel contesto AI. Aggiunte ${added} email; le restanti non sono state aggiunte.`
      );
    } else {
      toast.success(`${added} email aggiunte al contesto`);
    }
    setSelectedIds(new Set());
  };

  const removeFromContext = (id: string) => {
    setContextEmails((prev) => prev.filter((e) => e.id !== id));
  };

  const clearContext = () => {
    setContextEmails([]);
    toast.info("Contesto email cancellato");
  };

  const isInContext = (id: string) => contextEmails.some((e) => e.id === id);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // ----- Chat (preserved behavior, extended with email context) -----
  // ----- Chat (preserved behavior, hardened against loops/duplicates) -----
  // Exactly one backend request per call. The only AI inference path is the
  // real-user-input case. This function is never recursive, never auto-continues
  // an assistant response, and never re-sends an assistant reply as a new user
  // request. Welcome/RAG are static (no model call); only non-empty, non-"@"
  // input triggers a single AI inference server-side.
  const sendChatRequest = async (
    reqId: string,
    userInput: string,
    history: { role: string; content: string }[],
    addUserMessage: boolean = true
  ) => {
    // Synchronous guard: stop immediately if another request is active.
    if (isSendingRef.current) return;
    // Idempotency: ignore a replayed/duplicate of the same submission id.
    if (lastReqIdRef.current === reqId) return;

    isSendingRef.current = true;
    lastReqIdRef.current = reqId;
    setIsSending(true);

    if (addUserMessage && userInput) {
      const userMessage: Message = {
        id: Date.now(),
        role: "user",
        content: userInput,
      };
      setMessages((prev) => [...prev, userMessage]);
    }

    const assistantId = Date.now() + 1;
    setMessages((prev) => [
      ...prev,
      { id: assistantId, role: "assistant", content: "" },
    ]);

    abortControllerRef.current = new AbortController();

    try {
      const response = await fetch("/stream/web/v1/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          input: userInput,
          messages: history,
          emails: contextEmails,
          request_id: reqId,
        }),
        signal: abortControllerRef.current.signal,
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error("No response body");
      }

      const decoder = new TextDecoder();
      let accumulated = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = decoder.decode(value, { stream: true });
        const lines = chunk.split("\n").filter((line) => line.trim());
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line);
            if (typeof parsed === "string") {
              accumulated += parsed;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantId ? { ...m, content: accumulated } : m
                )
              );
            }
          } catch {
            // Skip invalid JSON
          }
        }
      }

      // If the model returned an empty answer, show a controlled message.
      // NEVER send another AI request to "retry" an empty response.
      if (!accumulated) {
        const text = decoder.decode();
        let fallback = "";
        try {
          const data = JSON.parse(text);
          fallback = data.output || data.message || "";
        } catch {
          // not a single-JSON response
        }
        const controlled = fallback || "(Nessun contenuto nella risposta.)";
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId ? { ...m, content: controlled } : m
          )
        );
      }
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        // Request aborted by the user; keep whatever was streamed so far.
      } else {
        toast.error(
          error instanceof Error ? error.message : "Failed to send message"
        );
        setMessages((prev) => prev.filter((m) => m.content !== ""));
      }
    } finally {
      // Always release the lock, even on abort/error.
      isSendingRef.current = false;
      setIsSending(false);
      abortControllerRef.current = null;
    }
  };

  // Initial welcome message once logged in. This is a STATIC greeting
  // (input="" -> backend welcome, no AI inference), fired at most once per
  // login. It does NOT watch messages and cannot loop.
  useEffect(() => {
    if (bootState === "logged-in" && !welcomeShownRef.current) {
      welcomeShownRef.current = true;
      sendChatRequest(makeReqId(), "", [], false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bootState]);

  // Abort any in-flight request on unmount so it can never orphan/loop.
  useEffect(() => {
    return () => {
      if (abortControllerRef.current) abortControllerRef.current.abort();
    };
  }, []);

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    // Synchronous guard prevents double-click / rapid Enter duplicates.
    if (isSendingRef.current) return;
    const userInput = inputValue.trim();
    if (!userInput) return;

    const history = messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    setInputValue("");
    await sendChatRequest(makeReqId(), userInput, history, true);
  };

  const handleStopGeneration = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
  };

  const handleReset = () => {
    if (isSendingRef.current && abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    setMessages([]);
    // Re-show the static welcome after a reset (user-initiated).
    setTimeout(() => sendChatRequest(makeReqId(), "", [], false), 0);
  };

  const handleRAG = async () => {
    if (isSendingRef.current) return;
    const history = messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));
    await sendChatRequest(makeReqId(), "@", history, false);
  };

  // ----- Login screen -----
  if (bootState === "logged-out") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-4">
        <div className="w-full max-w-sm space-y-6 rounded-lg border bg-card p-6 shadow-sm">
          <div className="space-y-2 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
              <Mail className="h-6 w-6 text-primary" />
            </div>
            <h1 className="text-xl font-semibold">AI Email Manager</h1>
            <p className="text-sm text-muted-foreground">
              Accedi alla tua casella email per iniziare.
            </p>
          </div>
          <form onSubmit={handleLogin} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="imap-host">Server IMAP</Label>
              <Input
                id="imap-host"
                name="host"
                type="text"
                value={loginHost}
                onChange={(e) => setLoginHost(e.target.value)}
                placeholder="imap.gmail.com"
                disabled={loginLoading}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="imap-user">Email / Username</Label>
              <Input
                id="imap-user"
                name="username"
                type="email"
                value={loginUser}
                onChange={(e) => setLoginUser(e.target.value)}
                placeholder="you@gmail.com"
                disabled={loginLoading}
                autoComplete="username"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="imap-pass">Password</Label>
              <Input
                id="imap-pass"
                name="password"
                type="password"
                value={loginPass}
                onChange={(e) => setLoginPass(e.target.value)}
                placeholder="••••••••"
                disabled={loginLoading}
                autoComplete="current-password"
              />
            </div>
            {loginError && (
              <p className="text-sm text-destructive">{loginError}</p>
            )}
            <Button type="submit" className="w-full" disabled={loginLoading}>
              {loginLoading ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Accesso in corso…
                </>
              ) : (
                "Accedi"
              )}
            </Button>
          </form>
          <p className="text-xs text-muted-foreground">
            Per Gmail usa una password per app. Le credenziali vengono usate
            solo per accedere in lettura alla casella.
          </p>
        </div>
      </div>
    );
  }

  // ----- Boot/loading screen -----
  if (bootState === "checking") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="flex items-center gap-2 text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin" />
          <span className="text-sm">Verifica credenziali…</span>
        </div>
      </div>
    );
  }

  // ----- Renderers (logged in) -----
  const renderEmailList = () => (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b px-4 py-3">
        <div className="flex items-center gap-2">
          <Inbox className="h-4 w-4" />
          <h2 className="text-sm font-semibold">Inbox</h2>
          {emails.length > 0 && (
            <span className="text-xs text-muted-foreground">({emails.length})</span>
          )}
        </div>
        <div className="flex items-center gap-1">
          {selectedIds.size > 0 && (
            <Button
              variant="outline"
              size="sm"
              onClick={addSelectedToContext}
              disabled={!creds}
              title="Aggiungi le email selezionate al contesto AI"
            >
              <Plus className="h-4 w-4" />
              <span className="ml-1">Aggiungi ({selectedIds.size})</span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={refreshEmails}
            disabled={loadingEmails}
          >
            <RefreshCw className={`h-4 w-4 ${loadingEmails ? "animate-spin" : ""}`} />
          </Button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        {loadingEmails && emails.length === 0 && (
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
            Caricamento email…
          </div>
        )}
        {emailError && (
          <div className="m-4 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
            {emailError}
          </div>
        )}
        {!loadingEmails && !emailError && emails.length === 0 && (
          <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
            Nessuna email
          </div>
        )}
        <ul className="divide-y">
          {emails.map((em) => {
            const checked = selectedIds.has(em.id);
            return (
              <li
                key={em.id}
                className="flex items-start gap-2 px-4 py-3 hover:bg-muted/50"
              >
                <input
                  type="checkbox"
                  id={`select-email-${em.id}`}
                  name={`select-email-${em.id}`}
                  className="mt-1 h-4 w-4 shrink-0 cursor-pointer rounded border-input accent-primary"
                  checked={checked}
                  onChange={() => toggleSelect(em.id)}
                  aria-label={`Seleziona email: ${em.subject || em.id}`}
                />
                <div
                  className="min-w-0 flex-1 cursor-pointer"
                  onClick={() => openEmailByNumber(em)}
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-sm font-semibold text-foreground">
                      {em.senderName || em.senderEmail || em.from || "(senza mittente)"}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {formatShortDate(em.date)}
                    </span>
                  </div>
                  <div className="truncate text-sm font-medium text-foreground">
                    {em.subject || "(nessun oggetto)"}
                  </div>
                  {em.preview && (
                    <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                      {em.preview}
                    </p>
                  )}
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 shrink-0 px-2"
                  disabled={isInContext(em.id)}
                  onClick={(e) => {
                    e.stopPropagation();
                    addSummaryToContext(em);
                  }}
                  title="Aggiungi al contesto AI"
                >
                  {isInContext(em.id) ? (
                    <Paperclip className="h-4 w-4 text-primary" />
                  ) : (
                    <Plus className="h-4 w-4" />
                  )}
                </Button>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );

  const renderEmailReader = () => (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b px-4 py-3">
        <Button variant="ghost" size="sm" onClick={() => { setOpenEmail(null); setMobilePane("inbox"); }}>
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <h2 className="flex-1 truncate text-sm font-semibold">
          {openEmail?.subject || "(nessun oggetto)"}
        </h2>
        {openEmail && (
          <Button
            variant={isInContext(openEmail.id) ? "secondary" : "outline"}
            size="sm"
            onClick={() => addEmailFullToContextWithFeedback(openEmail)}
            disabled={isInContext(openEmail.id)}
          >
            <Plus className="h-4 w-4" />
            {isInContext(openEmail.id) ? "Nel contesto" : "Aggiungi al contesto"}
          </Button>
        )}
      </div>

      {loadingOpen && !openEmail && (
        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
          Caricamento email…
        </div>
      )}

      {openEmail && (
        <div className="flex-1 overflow-y-auto p-4">
          <div className="mb-4 space-y-1 border-b pb-3 text-sm">
            <div>
              <span className="text-muted-foreground">Da: </span>
              {openEmail.senderName
                ? `${openEmail.senderName} `
                : ""}
              {openEmail.senderEmail
                ? `<${openEmail.senderEmail}>`
                : openEmail.from || "(senza mittente)"}
            </div>
            {openEmail.to && (
              <div>
                <span className="text-muted-foreground">A: </span>
                {openEmail.to}
              </div>
            )}
            <div>
              <span className="text-muted-foreground">Data: </span>
              {openEmail.date || "—"}
            </div>
          </div>
          {openEmail.body ? (
            <pre className="whitespace-pre-wrap break-words font-sans text-sm leading-relaxed">
              {openEmail.body}
            </pre>
          ) : (
            <p className="text-sm text-muted-foreground">(nessun contenuto testuale)</p>
          )}
        </div>
      )}
    </div>
  );

  const renderReaderPlaceholder = () => (
    <div className="flex h-full flex-col">
      <div className="flex items-center border-b px-4 py-3">
        <h2 className="text-sm font-semibold text-muted-foreground">Email</h2>
      </div>
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground">
        <Mail className="h-8 w-8" />
        <p className="text-sm">Seleziona un'email dalla inbox per leggerla qui.</p>
      </div>
    </div>
  );

  const renderChat = () => (
    <div className="flex h-full flex-col bg-background">
      {/* Header */}
      <div className="flex items-center border-b px-4 py-3">
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={handleReset} disabled={isSending}>
            Reset
          </Button>
          <Button variant="outline" size="sm" onClick={handleRAG} disabled={isSending}>
            RAG
          </Button>
        </div>
        <h1 className="flex-1 text-center text-xl font-semibold text-foreground">
          TruChat
        </h1>
        {contextEmails.length > 0 ? (
          <span
            className="hidden rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary sm:inline"
            title={`${contextEmails.length} email nel contesto AI`}
          >
            Contesto: {contextEmails.length}
          </span>
        ) : null}
        <Button variant="ghost" size="sm" onClick={handleLogout} title="Logout">
          <LogOut className="h-4 w-4" />
        </Button>
      </div>

      {/* Email context bar (compact removable chips: subject + sender).
          Visually distinct when emails are in context vs normal chat. */}
      <div
        className={`border-b ${
          contextEmails.length > 0
            ? "bg-primary/5"
            : "bg-muted/30"
        }`}
      >
        <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-2 px-4 py-2">
          <span
            className={`flex items-center gap-1 text-xs font-medium ${
              contextEmails.length > 0 ? "text-primary" : "text-muted-foreground"
            }`}
          >
            <Mail className="h-3 w-3" />
            {contextEmails.length > 0
              ? `Contesto email attivo (${contextEmails.length}/${CONTEXT_LIMIT})`
              : "Chat normale — nessun contesto email"}
          </span>
          {contextEmails.length === 0 ? null : (
            <>
              {contextEmails.map((em) => (
                <span
                  key={em.id}
                  className="flex max-w-[260px] items-center gap-1.5 rounded-md border bg-background px-2 py-1 text-xs"
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium text-foreground">
                      {em.subject || "(senza oggetto)"}
                    </span>
                    <span className="block truncate text-muted-foreground">
                      {em.from || ""}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="shrink-0 text-muted-foreground hover:text-foreground"
                    onClick={() => removeFromContext(em.id)}
                    aria-label="Rimuovi dal contesto"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 text-xs text-muted-foreground"
                onClick={clearContext}
                title="Cancella tutto il contesto email"
              >
                <Trash2 className="h-3 w-3" />
                Cancella
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Messages Area */}
      <div className="flex-1 overflow-y-auto p-4">
        {messages.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <div className="text-center text-muted-foreground">
              <p className="text-lg">Welcome to TruChat</p>
              <p className="text-sm">Send a message to start the conversation</p>
            </div>
          </div>
        ) : (
          <div className="mx-auto max-w-3xl space-y-4">
            {messages.map((message) => (
              <div
                key={message.id}
                className={`flex ${
                  message.role === "user" ? "justify-end" : "justify-start"
                }`}
              >
                <div
                  className={`max-w-[80%] rounded-lg px-4 py-2 ${
                    message.role === "user"
                      ? "bg-primary text-primary-foreground"
                      : "bg-muted text-foreground"
                  }`}
                >
                  {message.role === "assistant" ? (
                    <div
                      className="prose prose-sm dark:prose-invert max-w-none"
                      dangerouslySetInnerHTML={{
                        __html: marked.parse(message.content) as string,
                      }}
                    />
                  ) : (
                    <p className="whitespace-pre-wrap">{message.content}</p>
                  )}
                </div>
              </div>
            ))}
            {isSending && messages[messages.length - 1]?.content === "" && (
              <div className="flex justify-start">
                <div className="max-w-[80%] rounded-lg bg-muted px-4 py-2">
                  <div className="flex space-x-1">
                    <span className="animate-bounce">.</span>
                    <span className="animate-bounce" style={{ animationDelay: "0.1s" }}>
                      .
                    </span>
                    <span className="animate-bounce" style={{ animationDelay: "0.2s" }}>
                      .
                    </span>
                  </div>
                </div>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>
        )}
      </div>

      {/* Input Area */}
      <div className="border-t p-4">
        <div className="mx-auto max-w-3xl">
          <form onSubmit={handleSendMessage} className="flex gap-2">
            <Input
              type="text"
              id="chat-input"
              name="chat-input"
              placeholder="Type your message..."
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              disabled={isSending}
              className="flex-1"
            />
            {isSending ? (
              <Button
                type="button"
                variant="destructive"
                onClick={handleStopGeneration}
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="currentColor"
                >
                  <rect x="6" y="6" width="12" height="12" rx="1" />
                </svg>
              </Button>
            ) : (
              <Button type="submit" disabled={!inputValue.trim() || isSending}>
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="m22 2-7 20-4-9-9-4Z" />
                  <path d="M22 2 11 13" />
                </svg>
              </Button>
            )}
          </form>
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex h-screen flex-col bg-background">
      {/* Mobile navigation (below lg): Inbox | Email | Chat */}
      <div className="flex border-b lg:hidden" role="tablist" aria-label="Navigazione">
        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === "inbox"}
          className={`flex flex-1 items-center justify-center gap-1.5 py-2.5 text-sm font-medium ${
            mobilePane === "inbox" ? "bg-muted text-foreground" : "text-muted-foreground"
          }`}
          onClick={() => setMobilePane("inbox")}
        >
          <Inbox className="h-4 w-4" /> Inbox
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === "email"}
          disabled={!openEmail}
          className={`flex flex-1 items-center justify-center gap-1.5 py-2.5 text-sm font-medium ${
            mobilePane === "email" ? "bg-muted text-foreground" : "text-muted-foreground"
          } ${!openEmail ? "cursor-not-allowed opacity-50" : ""}`}
          onClick={() => openEmail && setMobilePane("email")}
        >
          <Mail className="h-4 w-4" /> Email
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === "chat"}
          className={`flex flex-1 items-center justify-center gap-1.5 py-2.5 text-sm font-medium ${
            mobilePane === "chat" ? "bg-muted text-foreground" : "text-muted-foreground"
          }`}
          onClick={() => setMobilePane("chat")}
        >
          <MessageSquare className="h-4 w-4" /> Chat
          {contextEmails.length > 0 && (
            <span className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground">
              {contextEmails.length}
            </span>
          )}
        </button>
      </div>

      {/* Three-pane layout: Inbox | Reader | Chat (desktop lg+); single pane on smaller screens */}
      <div className="flex flex-1 overflow-hidden">
        {/* Inbox pane */}
        <div
          className={`${
            mobilePane === "inbox" ? "flex" : "hidden"
          } w-full flex-col border-r lg:flex lg:w-80 lg:flex-shrink-0 xl:w-96`}
        >
          {renderEmailList()}
        </div>

        {/* Reader pane */}
        <div
          className={`${
            mobilePane === "email" ? "flex" : "hidden"
          } w-full flex-col border-r lg:flex lg:min-w-0 lg:flex-1`}
        >
          {openEmail ? renderEmailReader() : renderReaderPlaceholder()}
        </div>

        {/* Chat pane */}
        <div
          className={`${
            mobilePane === "chat" ? "flex" : "hidden"
          } w-full flex-col lg:flex lg:min-w-0 lg:flex-1`}
        >
          {renderChat()}
        </div>
      </div>
    </div>
  );
};

function formatShortDate(value: string): string {
  if (!value) return "";
  try {
    const d = new Date(value);
    if (isNaN(d.getTime())) return value;
    const now = new Date();
    const sameYear = d.getFullYear() === now.getFullYear();
    return d.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      ...(sameYear ? {} : { year: "numeric" }),
    });
  } catch {
    return value;
  }
}

export default Index;