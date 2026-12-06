// Behaviour of Trama's public site. The page is complete without it: this types the question,
// plays the recordings while they are on screen, turns the manifesto from night to day and
// switches the plans.

import { checkCommand, installersOf, offerFor, platformOf, publicNotes, SYSTEM_NAME, type Installer, type Platform } from "./downloads";

const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
const all = <T extends Element>(selector: string, root: ParentNode = document) => [...root.querySelectorAll<T>(selector)];

document.documentElement.classList.add("js");

/** Types the question once and resolves when it is written. */
function typeQuestion(): Promise<void> {
  const el = document.querySelector<HTMLElement>("[data-ask]");
  const text = el?.textContent ?? "";
  if (!el || still || !text) return Promise.resolve();
  // The hidden copy keeps the box at its final size and is what a screen reader reads.
  const ghost = Object.assign(document.createElement("span"), { className: "ask-ghost", textContent: text });
  const typed = Object.assign(document.createElement("span"), { className: "ask-typed typing", ariaHidden: "true" });
  el.replaceChildren(ghost, typed);
  return new Promise((done) => {
    let shown = 0;
    const step = () => {
      shown += 1;
      typed.textContent = text.slice(0, shown);
      if (shown < text.length) {
        setTimeout(step, text[shown - 1] === " " ? 70 : 34);
        return;
      }
      setTimeout(() => {
        typed.classList.remove("typing");
        done();
      }, 450);
    };
    setTimeout(step, 500);
  });
}

/** Recordings play while on screen; the button pauses one until it is pressed again. */
function clips(asked: Promise<void>) {
  const paused = new WeakSet<HTMLVideoElement>();
  const visible = new WeakSet<HTMLVideoElement>();
  // The opening recording starts as soon as its top edge shows; the others once a third is on screen.
  const share = (video: HTMLVideoElement) => (video.closest("[data-after-ask]") ? 0.1 : 0.35);
  const sync = (video: HTMLVideoElement) => {
    if (visible.has(video) && !paused.has(video) && !still) void video.play().catch(() => {});
    else video.pause();
  };
  const watch = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const video = entry.target as HTMLVideoElement;
        if (entry.intersectionRatio >= share(video)) visible.add(video);
        else visible.delete(video);
        sync(video);
      }
    },
    { threshold: [0.1, 0.35] },
  );
  for (const clip of all<HTMLElement>("[data-clip]")) {
    const video = clip.querySelector("video");
    const button = clip.querySelector<HTMLButtonElement>(".clip-toggle");
    if (!video || !button) continue;
    if (still) continue;
    video.controls = false;
    button.hidden = false;
    button.setAttribute("aria-pressed", "false");
    button.addEventListener("click", () => {
      const pause = !paused.has(video);
      if (pause) paused.add(video);
      else paused.delete(video);
      button.setAttribute("aria-pressed", String(pause));
      button.textContent = pause ? "Reproducir" : "Pausar";
      sync(video);
    });
    if ("afterAsk" in clip.dataset) void asked.then(() => watch.observe(video));
    else watch.observe(video);
  }
}

/** The third line of the manifesto turns the section from night to day, and back when scrolling up. */
function manifesto() {
  const turn = document.querySelector<HTMLElement>("[data-turn]");
  const section = turn?.closest<HTMLElement>(".manifesto");
  if (!turn || !section) return;
  new IntersectionObserver(([entry]) => section.classList.toggle("is-day", entry.isIntersecting || entry.boundingClientRect.top < 0), {
    rootMargin: "0px 0px -42% 0px",
  }).observe(turn);
}

/** Runs the mesh figure once when it comes on screen, and again from its button. */
function mesh() {
  const fit = document.querySelector<HTMLElement>("[data-fit]");
  const replay = fit?.querySelector<HTMLButtonElement>("[data-replay]");
  if (!fit || !replay || still) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const play = () => {
    clearTimeout(timer);
    fit.classList.remove("play");
    // The animations restart only if a frame is drawn without the class.
    requestAnimationFrame(() => requestAnimationFrame(() => fit.classList.add("play")));
    timer = setTimeout(() => fit.classList.remove("play"), 18_000);
  };
  replay.hidden = false;
  replay.addEventListener("click", play);
  const seen = new IntersectionObserver(
    ([entry]) => {
      if (!entry.isIntersecting) return;
      seen.disconnect();
      play();
    },
    { threshold: 0.6 },
  );
  seen.observe(fit.querySelector(".fit-figure") ?? fit);
}

function pricing() {
  const box = document.querySelector<HTMLElement>("[data-pricing]");
  if (!box) return;
  const periods = all<HTMLButtonElement>(".period button", box);
  for (const button of periods) {
    button.addEventListener("click", () => {
      box.dataset.period = button.dataset.period;
      for (const other of periods) other.setAttribute("aria-pressed", String(other === button));
      const period = button.dataset.period === "annual" ? "ANNUAL" : "MONTHLY";
      for (const link of all<HTMLAnchorElement>("[data-plan-link]", box)) link.href = `/account.html?offer=${encodeURIComponent(link.dataset.planLink ?? "")}&period=${period}`;
    });
  }
  const tabs = all<HTMLButtonElement>('[role="tab"]', box);
  const select = (tab: HTMLButtonElement, focus = false) => {
    for (const other of tabs) {
      const on = other === tab;
      other.setAttribute("aria-selected", String(on));
      other.tabIndex = on ? 0 : -1;
      const panel = document.getElementById(other.getAttribute("aria-controls") ?? "");
      if (panel) panel.hidden = !on;
    }
    box.dataset.tab = tab.id === "tab-enterprise" ? "enterprise" : "plans";
    if (focus) tab.focus();
  };
  const moves: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1 };
  for (const [i, tab] of tabs.entries()) {
    tab.addEventListener("click", () => select(tab));
    tab.addEventListener("keydown", (event) => {
      const move = moves[event.key];
      if (!move) return;
      event.preventDefault();
      select(tabs[(i + move + tabs.length) % tabs.length], true);
    });
  }
  if (tabs[0]) select(tabs[0]);
}

const PURPOSE: [RegExp, string][] = [
  [/\.sig$/, "Firma de la actualización"],
  [/\.dmg$/, "Instalador para macOS"],
  [/-setup\.exe$/, "Instalador para Windows"],
  [/\.msi$/, "Instalador para Windows administrado"],
  [/\.AppImage$/, "Linux, cualquier distribución"],
  [/\.deb$/, "Linux, Ubuntu y Debian"],
  [/\.rpm$/, "Linux, Fedora y openSUSE"],
  [/\.tar\.gz$/, "Actualización automática"],
  [/^latest\.json$/, "Índice de la versión"],
];

/** Shown before a version is published. */
const DETECTED: Record<Platform, string> = {
  macos: "Detectamos macOS: este es tu instalador.",
  windows: "Detectamos Windows. La versión para Windows está en preparación; por ahora Trama se instala en macOS.",
  linux: "Detectamos Linux. No hay instalador para Linux; puedes compilar Trama desde el código.",
  other: "Trama se instala en un computador con macOS.",
};

const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;
const SUM_LINE = /^([0-9a-f]{64})\s+\*?([0-9A-Za-z][0-9A-Za-z._+-]{0,127})$/;

interface Release {
  version: string;
  date: Date | null;
  notes: string;
}

interface ReleaseFile {
  name: string;
  sha: string;
}

const setText = (selector: string, text: string) => {
  const el = document.querySelector<HTMLElement>(selector);
  if (el) el.textContent = text;
};

async function copy(button: HTMLButtonElement, text: string) {
  const label = button.textContent;
  const copied = await navigator.clipboard?.writeText(text).then(
    () => true,
    () => false,
  );
  button.textContent = copied ? "Copiado" : "No se pudo copiar";
  setTimeout(() => (button.textContent = label), 1600);
}

/** The published version, or null when the server has none. */
async function release(): Promise<Release | null> {
  const res = await fetch("/downloads/latest.json", { cache: "no-cache" }).catch(() => null);
  if (!res?.ok) return null;
  const latest = (await res.json().catch(() => null)) as { version?: unknown; pub_date?: unknown; notes?: unknown } | null;
  const parts = typeof latest?.version === "string" ? VERSION.exec(latest.version) : null;
  if (!parts) return null;
  // Rebuilt from its three numbers: the version goes into the paths this page requests.
  const version = parts.slice(1).map(Number).join(".");
  const date = typeof latest?.pub_date === "string" ? new Date(latest.pub_date) : null;
  return { version, date: date && !Number.isNaN(date.getTime()) ? date : null, notes: typeof latest?.notes === "string" ? latest.notes.trim() : "" };
}

/** The files of a version from its SHA256SUMS.txt; names outside the server's file-name rule are left out. */
async function filesOf(version: string): Promise<ReleaseFile[]> {
  const sums = await fetch(`/downloads/${encodeURIComponent(version)}/SHA256SUMS.txt`).then((r) => (r.ok ? r.text() : "")).catch(() => "");
  return sums.split("\n").map((line) => SUM_LINE.exec(line.trim())).filter((m) => m !== null).map((m) => ({ sha: m[1], name: m[2] }));
}

const fileUrl = (version: string, name: string) => `/downloads/${encodeURIComponent(version)}/${encodeURIComponent(name)}`;

function fileRow(version: string, file: ReleaseFile): HTMLTableRowElement {
  const row = document.createElement("tr");
  const link = Object.assign(document.createElement("a"), { className: "link", textContent: file.name });
  link.setAttribute("href", fileUrl(version, file.name));
  const sha = Object.assign(document.createElement("code"), { textContent: file.sha });
  const button = Object.assign(document.createElement("button"), { type: "button", className: "copy", textContent: "Copiar" });
  button.addEventListener("click", () => void copy(button, file.sha));
  const purpose = PURPOSE.find(([test]) => test.test(file.name))?.[1] ?? "";
  for (const content of [[link], [purpose], [sha, button]]) row.appendChild(document.createElement("td")).append(...content);
  return row;
}

function linker(version: string, installer: Installer) {
  const select = document.querySelector<HTMLSelectElement>("[data-linker-version]");
  const out = document.querySelector<HTMLElement>("[data-linker-url]");
  const button = document.querySelector<HTMLButtonElement>("[data-copy-link]");
  if (!select || !out || !button) return;
  select.append(new Option(`Solo la ${version}`, version));
  const url = () => new URL(select.value === "latest" ? installer.alias : fileUrl(version, installer.name), location.origin).href;
  const show = () => (out.textContent = url());
  select.addEventListener("change", show);
  button.addEventListener("click", () => void copy(button, url()));
  show();
}

function link(version: string, installer: Installer, className: string, text = installer.label): HTMLAnchorElement {
  const a = Object.assign(document.createElement("a"), { className, textContent: text });
  a.setAttribute("href", fileUrl(version, installer.name));
  return a;
}

/** Main button for the visitor's system, its other packages next to it, and the other systems below. */
function showInstallers(version: string, platform: Platform, installers: Installer[]) {
  const { mine, others } = offerFor(platform, installers);
  const actions = document.querySelector<HTMLElement>("[data-dl-actions]");
  const [main, ...more] = mine.length > 0 ? mine : installers;
  if (!actions || !main) return;
  actions.replaceChildren(
    link(version, main, "btn", `Descargar para ${SYSTEM_NAME[main.system]}`),
    ...more.map((i) => link(version, i, "btn btn-quiet", i.label)),
  );
  const rest = mine.length > 0 ? others : installers.slice(1);
  const list = document.querySelector<HTMLElement>("[data-dl-others]");
  if (list && rest.length > 0) {
    const items = rest.map((i) => {
      const li = document.createElement("li");
      li.append(link(version, i, "link"));
      return li;
    });
    list.querySelector("ul")?.replaceChildren(...items);
    list.hidden = false;
  }
  setText("[data-dl-detected]", mine.length > 0 ? `Detectamos ${SYSTEM_NAME[main.system]}: este es tu instalador.` : "Elige el instalador de tu sistema.");
  if (installers.some((i) => i.system === "linux")) setText("[data-about-linux]", "Para distribuciones de 64 bits desde Ubuntu 22.04, Debian 12 o Fedora 36.");
  for (const system of ["macos", "windows", "linux"] as const) {
    const own = installers.filter((i) => i.system === system);
    if (own.length === 0) continue;
    setText(`[data-state-${system}]`, `Versión ${version}`);
    document.querySelector<HTMLElement>(`[data-install="${system}"]`)?.removeAttribute("hidden");
    document.querySelector<HTMLElement>(`[data-links-${system}]`)?.replaceChildren(...own.map((i) => link(version, i, "link", i.name)));
  }
  setText("[data-dl-check]", checkCommand(platform, main.name));
  linker(version, main);
}

/** The downloads page: the published version, its installers, their SHA-256 and a link to share. */
async function downloads() {
  const box = document.querySelector<HTMLElement>("[data-dl]");
  if (!box) return;
  const platform = platformOf(navigator.userAgent);
  setText("[data-dl-detected]", DETECTED[platform]);
  document.querySelector(`[data-platform="${platform}"]`)?.setAttribute("data-current", "");

  const found = await release();
  if (!found) return;
  const { version, date, notes } = found;
  setText("[data-dl-version]", version);
  setText("[data-dl-date]", date?.toLocaleDateString("es", { day: "numeric", month: "long", year: "numeric" }) ?? "");
  box.dataset.dl = "ready";
  const target = document.querySelector<HTMLElement>("[data-dl-notes]");
  if (notes && target) {
    const { default: MarkdownIt } = await import("markdown-it");
    target.innerHTML = new MarkdownIt({ html: false, linkify: true }).render(publicNotes(notes));
    for (const a of all<HTMLAnchorElement>("a", target)) a.rel = "noopener";
    document.querySelector<HTMLElement>("[data-dl-notes-box]")?.removeAttribute("hidden");
  }

  const files = await filesOf(version);
  const rows = document.querySelector<HTMLElement>("[data-dl-rows]");
  if (!rows || files.length === 0) return;
  rows.append(...files.map((file) => fileRow(version, file)));
  document.querySelector<HTMLElement>("[data-dl-files]")?.removeAttribute("hidden");
  showInstallers(version, platform, installersOf(files.map((f) => f.name)));
}

const BETA_ERRORS: Record<number, string> = {
  400: "Revisa el nombre y el correo.",
  429: "Demasiados intentos desde tu conexión. Prueba en una hora.",
};

/** Sends a beta request to the server, which stores it and answers by e-mail. */
function beta() {
  for (const form of all<HTMLFormElement>("[data-beta]")) {
    const status = form.querySelector<HTMLElement>(".beta-status");
    const button = form.querySelector<HTMLButtonElement>("button[type=submit]");
    if (!status || !button) continue;
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      const fields = Object.fromEntries([...new FormData(form)].map(([key, value]) => [key, typeof value === "string" ? value.trim() : ""]));
      button.disabled = true;
      status.textContent = "Enviando…";
      const res = await fetch("/api/beta-requests", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(fields) }).catch(() => null);
      if (res?.status === 202) {
        form.dataset.sent = "";
        status.textContent = `Recibimos tu solicitud. Te escribimos a ${fields.email}.`;
        return;
      }
      button.disabled = false;
      status.textContent = BETA_ERRORS[res?.status ?? 0] ?? "No pudimos enviar la solicitud. Escríbenos a contacto@microboxlabs.com.";
    });
  }
}

clips(typeQuestion());
manifesto();
mesh();
pricing();
beta();
await downloads();
