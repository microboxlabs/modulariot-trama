import { Activity, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { emptyBoard, isActiveBoard, isQueryNode, newId, PROJECT_SCOPED, timeoutOf, type BoardDoc, type BoardSummary } from "../board/document";
import { BoardStore } from "../board/store";
import { can, keyAction, type BoardMode } from "../board/access";
import { addRefs, describeRef, liveRefs, MAX_ATTACHED, type NodeRef, type RefInfo } from "../board/attach";
import { withoutRef, type DrawNode } from "./NodeAttachments";
import type { BoardView, PerfStats } from "../board/view";
import { AiApps, APPS, agentForApp, appInfo, createAppsBackend, unusable } from "../ai/apps";
import { ActivityLog } from "../mcp/activity";
import { AgentDispatcher, listenForAgents } from "../mcp/agent";
import { createProjects, listenForProjectFiles, projectAt, type Project, type ProjectsState } from "../projects/projects";
import { createStorage, isDesktop } from "../storage/storage";
import { fetchMapboxToken } from "../board/basemap/token";
import { lastRows, withLastRows } from "../export/exporter";
import { saveInProject } from "../export/save";
import { boardAssets, createAssets } from "../board/assets";
import { NameDialog } from "./NameDialog";
import { Modal } from "./Modal";
import { ProjectFolders } from "./ProjectFolders";
import { Session } from "../session/session";
import { SessionBar } from "./SessionBar";
import { SessionPanel } from "./SessionPanel";
import type { AppId } from "../ai/apps";
import { AgentElsewhere, AgentStatus } from "./AgentStatus";
import { PresenceHub, listenForPresence } from "../agent/presence";
import { Composer } from "./Composer";
import { Onboarding } from "./Onboarding";
import { BoardCanvas } from "./BoardCanvas";
import { BoardButton, BoardPreview, type BoardPreviewTarget } from "./BoardButton";
import { EXPIRED, useAuth, type Auth } from "../auth/useAuth";
import { platformApiBase } from "../platform/config";
import { platformClient } from "../platform/client";
import { collectUsage } from "../platform/collect";
import { lastPlan, planInForce, refreshFloor } from "../platform/limits";
import { useShareSync } from "./sharing/useShareSync";
import { islandsApi } from "../platform/islands";
import { createOrganization, listOrganizations } from "../platform/organization";
import { planApi, planName, readPlan, type Plan } from "../platform/plan";
import { platformOf, reportUsage, usageCounters } from "../platform/usage";
import { browserStorage } from "../sharing/organizations";
import { NameOrganization } from "./NameOrganization";
import { SignInScreen, VerifyEmail } from "./SignInScreen";
import { Splash } from "./Splash";
import { gateOf, HAD_SESSION, planMissing } from "./access";
import { accountOf, useEntry } from "./entry";
import { EntryScreen, Preparing } from "./EntryScreens";
import { geoTemplate, GEO_TEMPLATE_ID, withRefreshFloor } from "../platform/template";
import { Account } from "./Account";
import { Settings, type SettingsSection } from "./Settings";
import type { ConnectionTarget, NewConnectionTarget } from "./Connections";
import { ChoosePlan } from "./ChoosePlan";
import { RefreshFloor } from "./planContext";
import { trialText } from "./planText";
import { Spotlight } from "./Spotlight";
import { Shortcuts } from "./Shortcuts";
import { ExpandIcon, EyeIcon, FolderIcon, HomeIcon, PencilIcon, PlusIcon, SearchIcon, ShareIcon } from "./icons";
import { PaletteDialog } from "./PaletteField";
import { setProjectPalette } from "../board/kinds/color";
import { Sharing } from "../sharing/session";
import { ShareDialog } from "./sharing/ShareDialog";
import { ExportDialog, type ExportScope } from "./ExportDialog";
import { SharedExplorer, SharedSidebar } from "./sharing/SharedExplorer";
import { GateCard, SharedView } from "./sharing/SharedView";
import type { ListScope, Organization, ShareListItem } from "../sharing/contract";
import { FullscreenControl, useFullscreen } from "./Fullscreen";
import { LiveClient } from "../live/client";
import { createTransport } from "../live/transport";
import { PrepClient } from "../prep/client";
import { createRecipes } from "../recipes/backend";
import { canCreate, RecipesDialog } from "./recipes/RecipesDialog";
import { useRecipesDialog } from "./recipes/useRecipesDialog";
import { Miniatures } from "../prep/miniatures";
import { THEME_EVENT } from "../theme";
import { TableReaders } from "../prep/readers";
import { drawMiniatures } from "../export/miniature";
import { createPrepTransport } from "../prep/transport";
import { RunPill } from "./prep/RunPill";
import { openSheet } from "./prep/sheetState";
import { localServer } from "../dashboard/server";
import { emptyQuery, queryBody, resolveLegacy, valuesOf } from "../board/query";
import { kindOfConnection, operationsOf, rememberConnection, startConnection } from "./live/catalog";
import { RemapDialog } from "./live/RemapDialog";
import { ViewDialog } from "./live/ViewDialog";
import { ComponentPalette, type PaletteState } from "./live/ComponentPalette";
import { FILTER_ID, NOTE_ID, type PaletteEntry } from "./live/palette";
import { isFilterNode } from "../board/filter";
import { isAttachKey, isPaletteKey } from "./live/keys";
import { newView } from "../board/kinds/fit";
import type { Point } from "../board/geometry";
import { TramaMark } from "./Logo";
import { openExternal } from "./external";
import { ReleaseNotes } from "./ReleaseNotes";
import { UpdatePrompt } from "./Updates";
import { desktopBackend, Updater } from "../update/updater";
import { SEEN_VERSION, shouldShowAfterUpdate } from "../releases/notes";
import { connectionKind, setTelemetrySession, telemetry } from "../telemetry/telemetry";

const noSubscribe = () => () => {};
/** Rows a miniature reads from a query on the project data: the most one run returns. */
const PROJECT_ROWS = 500;
const updater = new Updater(desktopBackend());
let checkedAtStart = false;
const MAC = /Mac|iPhone|iPad/.test(navigator.platform);

function appClass(desktop: boolean) {
  if (!desktop) return "app";
  return MAC ? "app desktop mac" : "app desktop";
}
const SHORTCUT_MODE = MAC ? "⇧⌘E" : "Ctrl+Mayús+E";
const SHORTCUT_FULLSCREEN = MAC ? "⇧⌘F" : "Ctrl+Mayús+F";
const relative = new Intl.RelativeTimeFormat("es", { numeric: "auto" });

function ago(iso: string) {
  const s = (new Date(iso).getTime() - Date.now()) / 1000;
  if (Math.abs(s) < 60) return "recién";
  if (Math.abs(s) < 3600) return relative.format(Math.round(s / 60), "minute");
  if (Math.abs(s) < 86400) return relative.format(Math.round(s / 3600), "hour");
  return relative.format(Math.round(s / 86400), "day");
}

/** Loads the projects and shows the current one; switching remounts the workspace. */
type ShortcutTargets = { palette: () => void; undo: () => void; redo: () => void; view: BoardView | null };

function boardShortcut(e: KeyboardEvent, key: string, mod: boolean, t: ShortcutTargets): (() => void) | undefined {
  if (isPaletteKey(e)) return t.palette;
  if (!mod) return undefined;
  const zoomIn = () => t.view?.zoomBy(1.25);
  const commands: Record<string, () => void> = {
    z: e.shiftKey ? t.redo : t.undo,
    y: t.redo,
    "0": () => t.view?.fit(),
    "=": zoomIn,
    "+": zoomIn,
    "-": () => t.view?.zoomBy(0.8),
  };
  return commands[key];
}

const sessionExpired = () => <GateCard><p className="shared-muted">Tu sesión venció. Inicia sesión de nuevo desde la barra lateral.</p></GateCard>;

export function App() {
  const auth = useAuth();
  useEffect(() => setTelemetrySession({ token: auth.accessToken }), [auth.accessToken]);
  const [hadSession, setHadSession] = useState(() => readLocal(HAD_SESSION) === "1");
  const [started, setStarted] = useState(false);
  const signedIn = auth.state.status === "signedIn";
  useEffect(() => {
    if (!signedIn || hadSession) return;
    writeLocal(HAD_SESSION, "1");
    setHadSession(true);
  }, [signedIn, hadSession]);
  const platformApi = useMemo(() => platformApiBase(), []);
  const platform = useMemo(
    () => (platformApi ? platformClient(platformApi, { token: auth.accessToken, refresh: auth.refused, unverified: auth.markUnverified }) : null),
    [platformApi, auth.accessToken, auth.refused, auth.markUnverified],
  );
  const identity = auth.state.status === "signedIn" && !auth.state.offline ? auth.state.identity : null;
  const entry = useEntry({ client: platform, account: identity ? accountOf(auth.baseUrl, identity) : null, hint: identity?.organization ?? null });
  const api = useMemo(createProjects, []);
  const [collapsedFolders, setCollapsedFolders] = useState(() => new Set<string>());
  const setFolderExpanded = (id: string, expanded: boolean) => {
    setCollapsedFolders((previous) => {
      if (expanded === !previous.has(id)) return previous;
      const next = new Set(previous);
      if (expanded) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const [state, setState] = useState<(ProjectsState & { initialBoard?: string; initialNote?: string }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(
    (p: Promise<ProjectsState | null>, initialBoard?: string, initialNote?: string) =>
      p.then(
        (next) => {
          if (!next) return;
          setError(null);
          setState({ ...next, initialBoard, initialNote });
        },
        (e) => setError(e instanceof Error ? e.message : String(e)),
      ),
    [],
  );
  useEffect(() => void run(api.state()), [api, run]);
  const importProject = useCallback(async (source?: string) => {
    const next = await api.importBundle(source);
    if (next) {
      setError(null);
      setState(next);
    }
  }, [api]);
  const gate = gateOf(auth.state.status, auth.configured, hadSession, started, false, entry.state);
  if (gate === "loading") return <div className="app-loading" />;
  if (gate === "splash") return <Splash onStart={() => setStarted(true)} />;
  if (gate === "signIn") return <SignInScreen auth={auth} />;
  if (gate === "verifyEmail") return <VerifyEmail auth={auth} />;
  if (gate === "preparing") return <Preparing />;
  if (gate !== "app" && platform) return <EntryScreen gate={gate} entry={entry} client={platform} onSignOut={() => void auth.signOut()} />;
  if (!state) {
    return <div className="app-loading">{error ?? ""}</div>;
  }
  const createProject = async (name: string) => setState(await api.create(name));
  const removeProject = async (id: string) => setState(await api.remove(id));
  if (!state.current) {
    return <EmptyWorkspace projects={state.projects} desktop={api.desktop} error={error} onError={setError}
      collapsedFolders={collapsedFolders} setFolderExpanded={setFolderExpanded}
      onCreateProject={createProject} onAddFolder={() => void run(api.addFolder())}
      onRevealProject={api.reveal} onImportProject={importProject} onExportProject={api.exportBundle.bind(api)}
      onRemoveProject={removeProject} />;
  }
  return (
    <Workspace
      key={state.current.id}
      auth={auth}
      project={state.current}
      projects={state.projects}
      collapsedFolders={collapsedFolders}
      setFolderExpanded={setFolderExpanded}
      desktop={api.desktop}
      initialBoard={state.initialBoard}
      initialNote={state.initialNote}
      created={entry.created}
      onOpenProject={(id, board, note) => run(api.open(id), board, note)}
      onRevealProject={api.reveal}
      onCreateProject={createProject}
      onAddFolder={() => run(api.addFolder())}
      onImportProject={importProject}
      onExportProject={api.exportBundle.bind(api)}
      onRemoveProject={removeProject}
      onProjectPalette={(id, palette) => void run(api.setPalette(id, palette), state.initialBoard, state.initialNote)}
    />
  );
}

interface WorkspaceProps {
  auth: Auth;
  project: Project;
  projects: Project[];
  collapsedFolders: ReadonlySet<string>;
  setFolderExpanded: (id: string, expanded: boolean) => void;
  desktop: boolean;
  initialBoard?: string;
  initialNote?: string;
  /** An organisation created before the workspace opened. */
  created?: Organization | null;
  onOpenProject: (id: string, board?: string, note?: string) => void;
  onRevealProject: (id: string, board?: string) => Promise<void>;
  onCreateProject: (name: string) => Promise<void>;
  onAddFolder: () => void;
  onImportProject: (source?: string) => Promise<void>;
  onExportProject: (project: Project) => Promise<boolean>;
  onRemoveProject: (id: string) => Promise<void>;
  onProjectPalette: (id: string, palette: string | null) => void;
}

function EmptyWorkspace({
  projects, desktop, collapsedFolders, setFolderExpanded, onCreateProject, onAddFolder, onImportProject,
  onRevealProject, onExportProject, onRemoveProject, error, onError,
}: Readonly<Omit<WorkspaceProps, "auth" | "project" | "initialBoard" | "initialNote" | "onOpenProject" | "onProjectPalette"> & {
  error: string | null;
  onError: (message: string) => void;
}>) {
  const [creating, setCreating] = useState(false);
  const fail = useCallback((e: unknown) => onError(e instanceof Error ? e.message : String(e)), [onError]);
  useEffect(() => {
    if (!desktop) return;
    const subscription = listenForProjectFiles(onImportProject, fail).catch(fail);
    return () => { void subscription.then((unlisten) => unlisten?.()); };
  }, [desktop, onImportProject, fail]);
  return (
    <div className={appClass(desktop)}>
      <header className="window-bar" data-tauri-drag-region />
      <aside className="side">
        <nav className="list">
          <div className="boards-heading">
            <h3 className="sidebar-section-title"><FolderIcon />Pizarras</h3>
            <button type="button" className="icon" title="Crear carpeta" aria-label="Crear carpeta"
              onClick={() => setCreating(true)}><PlusIcon /></button>
          </div>
          <ProjectFolders projects={projects} desktop={desktop}
            collapsedFolders={collapsedFolders} setFolderExpanded={setFolderExpanded}
            renderBoards={() => <div className="none">No se pudo leer la carpeta</div>}
            onReveal={(folder) => void onRevealProject(folder.id).catch(fail)}
            onExport={(folder) => void onExportProject(folder).catch(fail)}
            onRemove={async (folder) => { await onRemoveProject(folder.id); return true; }} />
        </nav>
      </aside>
      <main className="stage project-empty">
        <TramaMark size={42} />
        <h2>Abre una carpeta para empezar</h2>
        <div className="project-empty-actions">
          <button type="button" className="signin" onClick={onAddFolder}>Abrir carpeta existente</button>
          <button type="button" className="secondary small" onClick={() => setCreating(true)}>Crear carpeta</button>
          <button type="button" className="secondary small" onClick={() => void onImportProject().catch(fail)}>Importar proyecto…</button>
        </div>
        {error && <p role="alert">{error}</p>}
      </main>
      {creating && <NameDialog kind="carpeta" onSubmit={onCreateProject} onClose={() => setCreating(false)} />}
    </div>
  );
}

const LAST_SESSION = "trama:last-session:";
const PEEKED = "trama:session-peeked";
const BOARD_FAVORITES = "trama:board-favorites";

function readLocal(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // a remembered convenience
  }
}

/** The id of an app Trama knows, taken from its own list; anything else, such as a tampered stored value, is null. */
function knownApp(value: string | null): AppId | null {
  return APPS.find((a) => a.id === value)?.id ?? null;
}

function Workspace({
  auth, project, projects, collapsedFolders, setFolderExpanded, initialBoard, initialNote, created,
  desktop: projectsDesktop, onOpenProject, onRevealProject, onCreateProject, onAddFolder, onImportProject, onExportProject, onRemoveProject, onProjectPalette,
}: Readonly<WorkspaceProps>) {
  const storage = useMemo(() => createStorage(project.id), [project.id]);
  const assets = useMemo(() => createAssets(project.id, isDesktop()), [project.id]);
  const session = useMemo(() => new Session(project.id), [project.id]);
  const [panel, setPanel] = useState(false);
  const [newSession, setNewSession] = useState<AppId | null>(null);
  const [lastApp, setLastApp] = useState<AppId | null>(() => knownApp(readLocal(LAST_SESSION + project.id)));
  const sessionState = useSyncExternalStore(session.subscribe, session.get);
  useEffect(() => {
    void session.listen();
    return () => {
      if (session.running()) void session.stop().catch(() => {});
      session.dispose();
    };
  }, [session]);
  useEffect(() => {
    if (sessionState.status === "waiting" && sessionState.reason === "permission") setPanel(true);
  }, [sessionState]);
  const sessionStarted = useCallback(
    (picked: AppId) => {
      const app = knownApp(picked);
      if (!app) return;
      writeLocal(LAST_SESSION + project.id, app);
      setLastApp(app);
      if (!readLocal(PEEKED)) {
        writeLocal(PEEKED, "1");
        setPanel(true);
      }
    },
    [project.id],
  );
  const startSession = useCallback(
    async (app: AppId, mode: "new" | "continue") => {
      await session.start(app, null, mode);
      sessionStarted(app);
      setPanel(true);
    },
    [session, sessionStarted],
  );
  const reportSessionError = (e: unknown) => setToast(e instanceof Error ? e.message : String(e));
  const desktop = useMemo(isDesktop, []);
  const prep = useMemo(() => PrepClient.create(createPrepTransport(desktop), project.id), [desktop, project.id]);
  const recipes = useMemo(() => createRecipes(project.id), [project.id]);
  const recipesDialog = useRecipesDialog();
  useEffect(() => () => prep.dispose(), [prep]);
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [boardPreview, setBoardPreview] = useState<BoardPreviewTarget | null>(null);
  const [favorites, setFavorites] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(readLocal(BOARD_FAVORITES) ?? "[]");
      return Array.isArray(saved) ? saved.filter((key): key is string => typeof key === "string") : [];
    } catch {
      return [];
    }
  });
  useEffect(() => writeLocal(BOARD_FAVORITES, JSON.stringify(favorites)), [favorites]);
  const [recentsExpanded, setRecentsExpanded] = useState(true);
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [recentOrder, setRecentOrder] = useState<string[] | null>(null);
  const historyKey = "trama:board-history:" + project.id;
  const [history, setHistory] = useState<{ recent: string[]; seen: Record<string, string> } | null>(() => {
    try {
      const saved = JSON.parse(readLocal(historyKey) ?? "null");
      return Array.isArray(saved?.recent) && saved.seen && typeof saved.seen === "object" ? saved : null;
    } catch {
      return null;
    }
  });
  const [store, setStore] = useState<BoardStore | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const planGate = useRef({ open: false, required: false });
  const [noteTarget, setNoteTarget] = useState(initialBoard && initialNote ? { board: initialBoard, note: initialNote } : null);
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (planGate.current.open) return;
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "k") return;
      if (document.querySelector('[aria-modal="true"]') && !searching) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) setSearching(!searching);
    };
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  }, [searching]);
  const [otherBoards, setOtherBoards] = useState<Record<string, BoardSummary[] | null>>({});
  useEffect(() => {
    let request = 0;
    const load = async () => {
      const version = ++request;
      const entries = await Promise.all(projects.filter((p) => p.id !== project.id).map(async (p) => {
        const list = await createStorage(p.id).list().catch(() => null);
        return [p.id, list] as const;
      }));
      if (version === request) setOtherBoards(Object.fromEntries(entries));
    };
    void load();
    window.addEventListener("focus", load);
    return () => {
      request++;
      window.removeEventListener("focus", load);
    };
  }, [projects, project.id]);
  const [sidebarOpen, setSidebarOpen] = useState(() => readLocal("trama:sidebar") !== "closed");
  const [peeking, setPeeking] = useState(false);
  const expanded = sidebarOpen || peeking;
  const sidebar = useRef<HTMLElement>(null);
  const [atFullWidth, setAtFullWidth] = useState(expanded);
  const showLabels = expanded && atFullWidth;
  useLayoutEffect(() => {
    const slide = sidebar.current?.getAnimations().find((a) => "transitionProperty" in a && a.transitionProperty === "width");
    if (!expanded || !slide) {
      setAtFullWidth(expanded);
      return;
    }
    let current = true;
    const finish = () => { if (current) setAtFullWidth(true); };
    slide.finished.then(finish, finish);
    return () => { current = false; };
  }, [expanded]);

  const changeSidebar = (open: boolean) => {
    setPeeking(false);
    setSidebarOpen(open);
    writeLocal("trama:sidebar", open ? "open" : "closed");
    if (!open) setBoardPreview(null);
  };
  const [naming, setNaming] = useState<"carpeta" | "proyecto" | null>(null);
  const [zoom, setZoom] = useState(100);
  const [stats, setStats] = useState<PerfStats | null>(null);
  const [saved, setSaved] = useState(true);
  const viewRef = useRef<BoardView | null>(null);
  const flushRef = useRef<() => Promise<boolean>>(() => Promise.resolve(true));
  const discardRef = useRef<() => void>(() => {});
  const deletingBoards = useRef(new Set<string>());
  const platformApi = useMemo(() => platformApiBase(), []);
  const platform = useMemo(
    () => (platformApi ? platformClient(platformApi, { token: auth.accessToken, refresh: auth.refused, unverified: auth.markUnverified }) : null),
    [platformApi, auth.accessToken, auth.refused, auth.markUnverified],
  );
  const sharing = useMemo(
    () => Sharing.fromEnv(auth.accessToken, { organizations: platform ? () => listOrganizations(platform) : undefined, renew: auth.refused, unverified: auth.markUnverified }),
    [auth.accessToken, auth.refused, auth.markUnverified, platform],
  );
  useEffect(() => {
    setTelemetrySession({ organization: () => sharing.organization() });
    sharing.beforeSwitch = () => void telemetry.flush();
  }, [sharing]);
  const signedIn = auth.state.status === "signedIn" ? auth.state.identity : null;
  const account = signedIn ? accountOf(auth.baseUrl, signedIn) : null;
  const organizationHint = signedIn?.organization ?? null;
  useEffect(() => {
    if (auth.state.status === "loading" || auth.state.status === "pending") return;
    sharing.organizations.setAccount(account, organizationHint);
    if (created && sharing.organizations.active() === created.slug) sharing.organizations.include(created);
    void sharing.load();
  }, [sharing, auth.state.status, account, organizationHint, created]);
  useEffect(() => {
    const onFocus = () => void sharing.syncOrganizations();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [sharing]);
  const organizations = useSyncExternalStore(sharing.organizations.subscribe, sharing.organizations.get);
  const activeOrganization = signedIn ? organizations.active : null;
  const planContext = useMemo(() => ({ account, organization: activeOrganization }), [account, activeOrganization]);
  const currentPlanContext = useRef<typeof planContext | null>(planContext);
  useLayoutEffect(() => {
    currentPlanContext.current = planContext;
    return () => { currentPlanContext.current = null; };
  }, [planContext]);
  const [loadedPlan, setLoadedPlan] = useState<{ context: typeof planContext; plan: Plan | null; stale: boolean } | null>(null);
  const planState = loadedPlan?.context === planContext ? loadedPlan : { plan: null, stale: false };
  const plan = planState.plan;
  const planRef = useRef(plan);
  planRef.current = plan;
  const planRequest = useRef(0);
  const [pickerSwitching, setPickerSwitching] = useState(false);
  const refreshPlan = useCallback(async () => {
    if (!platform || !planContext.account || !planContext.organization) return;
    const request = ++planRequest.current;
    const plan = await readPlan(platform, planContext.organization);
    if (currentPlanContext.current !== planContext || request !== planRequest.current) return;
    setLoadedPlan({ context: planContext, ...planInForce(browserStorage, planContext.organization, plan) });
    setPickerSwitching(false);
  }, [platform, planContext]);
  useEffect(() => {
    if (!platform || !planContext.account || !planContext.organization) {
      setLoadedPlan(null);
      setPickerSwitching(false);
      return;
    }
    setLoadedPlan({ context: planContext, plan: lastPlan(browserStorage, planContext.organization), stale: true });
    void refreshPlan();
    window.addEventListener("focus", refreshPlan);
    return () => {
      planRequest.current++;
      window.removeEventListener("focus", refreshPlan);
    };
  }, [platform, planContext, refreshPlan]);
  const validUntil = plan?.validUntil;
  useEffect(() => {
    const expires = validUntil ? Date.parse(validUntil) : Number.NaN;
    if (Number.isNaN(expires) || expires <= Date.now()) return;
    let timer: number;
    const schedule = () => {
      const remaining = expires - Date.now();
      if (remaining <= 0) void refreshPlan();
      else timer = window.setTimeout(schedule, Math.min(remaining, 2_147_483_647));
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [validUntil, refreshPlan]);
  const plans = useMemo(() => (platform && activeOrganization ? planApi(platform, activeOrganization) : null), [platform, activeOrganization]);
  const islands = useMemo(() => (platform && activeOrganization ? islandsApi(platform, activeOrganization) : null), [platform, activeOrganization]);
  const choosingPlan = gateOf(auth.state.status, auth.configured, true, true, !!plans && planMissing(planState)) === "choosePlan" || pickerSwitching;
  const planPickerOpen = !!plans && choosingPlan;
  planGate.current = { open: planPickerOpen, required: planPickerOpen };
  const choosePlanNow = useCallback((next: Plan) => {
    if (currentPlanContext.current !== planContext || !planContext.organization) return;
    planRequest.current++;
    setLoadedPlan({ context: planContext, ...planInForce(browserStorage, planContext.organization, next) });
    setPickerSwitching(false);
  }, [planContext]);
  const [organizationLater, setOrganizationLater] = useState(false);
  const needsOrganization = !!platform && !!account && !organizationLater && sharing.organizations.fetched() && organizations.list.length === 0;
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  useEffect(() => {
    if (!platform || !account || !activeOrganization) return;
    const id = window.setTimeout(() => {
      void reportUsage({
        store: browserStorage,
        client: platform,
        organization: activeOrganization,
        user: account,
        appVersion: __APP_VERSION__,
        platform: platformOf(navigator.userAgent),
        collect: (since) => collectUsage(projectsRef.current, sharing, () => prep.usage(), since),
      });
    }, 15_000);
    return () => clearTimeout(id);
  }, [platform, account, activeOrganization, sharing, prep]);
  const shareButton = useRef<HTMLButtonElement>(null);
  const [sharingOpen, setSharingOpen] = useState(false);
  const [exporting, setExporting] = useState<ExportScope | null>(null);
  const sharingState = useSyncExternalStore(sharing.subscribe, sharing.get);

  const [sharedPane, setSharedPane] = useState<{ kind: "list"; scope: ListScope } | { kind: "board"; item: ShareListItem; from: ListScope } | null>(null);
  const apps = useMemo(() => new AiApps(createAppsBackend()), []);
  useEffect(() => {
    apps.setLoginRunner(async (id) => {
      await session.start(id, null, "login");
      setPanel(true);
    });
    return () => apps.setLoginRunner(null);
  }, [apps, session]);
  useEffect(() => void apps.detect(), [apps]);
  const appsSnap = useSyncExternalStore(apps.subscribe, apps.get);
  const activeApp = useMemo(() => apps.activeApp(), [apps, appsSnap]);
  const activeReady = !!activeApp && !unusable(apps.status(activeApp));
  const aiLabel = activeApp ? `${appInfo(activeApp).name} · ${activeReady ? "conectada" : "sin conectar"}` : null;
  const anyConnected = useMemo(() => apps.connectedApps().length > 0, [apps, appsSnap]);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState("");
  const [onboarding, setOnboarding] = useState<"auto" | "open" | "closed">("auto");
  const showOnboarding =
    onboarding === "open" || (onboarding === "auto" && !!appsSnap.status && !appsSnap.withoutAi && !anyConnected);
  useEffect(() => {
    if (onboarding === "auto" && showOnboarding) setOnboarding("open");
  }, [onboarding, showOnboarding]);
  const [settings, setSettings] = useState<SettingsSection | null>(null);
  const [shortcuts, setShortcuts] = useState(false);
  const [releaseNotes, setReleaseNotes] = useState(false);
  useEffect(() => {
    if (shouldShowAfterUpdate(__APP_VERSION__, readLocal(SEEN_VERSION))) setReleaseNotes(true);
    writeLocal(SEEN_VERSION, __APP_VERSION__);
    if (checkedAtStart || import.meta.env.DEV) return;
    checkedAtStart = true;
    const timer = window.setTimeout(() => void updater.check(false), 5000);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!isDesktop()) return;
    let unlisten: (() => void) | undefined;
    let gone = false;
    void import("@tauri-apps/api/event").then(({ listen }) => listen<string>("app-menu", (e) => {
      if (e.payload === "release-notes") setReleaseNotes(true);
      else if (e.payload === "check-updates") void updater.check(true);
    })).then((u) => {
      if (gone) u();
      else unlisten = u;
    });
    return () => {
      gone = true;
      unlisten?.();
    };
  }, []);
  const [toast, setToast] = useState<string | null>(null);
  const storeRef = useRef<BoardStore | null>(null);
  const celebrateNext = useRef(false);
  const activity = useMemo(() => new ActivityLog(), []);
  const presence = useMemo(() => new PresenceHub(() => storeRef.current?.get() ?? null), []);
  useEffect(() => () => presence.dispose(), [presence]);
  const [following, setFollowing] = useState(true);
  const [mode, setMode] = useState<BoardMode>("edit");
  const [fullscreen, setFullscreen] = useFullscreen();
  const viewing = mode === "view";
  const toggleMode = useCallback(() => setMode((m) => (m === "view" ? "edit" : "view")), []);
  useEffect(() => {
    if (!viewing) return;
    setPalette(null);
    setViewDialog(null);
    setRemapping(false);
  }, [viewing]);

  const doc = useSyncExternalStore(store?.subscribe ?? noSubscribe, () => store?.get() ?? null);
  useEffect(() => setSharedPane(null), [doc?.id]);
  const [attached, setAttached] = useState<NodeRef[]>([]);
  const attachedRef = useRef(attached);
  attachedRef.current = attached;
  const [sentNodes, setSentNodes] = useState<RefInfo[]>([]);
  useEffect(() => setAttached([]), [doc?.id]);
  useEffect(() => {
    if (doc) setAttached((cur) => {
      const next = liveRefs(doc, cur);
      return next.length === cur.length ? cur : next;
    });
  }, [doc]);
  const attachedNodes = useMemo(() => (doc ? attached.map((ref) => ({ ref, info: describeRef(doc, ref) })) : []), [doc, attached]);
  const attach = useCallback((refs: NodeRef[]) => {
    const r = addRefs(attachedRef.current, refs);
    attachedRef.current = r.list;
    setAttached(r.list);
    if (r.dropped) setToast(`Puedes adjuntar hasta ${MAX_ATTACHED} nodos por mensaje.`);
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".composer-field")?.focus());
  }, []);
  const openConnections = useCallback(() => setSettings("conexiones"), []);
  const [connectionTarget, setConnectionTarget] = useState<ConnectionTarget | NewConnectionTarget | null>(null);
  const openConnection = useCallback((id: string, focus: ConnectionTarget["focus"]) => {
    setConnectionTarget((t) => ({ id, focus, seq: (t?.seq ?? 0) + 1 }));
    setSettings("conexiones");
  }, []);
  const suspendRecipes = recipesDialog.suspend;
  const newConnectionForRecipe = useCallback((type: string) => {
    suspendRecipes();
    if (canCreate(type)) setConnectionTarget((t) => ({ type, seq: (t?.seq ?? 0) + 1 }));
    setSettings("conexiones");
  }, [suspendRecipes]);
  const drawNode = useCallback<DrawNode>((ctx, id, w, h, dpr) => viewRef.current?.drawThumb(ctx, id, w, h, dpr) ?? false, []);
  const focusNode = useCallback((id: string) => {
    viewRef.current?.select(id);
    viewRef.current?.flyToNodes([id]);
  }, []);
  const visibleBoard = doc?.id;
  const live = useMemo(
    () => LiveClient.create(createTransport(desktop), () => localServer().listConnections(), { project: project.id, ...(desktop ? { onRows: (type: string) => telemetry.firstRows(connectionKind(type)) } : {}) }),
    [desktop, project.id],
  );
  useEffect(() => () => live.dispose(), [live]);
  const accessToken = auth.accessToken;
  useEffect(() => {
    if (!platformApi || auth.state.status === "loading" || auth.state.status === "pending") return;
    const active = organizations.active;
    const session = {
      apiBase: platformApi,
      token: auth.state.status === "signedIn" ? accessToken() : null,
      organization: active,
      organizationName: sharing.organizations.nameOf(active),
      expired: auth.state.status === "signedOut" && auth.state.note === EXPIRED,
    };
    localServer().setPlatformSession(session).then(() => live.reloadConnections(), (e: unknown) => console.error("platform session", e));
  }, [platformApi, accessToken, auth.state, organizations, sharing, live]);
  useEffect(() => live.setDoc(doc), [live, doc]);
  useEffect(() => prep.setDoc(doc), [prep, doc]);
  useEffect(() => prep.setBoards(boards.map((b) => b.id)), [prep, boards]);
  const tableReaders = useMemo(() => new TableReaders((id) => storage.load(id)), [storage]);
  useEffect(() => void tableReaders.sync(boards), [tableReaders, boards]);
  const miniatures = useMemo(
    () =>
      new Miniatures({
        readers: tableReaders,
        tables: () => prep.tables(),
        read: (q) => live.read(q),
        runProject: (q) => localServer().runQuery(PROJECT_SCOPED, queryBody(q), valuesOf(q), PROJECT_ROWS, { timeoutSeconds: timeoutOf(q) }),
        draw: (board, rows, sizes) => drawMiniatures(board, rows, sizes, assets),
        theme: () => document.documentElement.dataset.theme ?? "day",
      }),
    [tableReaders, prep, live, assets],
  );
  useEffect(() => {
    const tables = () => void miniatures.loadTables().catch((e: unknown) => console.error("prep tables", e));
    const theme = () => miniatures.themeChanged();
    tables();
    const off = prep.onRunDone((board) => void miniatures.published(board).catch((e: unknown) => console.error("prep tables", e)));
    window.addEventListener("focus", tables);
    window.addEventListener(THEME_EVENT, theme);
    return () => {
      off();
      window.removeEventListener("focus", tables);
      window.removeEventListener(THEME_EVENT, theme);
      miniatures.dispose();
    };
  }, [miniatures, prep]);
  const planUsage = useCallback(async () => {
    const { boards, extras, viewKinds } = await collectUsage(projectsRef.current, sharing, () => prep.usage(), null);
    return usageCounters(boards, extras, viewKinds);
  }, [sharing, prep]);
  const planScreen = useMemo(
    () => ({ plan, stale: planState.stale, organization: activeOrganization, usage: planUsage, api: plans }),
    [plan, planState.stale, activeOrganization, planUsage, plans],
  );
  const floor = useMemo(() => ({ seconds: refreshFloor(plan), plan: planName(plan) }), [plan]);
  useShareSync(sharing, doc, live, floor.seconds);
  const [viewDialog, setViewDialog] = useState<string | null>(null);
  const [remapping, setRemapping] = useState(false);
  const migrate = useCallback(
    (board: BoardDoc) =>
      resolveLegacy(board, {
        connections: async () => (await localServer().listConnections()).map((c) => ({ id: c.id, kind: kindOfConnection(c) })),
        operations: (id) => operationsOf(localServer(), id),
      }),
    [],
  );
  const [palette, setPalette] = useState<PaletteState | null>(null);
  /** A query node on the first usable connection, alone or with a view of `kind`, at `at` or the centre. */
  const newLive = useCallback(async (kind: string | null, at?: Point) => {
    const view = viewRef.current;
    if (!view) return;
    await live.reloadConnections();
    const start = startConnection(live.connections);
    if (!start) {
      setToast("Primero crea una conexión en Ajustes › Conexiones.");
      setSettings("conexiones");
      return;
    }
    rememberConnection(start.id, live.connections);
    const query = emptyQuery(start.id, kindOfConnection(start)!);
    query.refresh.everySeconds = Math.max(query.refresh.everySeconds, refreshFloor(planRef.current));
    if (kind) view.addQueryWithView(newId("q"), query, { kind, spec: {} }, at);
    else view.addQuery(newId("q"), query, at);
    requestAnimationFrame(() => document.querySelector<HTMLElement>(".qnode.open [data-query-text]")?.focus());
  }, [live]);
  const placeComponent = useCallback((request: PaletteState, entry: PaletteEntry) => {
    const view = viewRef.current;
    setPalette(null);
    if (!view) return;
    if (entry.id === NOTE_ID) {
      view.addNoteAt(request.at ?? view.center());
      return;
    }
    if (entry.prep) {
      view.addPrep(entry.prep, request.at ?? view.center());
      return;
    }
    if (entry.id === GEO_TEMPLATE_ID) {
      const template = (x: number, y: number, z: number) => withRefreshFloor(geoTemplate(x, y, z), refreshFloor(planRef.current));
      view.addTemplate(template, request.at);
      void live.reloadConnections();
      return;
    }
    const source = request.queryNodeId ?? (request.at ? null : view.selectedQueryNode());
    if (entry.id === FILTER_ID) {
      view.addFilter(request.at ?? view.center(), source);
      return;
    }
    const node = source && entry.view ? storeRef.current?.get().nodes[source] : undefined;
    if (node && (isQueryNode(node) || isFilterNode(node))) view.addView(node.id, newView(entry.id, view.feedState(node.id)?.reading));
    else newLive(entry.view ? entry.id : null, request.at).catch((e: unknown) => console.error("palette", e));
  }, [live, newLive]);
  useEffect(() => {
    if (!boards.length) return;
    setHistory((previous) => {
      const seen = previous?.seen ?? Object.fromEntries(boards.map((b) => [b.id, b.updatedAt]));
      const recent = previous?.recent ?? [];
      const visible = boards.find((b) => b.id === visibleBoard && isActiveBoard(b));
      if (!visible) return previous ?? { seen, recent };
      if (previous && recent[0] === visible.id && seen[visible.id] === visible.updatedAt) return previous;
      return {
        seen: { ...seen, [visible.id]: visible.updatedAt },
        recent: [visible.id, ...recent.filter((id) => id !== visible.id)].slice(0, 20),
      };
    });
  }, [boards, visibleBoard]);
  useEffect(() => {
    if (history) writeLocal(historyKey, JSON.stringify(history));
  }, [history, historyKey]);
  const changed = new Set(boards.filter(isActiveBoard).filter((b) => history && history.seen[b.id] !== b.updatedAt).map((b) => b.id));
  const [title, setTitle] = useState("");
  useEffect(() => setTitle(doc?.title ?? ""), [doc?.title]);

  const fail = useCallback((e: unknown) => setError(e instanceof Error ? e.message : String(e)), []);
  const importProject = useCallback(async (source?: string) => {
    try {
      if (await flushRef.current()) await onImportProject(source);
    } catch (error) {
      fail(error);
    }
  }, [fail, onImportProject]);
  const exportProject = async (folder: Project) => {
    try {
      if ((folder.id !== project.id || await flushRef.current()) && await onExportProject(folder)) {
        setToast("Proyecto exportado");
      }
    } catch (error) {
      fail(error);
    }
  };
  useEffect(() => {
    if (!projectsDesktop) return;
    const subscription = listenForProjectFiles(importProject, fail).catch(fail);
    return () => { void subscription.then((unlisten) => unlisten?.()); };
  }, [projectsDesktop, importProject, fail]);
  const refreshVersion = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++refreshVersion.current;
    const list = await storage.list();
    if (version === refreshVersion.current) setBoards(list);
    return list;
  }, [storage]);
  const refreshFolder = useCallback(async (folder: Project) => {
    if (folder.id === project.id) return refresh();
    const list = await createStorage(folder.id).list();
    setOtherBoards((previous) => ({ ...previous, [folder.id]: list }));
    return list;
  }, [project.id, refresh]);

  useEffect(() => {
    const reload = () => void refresh().catch(fail);
    const onStorage = (event: StorageEvent) => {
      if (event.key?.startsWith("trama:board:")) reload();
    };
    window.addEventListener("focus", reload);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("focus", reload);
      window.removeEventListener("storage", onStorage);
    };
  }, [refresh]);

  const show = useCallback((next: BoardStore) => {
    storeRef.current = next;
    setStore(next);
    setSaved(true);
    return next;
  }, []);

  const openBoard = useCallback(
    async (id: string) => {
      if (storeRef.current?.get().id === id) return storeRef.current;
      if (deletingBoards.current.has(id)) throw new Error("La pizarra se está eliminando.");
      await flushRef.current();
      const loaded = await storage.load(id);
      const board = await migrate(loaded);
      if (board !== loaded) await storage.save(board);
      assets.files.prune(board.id, boardAssets(board)).catch(() => {});
      return show(new BoardStore(board));
    },
    [storage, show, migrate, assets],
  );

  const showNew = useCallback(
    async (board: BoardDoc) => {
      await flushRef.current();
      await storage.save(board);
      show(new BoardStore(board));
      await refresh();
      return storeRef.current!;
    },
    [storage, show, refresh],
  );

  const open = useCallback((id: string) => openBoard(id).then(() => {}, fail), [openBoard]);
  const create = useCallback(() => showNew(emptyBoard()).then(() => {}, fail), [showNew]);

  const refreshAfterDeletion = useCallback(async (wasOpen: boolean) => {
    const list = await refresh();
    if (!wasOpen || storeRef.current) return;
    const next = list.find(isActiveBoard);
    if (next) await openBoard(next.id);
    else await showNew(emptyBoard());
  }, [refresh, openBoard, showNew]);

  const removeBoard = useCallback(async (id: string, verify?: (stored: BoardDoc | null) => void) => {
    if (deletingBoards.current.has(id)) throw new Error("La pizarra ya se está eliminando.");
    const current = storeRef.current;
    const isOpen = current?.get().id === id;
    const resumeSave = isOpen ? flushRef.current : undefined;
    const discardSave = isOpen ? discardRef.current : undefined;
    const resumeEdits = isOpen ? current.pauseEdits() : undefined;
    deletingBoards.current.add(id);
    let removed = false;
    try {
      await resumeSave?.();
      const deleted = await storage.remove(id, verify);
      if (!deleted) return false;
      removed = true;
      assets.files.removeAll(id).catch(() => {});
      discardSave?.();
      const wasOpen = storeRef.current?.get().id === id;
      if (wasOpen) {
        discardRef.current();
        storeRef.current = null;
        setStore(null);
      }
      setBoards((list) => list.filter((board) => board.id !== id));
      await refreshAfterDeletion(wasOpen).catch(fail);
      return true;
    } finally {
      deletingBoards.current.delete(id);
      if (!removed) {
        resumeEdits?.();
        void resumeSave?.();
      }
    }
  }, [storage, refreshAfterDeletion, fail, assets]);

  const createInFolder = async (folder: Project) => {
    if (folder.id === project.id) {
      setFolderExpanded(folder.id, true);
      return create();
    }
    try {
      await flushRef.current();
      const board = emptyBoard();
      await createStorage(folder.id).save(board);
      setFolderExpanded(folder.id, true);
      onOpenProject(folder.id, board.id);
    } catch (e) {
      fail(e);
    }
  };

  const dispatcher = useMemo(
    () =>
      new AgentDispatcher({
        list: () => refresh().then((list) => list.filter(isActiveBoard)),
        project: () => ({ id: project.id, name: project.name, path: project.path }),
        projectAt: (dir) => projectAt(projects, dir),
        current: () => storeRef.current,
        load: async (id) => migrate(await storage.load(id)),
        remove: removeBoard,
        save: async (doc) => {
          await storage.save(doc);
          await refresh();
        },
        open: openBoard,
        show: showNew,
        onCall: (agent, tool) => activity.call(agent, tool),
        connections: async () => (await localServer().listConnections()).map((c) => ({ id: c.id, kind: kindOfConnection(c) })),
        connection: async (id) => (await localServer().listConnections()).find((c) => c.id === id) ?? null,
        openConnection,
        liveRead: (query) => live.readOrRun(query),
        exportSource: async (doc) => {
          const view = viewRef.current;
          const open = view && storeRef.current?.get().id === doc.id ? view.exportSource() : null;
          const [{ rows, unread }, token] = await Promise.all([lastRows(doc, (q) => live.readOrRun(q)), open ? null : fetchMapboxToken()]);
          if (open) return { src: { ...open, live: withLastRows(open.live, rows) }, problems: [] };
          const problems = unread ? ["Some views have no rows on this computer yet: open the board with board_open, wait for its queries, and try again."] : [];
          return { src: { doc, live: rows, images: assets, maps: { token } }, problems };
        },
        saveExport: desktop ? (name, bytes) => saveInProject(project.id, bytes, name) : undefined,
        plan: () => planRef.current,
        planRequired: () => planGate.current.required,
        prep: () => prep,
        recipes: () => recipes,
        shareStatus: async (boardId) => {
          if (sharing.get().status !== "ready" || !sharing.api) return null;
          const s = await sharing.api.shareOf(boardId);
          return s && { shareId: s.id, url: s.url, access: s.access.general, invites: s.access.invites, version: s.version, updatedAt: s.updatedAt };
        },
        onEdit: ({ agent, boardId, summary, touched, playback }) => {
          activity.edit(agent, boardId, summary);
          const view = viewRef.current;
          const shown = !!view && storeRef.current?.get().id === boardId;
          let text = summary;
          if (shown && celebrateNext.current && touched.length) {
            celebrateNext.current = false;
            requestAnimationFrame(() => requestAnimationFrame(() => viewRef.current?.celebrate(touched[0])));
          } else if (shown && playback) {
            const pb = view.playAgent(agent, playback.before, playback.order, summary);
            if (pb.steps.length === 1) text = pb.steps[0].done[0].toUpperCase() + pb.steps[0].done.slice(1);
          }
          presence.record({ agent, text, boardId, ids: touched });
        },
      }),
    [storage, refresh, openBoard, showNew, removeBoard, activity, project, projects, live, prep, recipes, migrate, presence, sharing, openConnection, assets, desktop],
  );

  const removeProject = async (folder: Project) => {
    const active = folder.id === project.id;
    if (active) await dispatcher.pause();
    const resumeEdits = active ? storeRef.current?.pauseEdits() : undefined;
    let removed = false;
    try {
      if (active && !await flushRef.current()) return false;
      await onRemoveProject(folder.id);
      removed = true;
      setBoardPreview(null);
      return true;
    } finally {
      if (active && !removed) {
        resumeEdits?.();
        dispatcher.resume();
      }
    }
  };

  useEffect(() => {
    if (!desktop) return;
    let off = () => {};
    let gone = false;
    listenForPresence(presence).then(
      (unlisten) => {
        if (gone) unlisten();
        else off = unlisten;
      },
      () => {},
    );
    return () => {
      gone = true;
      off();
    };
  }, [desktop, presence]);

  useEffect(() => {
    if (sessionState.status !== "off") presence.session(agentForApp(sessionState.app), sessionState);
  }, [presence, sessionState]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    (window as unknown as { trama?: unknown }).trama = { stats: () => viewRef.current?.stats() };
  }, []);

  useEffect(() => {
    if (!import.meta.env.DEV || desktop) return;
    let stop = () => {};
    import("../agent/simulated").then(
      (m) => {
        stop = m.installSimulatedAgent({ dispatcher, presence, view: () => viewRef.current });
      },
      () => {},
    );
    return () => stop();
  }, [desktop, dispatcher, presence]);

  useEffect(() => {
    if (!desktop) return;
    let off = () => {};
    let gone = false;
    listenForAgents(dispatcher).then(
      (unlisten) => (gone ? unlisten() : (off = unlisten)),
      (e) => fail(e),
    );
    return () => {
      gone = true;
      off();
    };
  }, [desktop, dispatcher]);

  const undo = useCallback(() => {
    const s = storeRef.current;
    const origin = s?.peekUndo();
    if (s?.undo() && origin) setToast(`Deshecho: ${origin.summary} · ${origin.agent}`);
  }, []);

  const redo = useCallback(() => {
    const s = storeRef.current;
    const origin = s?.peekRedo();
    if (s?.redo() && origin) setToast(`Rehecho: ${origin.summary} · ${origin.agent}`);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(id);
  }, [toast]);

  useEffect(() => {
    refresh()
      .then((list) => {
        const available = list.filter(isActiveBoard);
        const last = available.find((b) => b.id === history?.recent[0]);
        if (initialBoard) return open(initialBoard);
        return available.length ? open(last?.id ?? available[0].id) : create();
      })
      .catch(fail);
    // Runs once at start.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!store) return;
    let timer = 0;
    let pendingSave = Promise.resolve(true);
    let discarded = false;
    let dirty = false;
    const flush = () => {
      if (discarded || deletingBoards.current.has(store.get().id)) return pendingSave;
      clearTimeout(timer);
      timer = 0;
      pendingSave = pendingSave.then(async () => {
        if (discarded || !dirty) return true;
        const snapshot = store.get();
        dirty = false;
        try {
          await storage.save({ ...snapshot, updatedAt: new Date().toISOString() });
        } catch (e) {
          dirty = true;
          fail(e);
          return false;
        }
        if (storeRef.current === store && !dirty) setSaved(true);
        await refresh().catch(fail);
        return true;
      });
      return pendingSave;
    };
    flushRef.current = flush;
    discardRef.current = () => {
      discarded = true;
      clearTimeout(timer);
      timer = 0;
    };
    const unsubscribe = store.subscribe(() => {
      if (discarded) return;
      dirty = true;
      setSaved(false);
      clearTimeout(timer);
      timer = window.setTimeout(flush, 400);
    });
    window.addEventListener("beforeunload", flush);
    return () => {
      unsubscribe();
      window.removeEventListener("beforeunload", flush);
      void flush();
    };
  }, [store, storage, refresh]);

  useEffect(() => {
    const attachSelected = () => {
      const ids = viewRef.current?.selectedIds() ?? [];
      if (!can(mode, "attach") || !ids.length) return false;
      attach(ids.map((nodeId) => ({ nodeId })));
      return true;
    };
    const toggleChrome = (key: string) => {
      if (key === "e") toggleMode();
      else setFullscreen(!fullscreen);
    };
    const onKey = (e: KeyboardEvent) => {
      if (planGate.current.open) return;
      const el = e.target as HTMLElement;
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (isAttachKey(e)) {
        if (attachSelected()) e.preventDefault();
        return;
      }
      if (mod && e.shiftKey && !e.altKey && (key === "e" || key === "f")) {
        e.preventDefault();
        toggleChrome(key);
        return;
      }
      const run = boardShortcut(e, key, mod, { palette: () => setPalette({}), undo, redo, view: viewRef.current });
      if (!run) return;
      const action = keyAction({ key, code: e.code, mod });
      if (action && !can(mode, action)) return;
      e.preventDefault();
      run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo, mode, toggleMode, fullscreen, setFullscreen, attach]);

  useEffect(() => {
    if (!stats) return;
    const id = window.setInterval(() => setStats(viewRef.current?.stats() ?? null), 300);
    return () => clearInterval(id);
  }, [stats !== null]); // eslint-disable-line react-hooks/exhaustive-deps

  const [colors, setColors] = useState<Project | "board" | null>(null);
  useLayoutEffect(() => {
    setProjectPalette(project.palette ?? null);
    viewRef.current?.redraw();
  }, [project.palette]);

  const commitTitle = () => {
    const next = title.trim() || "Sin título";
    setTitle(next);
    store?.edit((d) => {
      d.title = next;
    });
  };

  const renameBoard = async (folder: Project, id: string, name: string) => {
    try {
      const current = storeRef.current;
      if (folder.id === project.id && current?.get().id === id) {
        current.edit((board) => { board.title = name; });
        return;
      }
      const source = createStorage(folder.id);
      await source.save({ ...await source.load(id), title: name, updatedAt: new Date().toISOString() });
      await refreshFolder(folder);
    } catch (e) {
      fail(e);
    }
  };

  const archiveBoard = async (folder: Project, id: string, archived: boolean) => {
    try {
      const current = folder.id === project.id && storeRef.current?.get().id === id ? storeRef.current : null;
      if (current && !await flushRef.current()) return;
      const archivedAt = await createStorage(folder.id).setArchived(id, archived);
      current?.setArchivedAt(archivedAt);
      const available = (await refreshFolder(folder)).filter(isActiveBoard);
      if (current && storeRef.current === current && archived) {
        await (available.length ? open(available[0].id) : create());
      }
      setToast(archived ? "Pizarra archivada" : "Pizarra restaurada");
    } catch (e) { fail(e); }
  };

  const openInFolder = async (folder: Project, id: string) => {
    if (folder.id === project.id) await open(id);
    else {
      await flushRef.current();
      onOpenProject(folder.id, id);
    }
  };

  const boardItem = (folder: Project, board: BoardSummary, className?: string) => {
    const active = folder.id === project.id && board.id === doc?.id;
    const name = active ? doc.title : board.title;
    const key = `${folder.id}:${board.id}`;
    return (
      <BoardButton key={key} name={name} active={active} className={className} favorite={favorites.includes(key)}
        shownPreviewId={showLabels ? boardPreview?.id : undefined}
        changed={folder.id === project.id && changed.has(board.id)} archived={!!board.archivedAt}
        meta={`${folder.name} · ${board.nodeCount} ${board.nodeCount === 1 ? "nodo" : "nodos"} · ${ago(board.updatedAt)}`}
        onOpen={() => void openInFolder(folder, board.id)}
        onRename={(next) => void renameBoard(folder, board.id, next)}
        onArchive={() => void archiveBoard(folder, board.id, !board.archivedAt)}
        onFavorite={() => setFavorites((previous) => previous.includes(key)
          ? previous.filter((favorite) => favorite !== key) : [key, ...previous])}
        onPreview={setBoardPreview}
        onPreviewEnd={(anchor) => setBoardPreview((previous) => previous?.anchor === anchor ? null : previous)} />
    );
  };

  useEffect(() => {
    if (!noteTarget || store?.get().id !== noteTarget.board) return;
    const frame = requestAnimationFrame(() => {
      viewRef.current?.revealNote(noteTarget.note);
      setNoteTarget(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [noteTarget, store]);

  const openShared = async (item: ShareListItem, scope: ListScope) => {
    if (scope === "mine" && item.boardId) {
      if (boards.some((b) => b.id === item.boardId)) {
        setSharedPane(null);
        await open(item.boardId);
        return;
      }
      const other = projects.find((p) => otherBoards[p.id]?.some((b) => b.id === item.boardId));
      if (other) {
        await flushRef.current();
        onOpenProject(other.id, item.boardId);
        return;
      }
    }
    setSharedPane({ kind: "board", item, from: scope });
  };
  const sharedInfo = sharingState.status === "ready" || sharingState.status === "signedOut" ? sharingState.info : null;

  const allFolders = projects.map((folder) => ({ folder, list: folder.id === project.id ? boards : otherBoards[folder.id] }));
  const folders = allFolders.map(({ folder, list }) => ({ folder, list: list?.filter(isActiveBoard) ?? list }));
  const favoriteBoards = folders.flatMap(({ folder, list }) => (list ?? [])
    .filter((board) => favorites.includes(`${folder.id}:${board.id}`)).map((board) => ({ folder, board })));
  const archivedBoards = allFolders.flatMap(({ folder, list }) => (list ?? []).filter((b) => !isActiveBoard(b)).map((board) => ({ folder, board })));
  const recentBoards = (recentOrder ?? history?.recent ?? []).flatMap((id) => boards.find((b) => b.id === id && isActiveBoard(b)) ?? []).slice(0, 4);
  const nodeCount = doc ? Object.keys(doc.nodes).length : 0;
  const updateBlocker = () => {
    if (session.running()) return "Hay una sesión de IA en curso. Termínala antes de actualizar.";
    if (presence.list().some((p) => p.state !== "idle")) return "Una IA está trabajando en la pizarra. Espera a que termine antes de actualizar.";
    return null;
  };

  return (
    <RefreshFloor.Provider value={floor}>
    <Activity mode={planPickerOpen ? "hidden" : "visible"}>
    <div className={appClass(desktop)} data-sidebar-open={expanded} data-sidebar-labels={showLabels} data-sidebar-pinned={sidebarOpen} data-fullscreen={fullscreen} data-mode={mode}>
      <header className="window-bar" data-tauri-drag-region>
        <button
          className="icon sidebar-toggle"
          aria-expanded={expanded}
          aria-controls="sidebar-boards"
          aria-label={sidebarOpen ? "Ocultar barra lateral" : "Mostrar barra lateral"}
          title={sidebarOpen ? "Ocultar barra lateral" : "Mostrar barra lateral"}
          onClick={() => changeSidebar(!sidebarOpen)}
        >
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
            <rect x="2" y="3" width="14" height="12" rx="2" />
            <path d="M7 3v12" />
          </svg>
        </button>
      </header>
      <aside
        ref={sidebar} id="sidebar" className="side" aria-label="Pizarras y cuenta"
        onPointerEnter={(event) => {
          if (!sidebarOpen && event.pointerType === "mouse") setPeeking(true);
        }}
        onPointerLeave={() => setPeeking(false)}
      >
        <div className="sidebar-start">
          <h2 className="sidebar-heading" aria-label="Inicio">
            <HomeIcon />
            {showLabels && <span className="sidebar-title">Inicio</span>}
            {changed.size > 0 && <span className="change-badge" title={`${changed.size} pizarras con cambios`}>{changed.size}</span>}
          </h2>
          {showLabels && (
            <button className="icon sidebar-search" title="Buscar en Trama" aria-label="Buscar en Trama"
              aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K" onClick={() => setSearching(true)}>
              <SearchIcon />
            </button>
          )}
        </div>
        <div id="sidebar-boards" className="sidebar-boards" inert={!showLabels}>
          <nav className="list">
            <div className="boards-heading">
              <h3 className="sidebar-section-title"><FolderIcon />Pizarras</h3>
              {projectsDesktop && (
                <button className="icon" aria-label="Crear carpeta" title="Crear carpeta" onClick={() => setNaming("carpeta")}>
                  <PlusIcon />
                </button>
              )}
            </div>
            <ProjectFolders projects={projects} desktop={projectsDesktop} visible={showLabels}
              collapsedFolders={collapsedFolders} setFolderExpanded={setFolderExpanded}
              renderBoards={(folder) => {
                const list = folders.find((entry) => entry.folder.id === folder.id)?.list;
                if (list === null) return <div className="none">No se pudo leer la carpeta</div>;
                if (list?.length === 0) return <div className="none">Sin pizarras</div>;
                return list?.map((board) => boardItem(folder, board));
              }}
              onCreateBoard={(folder) => void createInFolder(folder)}
              onReveal={(folder) => void onRevealProject(folder.id).catch(fail)}
              onExport={(folder) => void exportProject(folder)} onRemove={removeProject}
              onExportImages={(folder) => void flushRef.current().then((saved) => saved && setExporting({ kind: "folder", folder }), fail)}
              onColors={setColors} recipesFor={project.id} onRecipes={recipesDialog.open} />
            {favoriteBoards.length > 0 && (
              <section className="board-folder favorite-boards" aria-label="Favoritas">
                <h3 className="sidebar-section-title">Favoritas</h3>
                <div className="folder-boards">
                  {favoriteBoards.map(({ folder, board }) => boardItem(folder, board, "recent-board"))}
                </div>
              </section>
            )}
            {recentBoards.length > 0 && (
              <section className="board-folder recent-boards" aria-label="Recientes">
                <div className="folder-heading">
                  <h3 className="sidebar-section-title">
                    <button type="button" className="folder-toggle"
                      aria-expanded={recentsExpanded} aria-controls="recent-boards-list"
                      onClick={() => setRecentsExpanded(!recentsExpanded)}>
                      Recientes
                    </button>
                  </h3>
                </div>
                <div id="recent-boards-list" className="folder-boards" hidden={!recentsExpanded}
                  onPointerEnter={(event) => {
                    if (event.pointerType === "mouse") setRecentOrder(history?.recent ?? []);
                  }}
                  onPointerLeave={() => setRecentOrder(null)}>
                  {recentBoards.map((board) => boardItem(project, board, "recent-board"))}
                </div>
              </section>
            )}
            {archivedBoards.length > 0 && (
              <section className="board-folder recent-boards" aria-label="Archivadas">
                <div className="folder-heading">
                  <h3 className="sidebar-section-title">
                    <button type="button" className="folder-toggle" aria-expanded={archivedExpanded}
                      aria-controls="archived-boards-list" onClick={() => setArchivedExpanded(!archivedExpanded)}>
                      Archivadas
                    </button>
                  </h3>
                </div>
                <div id="archived-boards-list" className="folder-boards" hidden={!archivedExpanded}>
                  {archivedBoards.map(({ folder, board }) => boardItem(folder, board))}
                </div>
              </section>
            )}
            <SharedSidebar sharing={sharing} onOpen={(item, scope) => void openShared(item, scope)} onAll={(scope) => setSharedPane({ kind: "list", scope })} />
          </nav>
        </div>
        {showLabels && boardPreview && <BoardPreview key={boardPreview.id} target={boardPreview} />}
        <Account compact={!showLabels} auth={auth} organizations={organizations} tier={trialText(plan) ?? planName(plan)} showPlan={!!platform}
          onRefreshOrganizations={() => void sharing.syncOrganizations(30_000)} onSwitchOrganization={(slug) => void sharing.switchOrganization(slug)} aiLabel={aiLabel} aiApp={activeApp} onSettings={setSettings} onShortcuts={() => setShortcuts(true)}
          onReleaseNotes={() => setReleaseNotes(true)} onCheckUpdates={updater.available ? () => void updater.check(true) : undefined} />
      </aside>
      <main className="stage">
        {store && <BoardCanvas store={store} live={live} prep={prep} miniatures={miniatures} assets={assets} presence={presence} mode={mode} following={following} onFollowChange={setFollowing} onZoom={setZoom} viewRef={viewRef} onEditLive={setViewDialog} onToast={setToast} onPalette={setPalette} onAttach={attach} onOpenConnections={openConnections} onExport={setExporting} onColors={() => setColors("board")} onOpenBoard={open} />}

        <div className="title-bar">
          <div className="title">
            <TramaMark size={22} />
            <input
              aria-label="Título de la pizarra"
              value={title}
              size={Math.max(8, title.length)}
              readOnly={viewing}
              onChange={(e) => setTitle(e.target.value)}
              onBlur={() => !viewing && commitTitle()}
              onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
            />
            <span className={saved ? "state" : "state busy"}>{saved ? "Guardado" : "Guardando"}</span>
            {doc?.archivedAt && <span className="state">Archivada</span>}
            {viewing && <span className="state">Modo vista</span>}
            <span className="title-actions">
              <button ref={shareButton} className="icon" onClick={() => setSharingOpen((o) => !o)} aria-haspopup="dialog" aria-expanded={sharingOpen}
                aria-label="Compartir" title="Compartir">
                <ShareIcon />
              </button>
              <button className="icon" onClick={toggleMode} aria-pressed={viewing} aria-keyshortcuts="Meta+Shift+E Control+Shift+E"
                aria-label={viewing ? "Editar" : "Modo vista"} title={viewing ? `Editar (${SHORTCUT_MODE})` : `Modo vista (${SHORTCUT_MODE})`}>
                {viewing ? <PencilIcon /> : <EyeIcon />}
              </button>
              <button className="icon" onClick={() => setFullscreen(true)} aria-keyshortcuts="Meta+Shift+F Control+Shift+F"
                aria-label="Pantalla completa" title={`Pantalla completa (${SHORTCUT_FULLSCREEN})`}>
                <ExpandIcon />
              </button>
            </span>
          </div>
          {doc && viewRef.current && (
            <RunPill doc={doc} prep={prep} onToast={setToast}
              onShow={(id) => viewRef.current?.showNode(id)}
              onFailed={(id) => viewRef.current && openSheet(viewRef.current, id, "how")} />
          )}
        </div>

        {fullscreen && (
          <FullscreenControl title={title} live={live} queries={doc?.queries ?? {}} viewing={viewing} onMode={toggleMode} onExit={() => setFullscreen(false)} />
        )}

        {doc && nodeCount === 0 && !showOnboarding && !viewing && (
          <div className="hint">
            Doble clic para crear una nota, o pídeselo a tu IA abajo<span className="hint-sub">Arrastra aquí un Excel o un CSV para preparar tus datos.</span>
          </div>
        )}

        <div className="zoom">
          <button aria-label="Alejar" onClick={() => viewRef.current?.zoomBy(0.8)}>−</button>
          <span>{zoom}%</span>
          <button aria-label="Acercar" onClick={() => viewRef.current?.zoomBy(1.25)}>+</button>
          <button title="Ajustar a la pantalla" onClick={() => viewRef.current?.fit()}>Ajustar</button>
          <button
            className={stats ? "on" : ""}
            title="Tiempos de dibujo"
            onClick={() => setStats(stats ? null : (viewRef.current?.stats() ?? null))}
          >
            ms
          </button>
        </div>

        {stats && (
          <pre className="hud">
            {`dibujo  p50 ${stats.p50.toFixed(2)} · p95 ${stats.p95.toFixed(2)} ms\n` +
              `nodos   ${stats.visible}/${stats.total} visibles\n` +
              `zoom    ${stats.zoom.toFixed(2)} · dpr ${stats.dpr}`}
          </pre>
        )}

        {showOnboarding && (
          <Onboarding
            apps={apps}
            activity={activity}
            board={doc ? { id: doc.id, title: doc.title } : null}
            pending={pending}
            onRunInTrama={async (app, prompt) => {
              await session.start(app, prompt);
              sessionStarted(app);
              setPanel(true);
            }}
            onDismiss={() => setOnboarding("closed")}
            onWithoutAi={() => {
              apps.setWithoutAi(true);
              setOnboarding("closed");
            }}
            onDone={() => {
              celebrateNext.current = true;
              setOnboarding("closed");
              if (pending) setDraft("");
              setPending("");
            }}
          />
        )}

        <div className="dock" hidden={viewing}>
          {!showOnboarding && (
            <AgentElsewhere
              presence={presence}
              boardId={doc?.id ?? null}
              boards={boards}
              following={following}
              onOpen={(id) => openBoard(id).catch(fail)}
            />
          )}
          {!showOnboarding && (
            <AgentStatus
              activity={activity}
              presence={presence}
              store={store}
              compact={sessionState.status !== "off"}
              following={following}
              onFollow={setFollowing}
              onUndo={undo}
              onPick={(entry) => {
                if (entry.boardId === doc?.id) viewRef.current?.flyToNodes(entry.ids);
                else openBoard(entry.boardId).catch(fail);
              }}
            />
          )}
          {!showOnboarding && (
            <SessionBar
              session={session}
              lastApp={lastApp}
              onShow={() => setPanel(true)}
              onContinue={(app) => void startSession(app, "continue").catch(reportSessionError)}
              onRetry={(app) => void startSession(app, "new").catch(reportSessionError)}
              onNew={setNewSession}
              sent={sentNodes}
              nodeExists={(id) => !!doc?.nodes[id]}
              onFocusNode={focusNode}
            />
          )}
          <Composer
            apps={apps}
            activeApp={activeApp}
            activeReady={activeReady}
            connectedApps={apps.connectedApps()}
            onPick={(id) => apps.setActive(id)}
            activity={activity}
            board={doc ? { id: doc.id, title: doc.title } : null}
            draft={draft}
            onDraft={setDraft}
            onNewNote={() => viewRef.current?.addNoteAtCenter()}
            onAddComponent={() => setPalette({})}
            onRemap={doc && Object.keys(doc.queries).length ? () => setRemapping(true) : undefined}
            onNewBoard={create}
            onConnect={(prompt) => {
              if (anyConnected && !prompt) {
                setSettings("ia");
                return;
              }
              apps.setWithoutAi(false);
              if (prompt) setPending(prompt);
              setOnboarding("open");
            }}
            onToast={setToast}
            session={session}
            onSessionStarted={sessionStarted}
            project={project}
            projects={projects}
            desktop={projectsDesktop}
            onOpenProject={onOpenProject}
            onSearchBoards={() => setSearching(true)}
            onRevealProject={() => void onRevealProject(project.id).catch(fail)}
            onRevealBoard={() => doc && void onRevealProject(project.id, doc.id).catch(fail)}
            onNewProject={() => setNaming("proyecto")}
            onAddFolder={onAddFolder}
            onImportProject={() => void importProject()}
            onExportProject={() => void exportProject(project)}
            onShowSession={() => setPanel(true)}
            onNewSession={setNewSession}
            onResume={(app, id) => {
              void session
                .start(app, null, "new", { resume: id })
                .then(() => (sessionStarted(app), setPanel(true)), (e) => setToast(e instanceof Error ? e.message : String(e)));
            }}
            nodes={attachedNodes}
            drawNode={drawNode}
            onRemoveNode={(ref) => setAttached((cur) => withoutRef(cur, ref))}
            onFocusNode={focusNode}
            onNodesSent={(sent) => {
              setSentNodes(sent);
              setAttached([]);
            }}
          />
        </div>

        {panel && (
          <SessionPanel
            session={session}
            app={"app" in sessionState ? sessionState.app : lastApp}
            onClose={() => setPanel(false)}
            onNew={() => {
              const app = "app" in sessionState ? sessionState.app : lastApp;
              if (app) setNewSession(app);
            }}
            onResume={(app, id) => {
              void session
                .start(app, null, "new", { resume: id })
                .then(() => sessionStarted(app), (e) => setToast(e instanceof Error ? e.message : String(e)));
            }}
          />
        )}

        {sharedPane?.kind === "list" && (
          <SharedExplorer sharing={sharing} initial={sharedPane.scope} onOpen={(item, scope) => void openShared(item, scope)}
            onSignIn={() => void auth.signIn()} onClose={() => setSharedPane(null)} />
        )}
        {sharedPane?.kind === "board" && sharing.api && (
          <div className="shared-pane">
            <SharedView api={sharing.api} shareId={sharedPane.item.id} info={sharedInfo} session={0}
              signIn={sessionExpired}
              actions={
                <>
                  <button type="button" className="text-button" onClick={() => navigator.clipboard.writeText(sharedPane.item.url).then(() => setToast("Enlace copiado"), () => setToast("No se pudo copiar el enlace."))}>Copiar enlace</button>
                  <button type="button" className="text-button" onClick={() => openExternal(sharedPane.item.url)}>Abrir en el navegador</button>
                  <button type="button" className="text-button" onClick={() => setSharedPane({ kind: "list", scope: sharedPane.from })}>Volver</button>
                </>
              } />
          </div>
        )}

        {toast && (
          <div className="toast" role="status">
            {toast}
          </div>
        )}

        {error && (
          <div className="error" role="alert">
            {error}
            <button onClick={() => setError(null)}>Cerrar</button>
          </div>
        )}
      </main>
      {searching && <Spotlight projects={projects} currentProject={project.id} currentBoard={doc}
        onClose={() => setSearching(false)}
        onOpen={async (folder, board, note) => {
          setSearching(false);
          if (folder !== project.id) {
            await flushRef.current();
            onOpenProject(folder, board, note);
          } else if (board) {
            try {
              await openBoard(board);
              if (note) setNoteTarget({ board, note });
            } catch (e) { fail(e); }
          } else {
            changeSidebar(true);
          }
        }} />}
      {naming && <NameDialog kind={naming} onClose={() => setNaming(null)} onSubmit={async (name) => {
        if (!await flushRef.current()) return false;
        await onCreateProject(name);
      }} />}
      {newSession && <Modal label="Nueva sesión" onClose={() => setNewSession(null)}
        description={session.running() ? `La sesión actual se cerrará al abrir una nueva con ${appInfo(newSession).name}.`
          : `Inicia una sesión con ${appInfo(newSession).name}.`}
        action={{ label: "Crear sesión", run: () => startSession(newSession, "new") }} />}
      {settings && <Settings
          auth={auth}
          apps={apps}
          onAiReset={() => {
            setSettings(null);
            setPending("");
            setOnboarding("open");
          }}
          plan={platform && account ? planScreen : undefined}
          islands={platform && islands && activeOrganization ? {
            api: islands,
            organization: activeOrganization,
            platform: platform.base,
            boards: sharing.api && sharingState.status === "ready" ? { api: sharing.api, server: sharing.api.base } : null,
            catalog: recipes.catalog,
          } : undefined}
          initial={settings} connection={connectionTarget} onClose={() => {
            setSettings(null);
            setConnectionTarget(null);
            void live.reloadConnections();
            recipesDialog.resume();
          }} />}
      {recipesDialog.shown && <RecipesDialog backend={recipes} dispatcher={dispatcher} prep={prep} boards={boards} saved={recipesDialog.saved}
          onOpenBoard={open} onNewConnection={newConnectionForRecipe} onClose={recipesDialog.close} />}
      {shortcuts && <Shortcuts onClose={() => setShortcuts(false)} />}
      {needsOrganization && platform && (
        <NameOrganization onClose={() => setOrganizationLater(true)} onCreate={async (input) => {
          sharing.organizations.include(await createOrganization(platform, input));
          sharing.touch();
          void sharing.load();
        }} />
      )}
      {sharingOpen && doc && shareButton.current && (
        <ShareDialog key={organizations.active ?? ""} anchor={shareButton.current} sharing={sharing} auth={auth} doc={doc} assets={assets} live={live} view={viewRef.current}
          onClose={() => setSharingOpen(false)} onToast={setToast} onRename={(name) => {
            setTitle(name);
            store?.edit((d) => { d.title = name; });
          }} onExportImage={() => {
            setSharingOpen(false);
            setExporting({ kind: "board" });
          }} />
      )}
      {exporting && (
        <ExportDialog start={exporting} view={viewRef.current} folder={project} live={live} onClose={() => setExporting(null)}
          folderBoards={(folder) => ({ list: () => createStorage(folder.id).list(), load: async (id) => migrate(await createStorage(folder.id).load(id)) })} />
      )}
      {colors === "board" && doc && (
        <PaletteDialog project={project.palette ?? null} projectName={project.name}
          board={{ value: doc.palette ?? null, onChange: (id) => store?.edit((d) => {
            if (id) d.palette = id;
            else delete d.palette;
          }) }}
          onProject={(id) => onProjectPalette(project.id, id)} onClose={() => setColors(null)} />
      )}
      {colors && colors !== "board" && (
        <PaletteDialog project={projects.find((p) => p.id === colors.id)?.palette ?? null} projectName={colors.name}
          onProject={(id) => onProjectPalette(colors.id, id)} onClose={() => setColors(null)} />
      )}
      {releaseNotes && <ReleaseNotes installed={__APP_VERSION__} onClose={() => setReleaseNotes(false)} />}
      <UpdatePrompt updater={updater} save={() => flushRef.current()}
        blocker={updateBlocker} />
      {palette && !viewing && <ComponentPalette request={palette} onPick={(e) => placeComponent(palette, e)} onClose={() => setPalette(null)} />}
      {viewDialog && store && <ViewDialog store={store} live={live} nodeId={viewDialog} onClose={() => setViewDialog(null)} />}
      {remapping && store && <RemapDialog store={store} live={live} onClose={() => setRemapping(false)} onDone={setToast} />}
    </div>
    </Activity>
      {plans && planPickerOpen && (
        <div className="plan-gate">
          <ChoosePlan key={activeOrganization} api={plans} organizations={organizations.list} active={activeOrganization ?? ""} onPlan={choosePlanNow} switching={pickerSwitching}
            onSwitch={(slug) => {
              setPickerSwitching(true);
              void sharing.switchOrganization(slug).then(() => sharing.organizations.get().active !== slug && setPickerSwitching(false));
            }}
            onSignOut={() => void auth.signOut()} />
        </div>
      )}
    </RefreshFloor.Provider>
  );
}
