// Behaviour of Trama's public site. The page is complete without it: this types the question,
// plays the recordings while they are on screen, turns the manifesto from night to day and
// switches the plans.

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
      if (shown < text.length) return void setTimeout(step, text[shown - 1] === " " ? 70 : 34);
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
    if (clip.hasAttribute("data-after-ask")) void asked.then(() => watch.observe(video));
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
    // Reading the width restarts the animations when the class comes back.
    void fit.offsetWidth;
    fit.classList.add("play");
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

const sizeText = (bytes: number) => (bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1).replace(".", ",")} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

const PURPOSE: [RegExp, string][] = [
  [/\.dmg$/, "Instalador"],
  [/\.tar\.gz$/, "Actualización automática"],
  [/\.sig$/, "Firma de la actualización"],
  [/^latest\.json$/, "Índice de la versión"],
];

function platformOf(): "macos" | "windows" | "linux" | "other" {
  const agent = navigator.userAgent;
  if (/Android|iPhone|iPad/.test(agent)) return "other";
  if (/Mac/.test(agent)) return "macos";
  if (/Win/.test(agent)) return "windows";
  return /Linux|X11/.test(agent) ? "linux" : "other";
}

const DETECTED: Record<ReturnType<typeof platformOf>, string> = {
  macos: "Detectamos macOS: este es tu instalador.",
  windows: "Detectamos Windows. La versión para Windows está en preparación; por ahora Trama se instala en macOS.",
  linux: "Detectamos Linux. No hay instalador para Linux; puedes compilar Trama desde el código.",
  other: "Trama se instala en un computador con macOS.",
};

async function copy(button: HTMLButtonElement, text: string) {
  const label = button.textContent;
  await navigator.clipboard.writeText(text).catch(() => {});
  button.textContent = "Copiado";
  setTimeout(() => (button.textContent = label), 1600);
}

/** The downloads page: the published version, its files with their SHA-256 and a link to share. */
async function downloads() {
  const box = document.querySelector<HTMLElement>("[data-dl]");
  if (!box) return;
  const set = (selector: string, text: string) => {
    const el = document.querySelector<HTMLElement>(selector);
    if (el) el.textContent = text;
  };
  const platform = platformOf();
  set("[data-dl-detected]", DETECTED[platform]);
  document.querySelector(`[data-platform="${platform}"]`)?.setAttribute("data-current", "");

  const res = await fetch("/downloads/latest.json", { cache: "no-cache" }).catch(() => null);
  if (!res?.ok) return;
  const latest = (await res.json().catch(() => null)) as { version?: unknown; pub_date?: unknown; notes?: unknown } | null;
  const version = typeof latest?.version === "string" && /^\d+\.\d+\.\d+/.test(latest.version) ? latest.version : null;
  if (!version) return;
  const base = `/downloads/${version}`;
  const date = typeof latest?.pub_date === "string" ? new Date(latest.pub_date) : null;
  set("[data-dl-version]", version);
  set("[data-dl-date]", date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString("es", { day: "numeric", month: "long", year: "numeric" }) : "");
  set("[data-state-macos]", `Versión ${version}`);
  box.dataset.dl = "ready";
  if (typeof latest?.notes === "string" && latest.notes.trim()) {
    set("[data-dl-notes]", latest.notes.trim());
    document.querySelector<HTMLElement>("[data-dl-notes-box]")?.removeAttribute("hidden");
  }

  const sums = await fetch(`${base}/SHA256SUMS.txt`).then((r) => (r.ok ? r.text() : "")).catch(() => "");
  const files = sums.split("\n").map((line) => /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim())).filter((m) => m !== null).map((m) => ({ sha: m[1], name: m[2] }));
  const rows = document.querySelector<HTMLElement>("[data-dl-rows]");
  if (!rows || files.length === 0) return;
  const dmg = files.find((f) => f.name.endsWith(".dmg"));
  for (const file of files) {
    const head = await fetch(`${base}/${file.name}`, { method: "HEAD" }).catch(() => null);
    const bytes = Number(head?.headers.get("content-length") ?? 0);
    const row = rows.appendChild(document.createElement("tr"));
    const link = Object.assign(document.createElement("a"), { className: "link", href: `${base}/${file.name}`, textContent: file.name });
    const sha = Object.assign(document.createElement("code"), { textContent: file.sha });
    const button = Object.assign(document.createElement("button"), { type: "button", className: "copy", textContent: "Copiar" });
    button.addEventListener("click", () => void copy(button, file.sha));
    const cells = [[link], [PURPOSE.find(([test]) => test.test(file.name))?.[1] ?? ""], [bytes ? sizeText(bytes) : ""], [sha, button]];
    for (const content of cells) row.appendChild(document.createElement("td")).append(...content);
    if (file === dmg && bytes) set("[data-dl-size]", sizeText(bytes));
  }
  document.querySelector<HTMLElement>("[data-dl-files]")?.removeAttribute("hidden");
  if (!dmg) return;
  document.querySelector<HTMLAnchorElement>("[data-dl-primary]")?.setAttribute("href", `${base}/${dmg.name}`);
  set("[data-dl-check]", `shasum -a 256 ~/Downloads/${dmg.name}`);

  const select = document.querySelector<HTMLSelectElement>("[data-linker-version]");
  const out = document.querySelector<HTMLElement>("[data-linker-url]");
  const copyLink = document.querySelector<HTMLButtonElement>("[data-copy-link]");
  if (!select || !out || !copyLink) return;
  select.append(new Option(`Solo la ${version}`, version));
  const url = () => new URL(select.value === "latest" ? "/downloads/Trama-latest.dmg" : `${base}/${dmg.name}`, location.origin).href;
  const show = () => (out.textContent = url());
  select.addEventListener("change", show);
  copyLink.addEventListener("click", () => void copy(copyLink, url()));
  show();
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
void downloads();
