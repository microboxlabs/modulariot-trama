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

/** Offers the installer once the server has published one; until then the page asks for beta access. */
async function download() {
  const box = document.querySelector<HTMLElement>("[data-download]");
  const label = box?.querySelector<HTMLElement>("[data-version]");
  if (!box || !label) return;
  const res = await fetch("/downloads/latest.json", { cache: "no-cache" }).catch(() => null);
  if (!res?.ok) return;
  const latest: unknown = await res.json().catch(() => null);
  const version = typeof latest === "object" && latest !== null && "version" in latest ? latest.version : null;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+/.test(version)) return;
  label.textContent = version;
  box.dataset.download = "ready";
}

clips(typeQuestion());
manifesto();
mesh();
pricing();
void download();
