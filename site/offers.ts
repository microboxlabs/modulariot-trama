// The plans of the site, written into index.html at build time from offers.json, a copy of the
// platform's catalog. Labels match the app's plan screens.

export type Limit = "sharedBoards" | "invitedReaders" | "members" | "minRefreshSeconds";
export type Feature = "platformConnection" | "teams" | "emailSupport" | "prioritySupport" | "earlyAccess" | "saml" | "invoice";

export interface Offer {
  code: string;
  name: string;
  monthlyPrice: number | null;
  annualPrice: number | null;
  limits: Record<Limit, number | null>;
  features: Partial<Record<Feature, boolean>>;
  purchasable: boolean;
}

export const CONTACT_URL = "https://modulariot.com/contacto?intent=cotizar";
const RECOMMENDED = "PRO";

const LIMITS: [Limit, string][] = [
  ["sharedBoards", "Pizarras compartidas"],
  ["invitedReaders", "Lectores invitados"],
  ["members", "Miembros"],
  ["minRefreshSeconds", "Actualización más frecuente"],
];

const FEATURES: [Feature, string][] = [
  ["platformConnection", "Conexión a ModularIoT"],
  ["teams", "Equipos"],
  ["emailSupport", "Soporte por correo"],
  ["prioritySupport", "Soporte prioritario"],
  ["earlyAccess", "Acceso anticipado"],
  ["saml", "Inicio de sesión SAML"],
  ["invoice", "Factura"],
];

const FOR: Record<string, (offer: Offer) => string> = {
  STARTER: () => "Para empezar por tu cuenta.",
  PRO: () => "Para trabajar con datos todos los días.",
  TEAM: (o) => (o.limits.members === null ? "Para un equipo." : `Para un equipo de hasta ${o.limits.members} personas.`),
};

const esc = (text: string) => text.replaceAll(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

export const clp = (amount: number) => `$${new Intl.NumberFormat("es-CL").format(amount)}`;

export function limitText(limit: Limit, allowed: number | null): string {
  if (allowed === null) return "Sin límite";
  if (limit === "minRefreshSeconds") return `cada ${allowed} s`;
  return limit === "members" ? String(allowed) : `hasta ${allowed}`;
}

export const featuresOf = (offer: Offer) => FEATURES.filter(([key]) => offer.features[key]).map(([, label]) => label);

/** What a year paid at once saves against twelve months, or 0. */
export const annualSaving = (offer: Offer) => (offer.monthlyPrice === null || offer.annualPrice === null ? 0 : Math.max(0, offer.monthlyPrice * 12 - offer.annualPrice));

/** The account page with the offer chosen; it asks to sign in first. */
export const accountLink = (code: string, period: "MONTHLY" | "ANNUAL") => `/account.html?offer=${encodeURIComponent(code)}&amp;period=${period}`;

const list = (items: string[]) => (items.length ? ['  <ul class="plan-features">', ...items.map((item) => `    <li>${item}</li>`), "  </ul>"].join("\n") : "");

function card(offer: Offer): string {
  const recommended = offer.code === RECOMMENDED;
  const saving = annualSaving(offer);
  const savingNote = saving > 0 ? `<small>Ahorras ${clp(saving)} al año</small>` : "";
  const tag = recommended ? ' <span class="plan-tag">Recomendado</span>' : "";
  return [
    recommended ? '<article class="plan" data-recommended>' : '<article class="plan">',
    `  <h3>${esc(offer.name)}${tag}</h3>`,
    `  <p class="plan-for">${esc(FOR[offer.code]?.(offer) ?? "")}</p>`,
    '  <p class="plan-price">',
    `    <span class="per-month"><b>${clp(offer.monthlyPrice ?? 0)}</b> /mes</span>`,
    `    <span class="per-year"><b>${clp(offer.annualPrice ?? 0)}</b> /año${savingNote}</span>`,
    "  </p>",
    '  <dl class="plan-limits">',
    ...LIMITS.map(([key, label]) => `    <div><dt>${label}</dt><dd>${limitText(key, offer.limits[key])}</dd></div>`),
    "  </dl>",
    list(featuresOf(offer)),
    `  <p class="plan-cta"><a class="${recommended ? "btn" : "btn btn-quiet"}" href="${accountLink(offer.code, "MONTHLY")}" data-plan-link="${esc(offer.code)}">Contratar ${esc(offer.name)}</a></p>`,
    "</article>",
  ]
    .filter(Boolean)
    .join("\n");
}

/** One card per offer sold online, in catalog order. */
export function planCards(offers: Offer[]): string {
  return offers
    .filter((o) => o.purchasable && o.monthlyPrice !== null && o.annualPrice !== null)
    .map(card)
    .join("\n");
}

/** The offer sold by contact: what it adds and where to ask for it. */
export function enterprisePanel(offers: Offer[]): string {
  const offer = offers.find((o) => !o.purchasable);
  if (!offer) return "";
  const unlimited = LIMITS.filter(([key]) => key !== "minRefreshSeconds" && offer.limits[key] === null).map(([, label]) => `${label} sin límite`);
  return [
    '<div class="enterprise">',
    "  <div>",
    `    <h3>${esc(offer.name)}</h3>`,
    '    <p class="plan-for">Para organizaciones que necesitan inicio de sesión propio, factura y uso sin límites. Se contrata conversando con nosotros.</p>',
    `    <a class="btn" href="${CONTACT_URL}">Hablemos</a>`,
    "  </div>",
    list([...unlimited, ...featuresOf(offer)]),
    "</div>",
  ].join("\n");
}
