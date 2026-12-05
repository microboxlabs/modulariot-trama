// The account page (account.html): sign-in, the organization's plan, choosing a plan and cancelling it.
// Contracting creates a checkout session and continues on payment.html in the same tab.
import type { PlatformClient } from "../src/platform/client";
import { createOrganization, listScopes, nameProblem, slugFromName, slugProblem } from "../src/platform/organization";
import { BillingError, OWNER_ONLY, clp, hasAccess, planApi, type Offer, type Period, type Plan, type PlanApi, type Promo, type Subscription } from "../src/platform/plan";
import type { Organization } from "../src/sharing/contract";
import { annualSaving, day, introText, nextCharge, PER, priceOf, RECOMMENDED, statusText } from "../src/ui/planText";
import type { Return, SiteAuth } from "./auth";
import { CONTACT_URL, featuresOf, type Limit } from "./offers";

export interface AccountDeps {
  /** The platform API base, e.g. https://api.modulariot.com. */
  api: string;
  /** Null when the build has no sign-in configured. */
  auth: SiteAuth | null;
  fetch: typeof fetch;
  /** The page's address when it loads. */
  url: string;
  /** Loads another page in this tab. */
  go: (url: string) => void;
  /** Changes the address without loading. */
  replace: (url: string) => void;
  now: () => Date;
}

export type State = "loading" | "unavailable" | "signedOut" | "error" | "create" | "account";

const UNREACHABLE = "Revisa tu conexión y vuelve a intentarlo.";
const SIGN_IN_FAILED = "No se pudo completar el inicio de sesión. Inténtalo de nuevo.";
const PLAN_UNREADABLE = "No pudimos leer el plan de esta organización.";
const ENTERPRISE_TEXT = "SAML, factura y límites a la medida.";
const STATUS: Record<Plan["status"], string> = { NONE: "Sin plan", TRIAL: "Prueba", ACTIVE: "Activo", PAST_DUE: "Pago pendiente", CANCELED: "Cancelado" };
const LIMITS: [Limit, string][] = [
  ["sharedBoards", "Pizarras compartidas"],
  ["invitedReaders", "Lectores invitados"],
  ["members", "Miembros"],
  ["minRefreshSeconds", "Actualización"],
];

/** `?org=`, `?offer=` and `?period=` of an address. */
export function wantedOf(url: string): Return {
  const q = new URL(url).searchParams;
  const org = q.get("org")?.trim();
  const offer = q.get("offer")?.trim().toUpperCase();
  const period = q.get("period")?.trim().toUpperCase();
  return {
    ...(org && /^[a-z0-9-]{1,100}$/.test(org) ? { org } : {}),
    ...(offer && /^[A-Z0-9_]{1,40}$/.test(offer) ? { offer } : {}),
    ...(period === "MONTHLY" || period === "ANNUAL" ? { period } : {}),
  };
}

export function accountPath(want: Return): string {
  const q = new URLSearchParams();
  if (want.org) q.set("org", want.org);
  if (want.offer) q.set("offer", want.offer);
  if (want.period) q.set("period", want.period);
  const query = q.toString();
  return query ? `/account.html?${query}` : "/account.html";
}

/** The platform client of the page: the bearer from the sign-in, renewed once on a 401. */
export function siteClient(api: string, auth: SiteAuth, fetchFn: typeof fetch): PlatformClient {
  const once = async (method: string, path: string, body: unknown, fresh: boolean) => {
    const headers: Record<string, string> = { accept: "application/json" };
    // The product's public endpoints (offers) allow no Authorization header across origins.
    if (!path.startsWith("/api/v1/products/")) headers.authorization = `Bearer ${await auth.token(fresh)}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    return fetchFn(api + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: "omit", cache: "no-store", redirect: "error" });
  };
  return {
    base: api,
    async send(method, path, body) {
      const res = await once(method, path, body, false);
      return res.status === 401 ? once(method, path, body, true) : res;
    },
  };
}

type Child = Node | string | null | undefined | false;

function h(doc: Document, tag: string, props: Record<string, string | boolean | ((e: Event) => void)> = {}, ...children: Child[]): HTMLElement {
  const el = doc.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (typeof value === "function") el.addEventListener(key, value);
    else if (key === "class") el.className = String(value);
    else if (value === true) el.setAttribute(key, "");
    else if (value !== false) el.setAttribute(key, value);
  }
  for (const child of children) if (child) el.append(child);
  return el;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const limitValue = (limit: Limit, allowed: number | null) => {
  if (allowed === null) return "Sin límite";
  return limit === "minRefreshSeconds" ? `cada ${allowed} s` : String(allowed);
};

const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");

interface OrgView {
  slug: string;
  owner: boolean;
  api: PlanApi;
  plan: Plan | null;
  subscription: Subscription | null;
  offers: Offer[] | null;
  offersError: string | null;
  /** The plan list is open. */
  choosing: boolean;
  confirming: boolean;
  busy: string | null;
  error: string | null;
  promo: Promo | null;
  promoError: string | null;
  /** The lower offer whose change is being confirmed. */
  downgrade: string | null;
  /** Where `error` is shown: on the plan card or above the plan list. */
  errorAt: "card" | "list";
  errorTitle: string;
}

/** Up: paid now on the payment page. Down: scheduled for the next charge. Annual: the same plan paid yearly, an upgrade. */
type Move = "current" | "up" | "down" | "annual";

const PAY_FAILED = "No se pudo preparar el pago";
const CHANGE_FAILED = "No se pudo cambiar el plan";
const CHANGE_BELOW_MINIMUM = "Lo que pagas hoy queda bajo el mínimo que acepta el medio de pago. Escríbenos para hacer el cambio.";
const ANNUAL_ONLY = "Un plan anual no puede volver a pago mensual desde aquí.";

/** "5 ene 2027". */
const shortDay = (iso: string | null) => {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("es-CL", { day: "numeric", month: "short", year: "numeric" }).replaceAll(".", "");
};

const refusedWith = (e: unknown, code: string) => e instanceof BillingError && e.code === code;

/** Runs the page in `doc`. */
export function startAccount(doc: Document, deps: AccountDeps): Promise<void> {
  const root = doc.querySelector<HTMLElement>("[data-account]");
  if (!root) return Promise.resolve();
  const $ = <T extends HTMLElement = HTMLElement>(sel: string) => doc.querySelector<T>(sel);
  const el = (tag: string, props?: Parameters<typeof h>[2], ...children: Child[]) => h(doc, tag, props, ...children);
  const setText = (sel: string, value: string) => {
    const node = $(sel);
    if (node) node.textContent = value;
  };

  let want = wantedOf(deps.url);
  let period: Period = want.period ?? "MONTHLY";
  let organizations: Organization[] = [];
  let owned: string[] = [];
  let view: OrgView | null = null;
  let client: PlatformClient | null = null;
  let load = 0;

  const show = (state: State) => {
    root.dataset.state = state;
    for (const p of doc.querySelectorAll<HTMLElement>("[data-panel]")) p.hidden = p.dataset.panel !== state;
  };

  const fail = (text: string, retry: () => void) => {
    setText("[data-error-text]", text);
    const button = $("[data-retry]");
    if (button) button.onclick = retry;
    show("error");
  };

  const remember = (next: Return) => {
    want = next;
    deps.replace(accountPath(want));
  };

  const nameOf = (slug: string) => organizations.find((o) => o.slug === slug)?.name ?? slug;

  // --- Organization picker and chip ---

  const renderOrganizations = (active: string) => {
    const chip = $("[data-org-chip]");
    if (chip) {
      setText("[data-org-name]", nameOf(active));
      setText("[data-org-initials]", initials(nameOf(active)));
      chip.hidden = organizations.length > 1;
    }
    const picker = $("[data-org-picker]");
    const select = $<HTMLSelectElement>("[data-org-select]");
    if (!picker || !select) return;
    picker.hidden = organizations.length < 2;
    select.replaceChildren(...organizations.map((o) => el("option", { value: o.slug, ...(o.slug === active ? { selected: true } : {}) }, owned.includes(o.slug) ? `${o.name} (tuya)` : o.name)));
    select.value = active;
    select.onchange = () => {
      remember({ org: select.value });
      void openOrganization(select.value);
    };
  };

  // --- Current plan ---

  const run = async (what: string, action: (v: OrgView) => Promise<void>, at: OrgView["errorAt"] = "list", title = PAY_FAILED) => {
    const v = view;
    if (!v || v.busy) return;
    v.busy = what;
    v.error = null;
    v.errorAt = at;
    v.errorTitle = title;
    render();
    try {
      await action(v);
    } catch (e) {
      if (view !== v) return;
      v.error = e instanceof BillingError && e.status === 403 && !e.code ? OWNER_ONLY : message(e);
    } finally {
      if (view === v) {
        v.busy = null;
        render();
      }
    }
  };

  const cancel = () =>
    run("cancel", async (v) => {
      v.subscription = await v.api.cancel();
      v.confirming = false;
      v.plan = (await v.api.plan()) ?? v.plan;
    }, "card");

  const keepPlan = () =>
    run("keep", async (v) => {
      v.subscription = (await v.api.keepPlan()) ?? (await v.api.subscription());
    }, "card");

  /** The subscription a change of plan starts from; null when the organization cannot change plan here. */
  const changingFrom = (v: OrgView) => (v.subscription?.status === "ACTIVE" && v.subscription.offer ? v.subscription : null);

  const unreadableCard = (v: OrgView) =>
    el(
      "section",
      { class: "card current", "aria-labelledby": "current-title", "data-current": true },
      el("p", { class: "label" }, "Plan actual"),
      el("h2", { id: "current-title" }, "Plan sin leer"),
      el("p", { class: "muted" }, `${PLAN_UNREADABLE} ${UNREACHABLE}`),
      el("button", { type: "button", class: "btn-secondary", "data-retry-plan": true, click: () => void openOrganization(v.slug) }, "Reintentar"),
    );

  const confirmBox = (v: OrgView, now: Date) => {
    const until = day(v.subscription?.validUntil ?? null, now);
    const keep = () => {
      v.confirming = false;
      render();
    };
    return el(
      "div",
      { class: "confirm", role: "group", "aria-label": "Cancelar suscripción", "data-confirm": true },
      el("p", {}, until ? `Mantienes el acceso hasta el ${until}. Después tendrás que elegir un plan.` : "Después tendrás que elegir un plan."),
      el(
        "div",
        { class: "actions" },
        el("button", { type: "button", class: "btn-secondary", disabled: !!v.busy, click: keep }, "No, mantener"),
        el("button", { type: "button", class: "btn-danger", disabled: !!v.busy, "data-confirm-cancel": true, click: () => void cancel() }, v.busy === "cancel" ? "Cancelando…" : "Cancelar suscripción"),
      ),
    );
  };

  const ownerActions = (v: OrgView, plan: Plan) => {
    const actions = el("div", { class: "actions" });
    const choose = () => {
      v.choosing = true;
      render();
      $("[data-choose]")?.scrollIntoView({ block: "start" });
    };
    const confirm = () => {
      v.confirming = true;
      render();
    };
    if (!v.choosing) actions.append(el("button", { type: "button", class: "btn-primary", "data-change-plan": true, click: choose }, plan.status === "ACTIVE" ? "Cambiar plan" : "Elegir plan"));
    const s = changingFrom(v);
    if (s?.scheduledChange && s.offer) {
      actions.append(el("button", { type: "button", class: "btn-secondary", disabled: !!v.busy, "data-keep-plan": true, click: () => void keepPlan() }, v.busy === "keep" ? "Guardando…" : `Mantener ${s.offer.name}`));
    }
    if (v.subscription?.status === "ACTIVE" || v.subscription?.status === "PAST_DUE") actions.append(el("button", { type: "button", class: "btn-link", "data-cancel": true, click: confirm }, "Cancelar suscripción"));
    return actions.childElementCount ? actions : null;
  };

  const planCard = (v: OrgView): HTMLElement => {
    const plan = v.plan;
    if (!plan) return unreadableCard(v);
    const card = el("section", { class: "card current", "aria-labelledby": "current-title", "data-current": true });
    const now = deps.now();
    const scheduled = v.subscription?.scheduledChange;
    const charge = scheduled && v.subscription
      ? `Cambia a ${scheduled.offer.name} el ${shortDay(scheduled.effectiveAt) ?? day(scheduled.effectiveAt, now)}. Desde esa fecha pagas ${clp(scheduled.amount)} ${PER[v.subscription.period]}.`
      : v.subscription && nextCharge(v.subscription, now);
    const s = v.subscription;
    const offer = v.offers?.find((o) => o.code === plan.offer?.code);
    const offerPrice = s && offer ? priceOf(offer, s.period) : null;
    const listAmount = s ? (s.listAmount ?? offerPrice) : null;
    const list = s && listAmount !== null ? { amount: listAmount, period: s.period } : null;
    const lines = [statusText(plan, now), introText(plan, list, now), charge].filter((l): l is string => !!l);
    const head = el(
      "div",
      { class: "current-head" },
      el("div", {}, el("p", { class: "label" }, "Plan actual"), el("h2", { id: "current-title", "data-plan-name": true }, plan.offer?.name ?? "Sin plan")),
      el("span", { class: `status status-${plan.status.toLowerCase()}`, "data-plan-status": true }, STATUS[plan.status]),
    );
    card.append(head, el("ul", { class: "facts" }, ...lines.map((l) => el("li", {}, l))));
    if (!v.owner) {
      card.append(el("p", { class: "member-note", "data-member-note": true }, OWNER_ONLY));
      return card;
    }
    const below = v.confirming ? confirmBox(v, now) : ownerActions(v, plan);
    if (below) card.append(below);
    if (v.error && v.errorAt === "card") card.append(el("p", { class: "alert-line", role: "alert" }, v.error));
    return card;
  };

  // --- Plans on sale ---

  const toPayment = (v: OrgView, id: string) => {
    if (view === v) deps.go(`/payment.html#s=${id}`);
  };

  /** Upgrades go to the payment page; the platform may answer that the change is a downgrade, which needs a confirmation. */
  const upgrade = (offer: Offer, s: Subscription) =>
    run(offer.code, async (v) => {
      let session;
      try {
        session = await v.api.checkoutSession(offer.code, period);
      } catch (e) {
        if (refusedWith(e, "change_not_upgrade") && period === s.period) {
          v.downgrade = offer.code;
          return;
        }
        if (refusedWith(e, "amount_below_minimum")) throw new BillingError(422, "amount_below_minimum", CHANGE_BELOW_MINIMUM);
        throw e;
      }
      toPayment(v, session.id);
    });

  const downgrade = (offer: Offer) =>
    run(offer.code, async (v) => {
      let next: Subscription | null;
      try {
        next = await v.api.change(offer.code);
      } catch (e) {
        if (!refusedWith(e, "change_requires_payment")) throw e;
        toPayment(v, (await v.api.checkoutSession(offer.code, period)).id);
        return;
      }
      v.subscription = next ?? (await v.api.subscription());
      v.downgrade = null;
      v.choosing = false;
    }, "list", CHANGE_FAILED);

  const contract = (offer: Offer) =>
    run(offer.code, async (v) => {
      const promo = v.promo && period === "MONTHLY" && v.promo.offers.includes(offer.code) ? v.promo.code : undefined;
      const session = await v.api.checkoutSession(offer.code, period, promo);
      if (view !== v) return;
      deps.go(`/payment.html#s=${session.id}`);
    });

  const checkPromo = (code: string) => {
    const v = view;
    if (!v || v.busy || !code) return;
    v.busy = "promo";
    v.promoError = null;
    render();
    v.api.checkPromo(code).then(
      (p) => {
        v.promo = p;
      },
      (e: unknown) => {
        v.promoError = e instanceof BillingError && e.status === 403 && !e.code ? OWNER_ONLY : message(e);
      },
    ).finally(() => {
      v.busy = null;
      if (view === v) render();
    });
  };

  const priceOfOffer = (offer: Offer, intro: Promo | null) => {
    const price = priceOf(offer, period);
    const block = el("p", { class: "offer-price" });
    if (price === null) return block;
    if (intro) {
      const months = intro.introMonths === 1 ? "mes" : "meses";
      block.append(el("b", {}, clp(intro.introPrice)), ` ${PER.MONTHLY} `, el("s", {}, clp(price)), el("small", {}, `Por ${intro.introMonths} ${months}, luego ${clp(price)} ${PER.MONTHLY}`));
      return block;
    }
    block.append(el("b", {}, clp(price)), ` ${PER[period]}`);
    if (period === "ANNUAL") block.append(el("small", {}, `Equivale a ${clp(Math.round(price / 12))} ${PER.MONTHLY}`));
    return block;
  };

  const moveTo = (v: OrgView, s: Subscription, offer: Offer): Move => {
    const from = s.offer?.code;
    if (period !== s.period) return offer.code === from ? "annual" : "up";
    if (offer.code === from) return "current";
    const target = priceOf(offer, s.period);
    const currentOffer = v.offers?.find((o) => o.code === from);
    const current = s.listAmount ?? (currentOffer ? priceOf(currentOffer, s.period) : null);
    if (target === null || current === null) return "up";
    return target > current ? "up" : "down";
  };

  const downgradeBox = (v: OrgView, s: Subscription, offer: Offer) => {
    const when = shortDay(s.validUntil);
    const price = priceOf(offer, s.period);
    const back = () => {
      v.downgrade = null;
      render();
    };
    return el(
      "div",
      { class: "confirm", role: "group", "aria-label": `Bajar a ${offer.name}`, "data-confirm-downgrade": offer.code },
      el(
        "p",
        {},
        when ? `Bajas a ${offer.name} el ${when}.` : `Bajas a ${offer.name} en tu próximo cobro.`,
        ` Hasta entonces mantienes ${s.offer?.name ?? "tu plan"}.`,
        price === null ? null : ` Desde esa fecha pagas ${clp(price)} ${PER[s.period]}.`,
      ),
      el(
        "div",
        { class: "actions" },
        el("button", { type: "button", class: "btn-primary", disabled: !!v.busy, "data-confirm-change": offer.code, click: () => void downgrade(offer) }, v.busy === offer.code ? "Guardando…" : `Bajar a ${offer.name}`),
        el("button", { type: "button", class: "btn-secondary", disabled: !!v.busy, click: back }, "Volver"),
      ),
    );
  };

  const changeAction = (v: OrgView, s: Subscription, offer: Offer, primary: boolean) => {
    const move = moveTo(v, s, offer);
    if (move === "current") return el("p", { class: "offer-current" }, "Tu plan");
    if (move === "down" && s.scheduledChange?.offer.code === offer.code) {
      return el("p", { class: "offer-current", "data-scheduled": true }, `Desde el ${shortDay(s.scheduledChange.effectiveAt) ?? "próximo cobro"}`);
    }
    if (v.downgrade === offer.code && period === s.period) return downgradeBox(v, s, offer);
    const down = move === "down";
    const click = () => {
      if (!down) return void upgrade(offer, s);
      v.downgrade = offer.code;
      render();
    };
    let label = down ? `Bajar a ${offer.name}` : `Subir a ${offer.name}`;
    if (move === "annual") label = "Pasar a pago anual";
    if (v.busy === offer.code) label = "Preparando el pago…";
    return el("button", { type: "button", class: primary ? "btn-primary" : "btn-secondary", disabled: !!v.busy, "data-change-to": offer.code, "data-move": move, click }, label);
  };

  const offerAction = (v: OrgView, offer: Offer, primary: boolean) => {
    const s = changingFrom(v);
    if (s) return changeAction(v, s, offer, primary);
    if (v.plan?.status === "ACTIVE" && v.plan.offer?.code === offer.code) return el("p", { class: "offer-current" }, "Tu plan");
    return el(
      "button",
      { type: "button", class: primary ? "btn-primary" : "btn-secondary", disabled: !!v.busy, "data-contract": offer.code, click: () => void contract(offer) },
      v.busy === offer.code ? "Preparando el pago…" : `Contratar ${offer.name}`,
    );
  };

  const offerTags = (selected: boolean, recommended: boolean) => {
    if (recommended) return el("span", { class: "offer-tag" }, "Recomendado");
    return selected ? el("span", { class: "offer-tag chosen" }, "Elegido") : null;
  };

  const offerCard = (v: OrgView, offer: Offer) => {
    const intro = v.promo && !changingFrom(v) && period === "MONTHLY" && v.promo.offers.includes(offer.code) ? v.promo : null;
    const selected = want.offer === offer.code;
    const recommended = offer.code === RECOMMENDED;
    const marks = { ...(selected ? { "data-selected": true } : {}), ...(recommended ? { "data-recommended": true } : {}) };
    return el(
      "li",
      { class: "offer", "aria-label": offer.name, "data-offer": offer.code, ...marks },
      el("div", { class: "offer-head" }, el("h3", {}, offer.name), offerTags(selected, recommended)),
      offer.description ? el("p", { class: "offer-desc" }, offer.description) : null,
      priceOfOffer(offer, intro),
      el("dl", { class: "offer-limits" }, ...LIMITS.map(([key, label]) => el("div", {}, el("dt", {}, label), el("dd", {}, limitValue(key, offer.limits[key]))))),
      el("ul", { class: "offer-features" }, ...featuresOf(offer).map((f) => el("li", {}, f))),
      el("div", { class: "offer-action" }, offerAction(v, offer, selected || (recommended && !want.offer))),
    );
  };

  const promoBox = (v: OrgView) => {
    const box = el("div", { class: "promo-box", "data-promo-box": true });
    if (v.promo) {
      const p = v.promo;
      box.append(
        el(
          "p",
          { class: "promo-on", "data-promo-on": true },
          el("span", { class: "promo-tag" }, "Código"),
          el("span", {}, el("strong", {}, p.code), period === "ANNUAL" ? " aplicado. Vale solo para el pago mensual." : " aplicado."),
          el("button", { type: "button", class: "btn-link", click: () => { v.promo = null; render(); } }, "Quitar"),
        ),
      );
    } else {
      const input = el("input", { class: "input", name: "promo", "aria-label": "¿Tienes un código?", placeholder: "¿Tienes un código?", autocomplete: "off", spellcheck: "false", disabled: v.busy === "promo" }) as HTMLInputElement;
      const form = el(
        "form",
        { class: "promo-form", "data-promo-form": true, submit: (e: Event) => { e.preventDefault(); checkPromo(input.value.trim()); } },
        input,
        el("button", { type: "submit", class: "btn-secondary", disabled: !!v.busy }, v.busy === "promo" ? "Revisando…" : "Aplicar"),
      );
      box.append(form);
    }
    if (v.promoError) box.append(el("p", { class: "alert-line", role: "alert", "data-promo-error": true }, v.promoError));
    return box;
  };

  const chooseSection = (v: OrgView): HTMLElement => {
    const section = el("section", { class: "choose", "aria-labelledby": "choose-title", "data-choose": true });
    const hasPlan = v.plan?.status === "ACTIVE";
    if (v.offersError || !v.offers) {
      section.append(el("h2", { id: "choose-title" }, hasPlan ? "Cambia de plan" : "Elige un plan"));
      if (v.offersError) {
        section.append(el("div", { class: "notice-inline" }, el("p", {}, v.offersError), el("button", { type: "button", class: "btn-secondary", click: () => void loadOffers(v) }, "Reintentar")));
      } else section.append(el("p", { class: "muted" }, "Cargando planes…"));
      return section;
    }
    const onSale = v.offers.filter((o) => o.purchasable && o.monthlyPrice !== null);
    const enterprise = v.offers.find((o) => !o.purchasable);
    const saving = annualSaving(onSale);
    const from = changingFrom(v);
    const annualOnly = from?.period === "ANNUAL";
    const pick = (p: Period) => {
      period = p;
      v.downgrade = null;
      remember({ ...want, period: p });
      render();
    };
    const toggle = el(
      "div",
      { class: "period", role: "group", "aria-label": "Periodo de pago" },
      ...(["MONTHLY", "ANNUAL"] as Period[]).map((p) =>
        el("button", { type: "button", "aria-pressed": String(period === p), "data-period": p, disabled: annualOnly && p === "MONTHLY", click: () => pick(p) }, p === "MONTHLY" ? "Mensual" : "Anual"),
      ),
      saving ? el("span", { class: "saving" }, saving) : null,
    );
    section.append(el("div", { class: "choose-head" }, el("h2", { id: "choose-title" }, hasPlan ? "Cambia de plan" : "Elige un plan"), toggle));
    if (annualOnly) section.append(el("p", { class: "muted", "data-period-note": true }, ANNUAL_ONLY));
    if (v.error && v.errorAt === "list") section.append(el("div", { class: "alert", role: "alert", "data-alert": true }, el("div", {}, el("p", { class: "alert-title" }, v.errorTitle), el("p", { class: "alert-body" }, v.error))));
    section.append(
      el("ul", { class: "offers" }, ...onSale.map((o) => offerCard(v, o))),
      ...(from ? [] : [promoBox(v)]),
      el(
        "div",
        { class: "enterprise-row" },
        el("div", {}, el("h3", {}, enterprise?.name ?? "Enterprise"), el("p", {}, enterprise?.description ?? ENTERPRISE_TEXT)),
        el("a", { class: "btn-secondary", href: CONTACT_URL }, "Hablemos"),
      ),
    );
    return section;
  };

  const render = () => {
    const v = view;
    const slot = $("[data-account-body]");
    if (!v || !slot) return;
    slot.replaceChildren(planCard(v), ...(v.owner && v.choosing ? [chooseSection(v)] : []));
  };

  const loadOffers = async (v: OrgView) => {
    v.offersError = null;
    render();
    try {
      v.offers = await v.api.offers();
    } catch (e) {
      v.offersError = message(e);
    }
    if (view === v) render();
  };

  const openOrganization = async (slug: string) => {
    const id = ++load;
    const c = client;
    if (!c) return;
    const owner = owned.includes(slug);
    const api = planApi(c, slug);
    renderOrganizations(slug);
    setText("[data-lede]", organizations.length > 1 ? "Elige la organización para ver y contratar su plan." : `Plan y pagos de ${nameOf(slug)}.`);
    $("[data-account-body]")?.replaceChildren(el("div", { class: "card current loading" }, el("span", { class: "spinner", "aria-hidden": "true" }), el("p", {}, "Cargando el plan…")));
    show("account");
    root.dataset.state = "loading-plan";
    const [plan, subscription, offers] = await Promise.all([
      api.plan(),
      owner ? api.subscription().catch(() => null) : Promise.resolve(null),
      owner ? api.offers().then((o) => ({ o, e: null }), (e: unknown) => ({ o: null, e: message(e) })) : Promise.resolve({ o: null, e: null }),
    ]);
    if (id !== load) return;
    const open = plan?.status !== "ACTIVE" || !hasAccess(plan, deps.now()) || !!want.offer;
    if (subscription?.status === "ACTIVE" && subscription.period === "ANNUAL") period = "ANNUAL";
    view = { slug, owner, api, plan, subscription, offers: offers.o, offersError: offers.e, choosing: owner && open, confirming: false, busy: null, error: null, promo: null, promoError: null, downgrade: null, errorAt: "list", errorTitle: PAY_FAILED };
    render();
    root.dataset.state = "account";
    if (view.choosing && want.offer) $(`[data-offer="${want.offer}"]`)?.scrollIntoView({ block: "center" });
  };

  const openAccount = async () => {
    const c = client;
    if (!c) return;
    show("loading");
    let scopes: Awaited<ReturnType<typeof listScopes>>;
    try {
      scopes = await listScopes(c);
    } catch {
      return fail(UNREACHABLE, () => void openAccount());
    }
    organizations = scopes.organizations;
    owned = scopes.owned;
    if (!organizations.length) return showCreate();
    const slugs = organizations.map((o) => o.slug);
    const active = (want.org && slugs.includes(want.org) ? want.org : null) ?? slugs.find((s) => owned.includes(s)) ?? slugs[0];
    await openOrganization(active);
  };

  // --- First organization ---

  const showCreate = () => {
    const form = $<HTMLFormElement>("[data-create-form]");
    const name = $<HTMLInputElement>("[data-create-name]");
    const slug = $<HTMLInputElement>("[data-create-slug]");
    const error = $("[data-create-error]");
    const submit = $<HTMLButtonElement>("[data-create-submit]");
    show("create");
    if (!form || !name || !slug || !error || !submit) return;
    let edited = false;
    const problem = () => nameProblem(name.value) ?? slugProblem(slug.value);
    const sync = () => {
      submit.disabled = !!problem();
    };
    name.oninput = () => {
      if (!edited) slug.value = slugFromName(name.value);
      sync();
    };
    slug.oninput = () => {
      edited = true;
      sync();
    };
    sync();
    form.onsubmit = async (e) => {
      e.preventDefault();
      const p = problem();
      error.hidden = !p;
      if (p) {
        error.textContent = p;
        return;
      }
      if (!client) return;
      submit.disabled = true;
      submit.textContent = "Creando…";
      try {
        const org = await createOrganization(client, { slug: slug.value, name: name.value });
        remember({ ...want, org: org.slug });
        await openAccount();
      } catch (err) {
        error.textContent = message(err);
        error.hidden = false;
      } finally {
        submit.textContent = "Crear organización";
        sync();
      }
    };
  };

  // --- Sign-in ---

  const start = async () => {
    const auth = deps.auth;
    if (!auth) return show("unavailable");
    show("loading");
    $("[data-sign-in]")?.addEventListener("click", () => void auth.signIn(want));
    $("[data-sign-out]")?.addEventListener("click", () => void auth.signOut());
    let problem: string | null = null;
    try {
      const back = await auth.callback(deps.url);
      if (back) remember(wantedOf(new URL(accountPath(back), deps.url).href));
    } catch {
      problem = SIGN_IN_FAILED;
      deps.replace(accountPath(want));
    }
    period = want.period ?? period;
    const signedIn = !problem && (await auth.signedIn());
    // Arriving from the app: the provider's own session, when the browser has one, signs the person in without a click.
    if (!problem && !signedIn && want.org) return auth.signIn(want);
    if (!signedIn) {
      const alert = $("[data-sign-in-error]");
      if (alert) {
        alert.textContent = problem ?? "";
        alert.hidden = !problem;
      }
      return show("signedOut");
    }
    client = siteClient(deps.api, auth, deps.fetch);
    const email = await auth.email().catch(() => null);
    const user = $("[data-user]");
    if (user) user.hidden = false;
    if (email) setText("[data-user-email]", email);
    await openAccount();
  };

  return start();
}
