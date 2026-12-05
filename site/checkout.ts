// The card payment page (payment.html): reads a checkout session from the platform, shows the
// order and Mercado Pago's Card Payment Brick, and submits the token and receipt email.
import { featuresOf, type Limit, type Offer } from "./offers";

export type Period = "MONTHLY" | "ANNUAL";

export interface Session {
  status: "OPEN" | "PAID";
  organization: string;
  offer: { code: string; name: string; description: string | null };
  period: Period;
  currency: string;
  listAmount: number;
  firstAmount: number;
  intro: { amount: number; months: number } | null;
  promoCode: string | null;
  /** Set when paying replaces the organization's current subscription. */
  change: { from: { code: string; name: string }; credit: number } | null;
  payerEmail: string;
  publicKey: string;
  locale: string;
}

export interface CardData {
  token?: string;
  payer?: { email?: string };
}

interface BrickController {
  unmount(): void;
}

interface BrickError {
  type?: string;
  cause?: string;
  message?: string;
}

export interface MercadoPagoInstance {
  bricks(): { create(kind: "cardPayment", container: string, settings: unknown): Promise<BrickController> };
}

export type MercadoPagoCtor = new (publicKey: string, options: { locale: string }) => MercadoPagoInstance;

export interface Deps {
  /** The platform API base, e.g. https://api.modulariot.com. */
  api: string;
  fetch: typeof fetch;
  loadSdk: () => Promise<MercadoPagoCtor>;
  now: () => Date;
}

export const SDK_URL = "https://sdk.mercadopago.com/js/v2";
const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;
const BRICK_CONTAINER = "cardPaymentBrick_container";

/** The session id of `#s=<id>`; null when there is none or it is not a plain token. */
export function sessionIdFrom(hash: string): string | null {
  if (!hash.startsWith("#")) return null;
  const id = new URLSearchParams(hash.slice(1)).get("s");
  return id && SESSION_ID.test(id) ? id : null;
}

const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const amount = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

export function parseSession(raw: unknown): Session | null {
  const r = record(raw);
  const offer = record(r.offer);
  const intro = record(r.intro);
  const status = r.status === "OPEN" || r.status === "PAID" ? r.status : null;
  const code = text(offer.code);
  const listAmount = amount(r.listAmount);
  const firstAmount = amount(r.firstAmount);
  const publicKey = text(r.publicKey);
  if (!status || !code || listAmount === null || firstAmount === null || (status === "OPEN" && !publicKey)) return null;
  const introAmount = amount(intro.amount);
  const months = amount(intro.months);
  const change = record(r.change);
  const from = record(change.from);
  const fromCode = text(from.code);
  const credit = amount(change.credit);
  return {
    status,
    organization: text(record(r.organization).name) ?? "",
    offer: { code, name: text(offer.name) ?? code, description: text(offer.description) },
    period: r.period === "ANNUAL" ? "ANNUAL" : "MONTHLY",
    currency: text(r.currency) ?? "CLP",
    listAmount,
    firstAmount,
    intro: introAmount !== null && months ? { amount: introAmount, months: Math.round(months) } : null,
    promoCode: text(r.promoCode),
    change: fromCode && credit !== null ? { from: { code: fromCode, name: text(from.name) ?? fromCode }, credit } : null,
    payerEmail: text(r.payerEmail) ?? "",
    publicKey: publicKey ?? "",
    locale: text(r.locale) ?? "es-CL",
  };
}

export const money = (value: number, currency: string) => new Intl.NumberFormat("es-CL", { style: "currency", currency, maximumFractionDigits: 0 }).format(value);

const PER: Record<Period, string> = { MONTHLY: "/mes", ANNUAL: "/año" };

function addMonths(from: Date, months: number): Date {
  const d = new Date(from);
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(from.getDate(), last));
  return d;
}

const day = (d: Date, withYear = false) =>
  d.toLocaleDateString("es-CL", { day: "numeric", month: "short", ...(withYear ? { year: "numeric" } : {}) }).replaceAll(".", "");

export interface ScheduleRow {
  label: string;
  amount: string;
  today?: boolean;
}

/** What is charged today and after: the credit of a change, the intro months, then the list price. */
export function scheduleOf(s: Session, now: Date): ScheduleRow[] {
  const rows: ScheduleRow[] = [];
  if (s.change) rows.push({ label: `Crédito por días no usados de ${s.change.from.name}`, amount: `−${money(s.change.credit, s.currency)}` });
  rows.push({ label: "Hoy pagas", amount: money(s.firstAmount, s.currency), today: true });
  if (s.intro && s.intro.months > 1) {
    const { months } = s.intro;
    let label = day(addMonths(now, 1));
    if (months > 2) label += `${months === 3 ? " y " : " a "}${day(addMonths(now, months - 1))}`;
    rows.push({ label, amount: money(s.intro.amount, s.currency) });
  }
  const regularMonths = s.period === "ANNUAL" ? 12 : 1;
  const next = s.intro?.months ?? regularMonths;
  rows.push({ label: `Desde el ${day(addMonths(now, next), true)}`, amount: `${money(s.listAmount, s.currency)} ${PER[s.period]}` });
  return rows;
}

const LIMIT_LABEL: [Limit, string, string][] = [
  ["members", "miembros", "Miembros sin límite"],
  ["sharedBoards", "pizarras compartidas", "Pizarras compartidas sin límite"],
  ["invitedReaders", "lectores invitados", "Lectores invitados sin límite"],
  ["minRefreshSeconds", "", "Actualización sin límite"],
];

/** The plan's limits as a number and its label, or one phrase when unlimited. */
export function limitsOf(offer: Offer): { num: string | null; label: string }[] {
  return LIMIT_LABEL.map(([key, label, unlimited]) => {
    const value = offer.limits[key];
    if (value === null || value === undefined) return { num: null, label: unlimited };
    if (key === "minRefreshSeconds") return { num: null, label: `Actualiza cada ${value} s` };
    return { num: String(value), label: value === 1 && key === "members" ? "miembro" : label };
  });
}

export type PayResult =
  | { kind: "active" }
  | { kind: "pending" }
  | { kind: "rejected" }
  | { kind: "expired" }
  | { kind: "error"; message: string };

const TOO_MANY = "Hiciste muchos intentos. Espera un rato y vuelve a intentarlo.";
const NO_ANSWER = "Mercado Pago no respondió. Inténtalo de nuevo en un momento.";
const NOT_CHARGED = "El medio de pago no aceptó el cobro. No se cobró nada. Inténtalo más tarde o escríbenos.";

/** Sends the card token and the receipt email. */
export async function pay(deps: Deps, id: string, session: Session, cardData: CardData): Promise<PayResult> {
  const body = {
    cardToken: cardData.token,
    payerEmail: text(cardData.payer?.email) ?? session.payerEmail,
  };
  let res: Response;
  try {
    res = await deps.fetch(`${deps.api}/api/v1/products/trama/checkout-sessions/${id}/pay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    });
  } catch {
    return { kind: "error", message: NO_ANSWER };
  }
  const json = record(await res.json().catch(() => null));
  if (res.ok && json.status === "ACTIVE") return { kind: "active" };
  if ((res.ok && json.status === "PENDING") || (res.status === 409 && json.code === "checkout_pending")) return { kind: "pending" };
  if (json.code === "card_rejected") return { kind: "rejected" };
  if (res.status === 422) return { kind: "error", message: NOT_CHARGED };
  if (res.status === 409 || res.status === 404) return { kind: "expired" };
  if (res.status === 429) return { kind: "error", message: TOO_MANY };
  return { kind: "error", message: NO_ANSWER };
}

export type SessionResult = { kind: "ok"; session: Session } | { kind: "expired" } | { kind: "unreachable" };

export async function readSession(deps: Deps, id: string): Promise<SessionResult> {
  try {
    const res = await deps.fetch(`${deps.api}/api/v1/products/trama/checkout-sessions/${id}`, { credentials: "omit", cache: "no-store", redirect: "error" });
    if (res.status === 404) return { kind: "expired" };
    if (!res.ok) return { kind: "unreachable" };
    const session = parseSession(await res.json());
    return session ? { kind: "ok", session } : { kind: "unreachable" };
  } catch {
    return { kind: "unreachable" };
  }
}

/** The offer's limits and features from the platform's public catalog; null when it cannot be read. */
export async function readOffer(deps: Deps, code: string): Promise<Offer | null> {
  try {
    const res = await deps.fetch(`${deps.api}/api/v1/products/trama/offers`, { credentials: "omit" });
    if (!res.ok) return null;
    const list: unknown = await res.json();
    const found = Array.isArray(list) ? list.map(record).find((o) => o.code === code) : undefined;
    if (!found) return null;
    return { ...(found as unknown as Offer), limits: record(found.limits) as Offer["limits"], features: record(found.features) as Offer["features"] };
  } catch {
    return null;
  }
}

/** Adds the SDK's script tag and resolves with its constructor. */
export function loadMercadoPago(doc: Document): Promise<MercadoPagoCtor> {
  const win = doc.defaultView as (Window & { MercadoPago?: MercadoPagoCtor }) | null;
  if (win?.MercadoPago) return Promise.resolve(win.MercadoPago);
  doc.querySelector(`script[src="${SDK_URL}"]`)?.remove();
  return new Promise((resolve, reject) => {
    const script = doc.createElement("script");
    script.src = SDK_URL;
    script.onload = () => (win?.MercadoPago ? resolve(win.MercadoPago) : reject(new Error("sdk_missing")));
    script.onerror = () => reject(new Error("sdk_load_failed"));
    doc.head.append(script);
  });
}

/** The Brick's colours, read from the page's --trama-* properties; the rest are fixed. */
export function brickStyle(token: (name: string) => string) {
  const colours = {
    formBackgroundColor: token("surface"),
    inputBackgroundColor: token("surface"),
    textPrimaryColor: token("text"),
    textSecondaryColor: token("text-2"),
    baseColor: token("action"),
    baseColorFirstVariant: token("action"),
    baseColorSecondVariant: token("action"),
    buttonTextColor: token("action-text"),
    outlinePrimaryColor: token("border-strong"),
    outlineSecondaryColor: token("border"),
    errorColor: token("danger"),
    successColor: token("ok"),
  };
  return {
    theme: "flat",
    customVariables: {
      ...Object.fromEntries(Object.entries(colours).filter(([, v]) => v)),
      inputFocusedBoxShadow: "0 0 0 3px rgba(224, 138, 40, 0.25)",
      inputErrorFocusedBoxShadow: "0 0 0 3px rgba(190, 74, 58, 0.18)",
      inputBorderWidth: "1px",
      inputFocusedBorderWidth: "1px",
      borderRadiusSmall: "8px",
      borderRadiusMedium: "10px",
      borderRadiusLarge: "14px",
      fontWeightNormal: "400",
      fontWeightSemiBold: "600",
      formInputsTextTransform: "none",
      formPadding: "0px",
    },
  };
}

const actionOf = (s: Session) => `${s.change ? "Cambiar a" : "Contratar"} ${s.offer.name}`;

export function brickSettings(
  s: Session,
  callbacks: { onReady: () => void; onError: (e: BrickError) => void; onSubmit: (cardData: CardData) => Promise<void> },
  token: (name: string) => string = () => "",
) {
  return {
    initialization: { amount: s.firstAmount, ...(s.payerEmail ? { payer: { email: s.payerEmail } } : {}) },
    customization: {
      visual: {
        hideFormTitle: true,
        texts: {
          formSubmit: actionOf(s),
          cardholderName: { label: "Nombre del titular como aparece en la tarjeta", placeholder: "Ej.: María López" },
          email: { label: "Correo electrónico", placeholder: "nombre@correo.cl" },
          emailSectionTitle: "Correo para el comprobante",
        },
        style: brickStyle(token),
      },
      paymentMethods: { maxInstallments: 1 },
    },
    callbacks,
  };
}

export type View = "loading" | "brick" | "sdk-failed" | "success" | "pending";
export type Panel = "loading" | "checkout" | "expired" | "unreachable";

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");

/** Runs the page in `doc` for the session of `hash`. */
export function startCheckout(doc: Document, hash: string, deps: Deps) {
  const root = doc.querySelector<HTMLElement>("[data-checkout]");
  if (!root) return Promise.resolve();
  const $ = <T extends HTMLElement = HTMLElement>(sel: string) => doc.querySelector<T>(sel);
  const setText = (sel: string, value: string) => {
    const el = $(sel);
    if (el) el.textContent = value;
  };
  const el = (tag: string, className: string, content: string) => Object.assign(doc.createElement(tag), { className, textContent: content });

  let controller: BrickController | null = null;
  const unmount = () => {
    try {
      controller?.unmount();
    } catch {
      // The brick is gone already.
    }
    controller = null;
  };

  const showPanel = (panel: Panel) => {
    if (panel !== "checkout") root.dataset.state = panel;
    for (const p of doc.querySelectorAll<HTMLElement>("[data-panel]")) p.hidden = p.dataset.panel !== panel;
    if (panel === "expired") unmount();
  };
  const showView = (view: View) => {
    root.dataset.state = view;
    for (const v of doc.querySelectorAll<HTMLElement>("[data-view]")) v.hidden = v.dataset.view !== view && !(view === "loading" && v.dataset.view === "brick" && v.classList.contains("mounting"));
    if (view !== "brick" && view !== "loading") unmount();
    setSubmitting(false);
    if (view !== "brick") alert(null);
  };
  const setSubmitting = (on: boolean) => {
    const s = $("[data-submitting]");
    if (s) s.hidden = !on;
    if (on) root.dataset.state = "submitting";
  };
  const alert = (problem: { title: string; body: string; state: string } | null) => {
    const box = $("[data-alert]");
    if (!box) return;
    box.hidden = !problem;
    if (problem) {
      setText("[data-alert-title]", problem.title);
      setText("[data-alert-body]", problem.body);
      root.dataset.state = problem.state;
    }
  };

  const fillSummary = (s: Session) => {
    const per = PER[s.period];
    doc.title = actionOf(s);
    setText("[data-title]", actionOf(s));
    setText("[data-lede]", `Revisa tu plan e ingresa una tarjeta. El cobro es ${s.period === "ANNUAL" ? "anual" : "mensual"} y automático.`);
    setText("[data-plan-name]", s.offer.name);
    setText("[data-list-amount]", money(s.listAmount, s.currency));
    setText("[data-per]", per);
    const desc = $("[data-plan-desc]");
    if (desc && s.offer.description) {
      desc.textContent = s.offer.description;
      desc.hidden = false;
    }
    setText("[data-org]", s.organization);
    const chip = $("[data-org-chip]");
    if (chip && s.organization) {
      setText("[data-org-name]", s.organization);
      setText("[data-org-initials]", initials(s.organization));
      chip.hidden = false;
    }
    const promo = $("[data-promo]");
    const promoText = $("[data-promo-text]");
    if (promo && promoText && s.intro) {
      const months = s.intro.months === 1 ? "1 mes" : `${s.intro.months} meses`;
      promoText.replaceChildren(el("strong", "", s.promoCode ? `Código ${s.promoCode}:` : "Precio de bienvenida:"), ` ${money(s.intro.amount, s.currency)} /mes por ${months}, luego ${money(s.listAmount, s.currency)} ${per}`);
      promo.hidden = false;
    }
    const change = $("[data-change]");
    if (change && s.change) change.hidden = false;
    const schedule = $("[data-schedule]");
    schedule?.replaceChildren(
      ...scheduleOf(s, deps.now()).map((row) => {
        const line = el("div", row.today ? "row today" : "row", "");
        line.append(el("span", "", row.label), el(row.today ? "strong" : "span", "", row.amount));
        return line;
      }),
    );
    setText("[data-cancel-note]", `Puedes cancelar cuando quieras. Mantienes ${s.offer.name} hasta el fin del ${s.period === "ANNUAL" ? "año" : "mes"} pagado.`);
  };

  const fillIncluded = (offer: Offer) => {
    const limits = $("[data-limits]");
    const features = $("[data-features]");
    const box = $("[data-included]");
    if (!limits || !features || !box) return;
    limits.replaceChildren(
      ...limitsOf(offer).map(({ num, label }) => {
        const li = doc.createElement("li");
        if (num) li.append(el("span", "num", num));
        li.append(el("span", "", label));
        return li;
      }),
    );
    features.replaceChildren(
      ...featuresOf(offer).map((label) => {
        const li = doc.createElement("li");
        li.innerHTML = '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="m5 10.5 3 3 7-7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
        li.append(label);
        return li;
      }),
    );
    box.hidden = false;
  };

  const success = (s: Session) => {
    setText("[data-success-title]", s.change ? `Ya tienes ${s.offer.name}.` : `Tu plan ${s.offer.name} está activo`);
    const charged = s.status === "PAID" ? "" : `Cobramos ${money(s.firstAmount, s.currency)} a tu tarjeta. `;
    setText("[data-success-body]", `${charged}Vuelve a Trama: ya puedes usarla.`);
    showView("success");
  };

  const mountBrick = async (id: string, s: Session) => {
    showView("loading");
    let MercadoPago: MercadoPagoCtor;
    try {
      MercadoPago = await deps.loadSdk();
    } catch {
      showView("sdk-failed");
      return;
    }
    const wrap = $("[data-view=brick]");
    wrap?.classList.add("mounting");
    if (wrap) wrap.hidden = false;
    const onSubmit = async (cardData: CardData) => {
      alert(null);
      setSubmitting(true);
      const result = await pay(deps, id, s, cardData);
      setSubmitting(false);
      switch (result.kind) {
        case "active":
          return success(s);
        case "pending":
          return showView("pending");
        case "expired":
          return showPanel("expired");
        case "rejected":
          alert({ title: "No se pudo autorizar la tarjeta", body: "No se hizo ningún cobro. Revisa los datos o usa otra tarjeta.", state: "rejected" });
          throw new Error("card_rejected");
        case "error":
          alert({ title: "No se completó el pago", body: result.message, state: "error" });
          throw new Error("pay_failed");
      }
    };
    try {
      unmount();
      const mp = new MercadoPago(s.publicKey, { locale: s.locale });
      controller = await mp.bricks().create(
        "cardPayment",
        BRICK_CONTAINER,
        brickSettings(s, {
          onReady: () => {
            wrap?.classList.remove("mounting");
            showView("brick");
            root.dataset.state = "ready";
          },
          onError: (e) => {
            if (e?.type === "critical") showView("sdk-failed");
          },
          onSubmit,
        }, (name) => (doc.defaultView?.getComputedStyle(doc.documentElement).getPropertyValue(`--trama-${name}`) ?? "").trim()),
      );
    } catch {
      wrap?.classList.remove("mounting");
      showView("sdk-failed");
    }
  };

  let current: { id: string; session: Session } | null = null;
  $("[data-retry-sdk]")?.addEventListener("click", () => {
    if (current) void mountBrick(current.id, current.session);
  });

  const load = async () => {
    showPanel("loading");
    root.dataset.state = "loading";
    const id = sessionIdFrom(hash);
    if (!id) return showPanel("expired");
    const read = await readSession(deps, id);
    if (read.kind !== "ok") return showPanel(read.kind);
    const s = read.session;
    current = { id, session: s };
    fillSummary(s);
    showPanel("checkout");
    void readOffer(deps, s.offer.code).then((offer) => offer && fillIncluded(offer));
    if (s.status === "PAID") return success(s);
    await mountBrick(id, s);
  };
  $("[data-retry-session]")?.addEventListener("click", () => void load());
  doc.defaultView?.addEventListener("pagehide", unmount);
  return load();
}
