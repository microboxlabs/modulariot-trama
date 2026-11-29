#!/usr/bin/env node
// Release notes from the issues of a GitHub milestone.
//   node scripts/release-notes.mjs draft --milestone Trama-0.2.0 [--repo owner/name]... [--date DD/MM/YYYY] [--input issues.json] [--force]
//   node scripts/release-notes.mjs check X.Y.Z
//   node scripts/release-notes.mjs body X.Y.Z
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_REPO = "microboxlabs/modulariot-trama";
export const MILESTONE_PREFIX = process.env.TRAMA_MILESTONE_PREFIX ?? "Trama-";
export const NOTES_DIR = "src/releases";
export const PENDING = "PENDIENTE";

const SECTIONS = [
  { key: "novedades", title: "Novedades" },
  { key: "mejoras", title: "Mejoras" },
  { key: "correcciones", title: "Correcciones" },
  { key: "otros", title: "Otros cambios" },
];

const LABELS = {
  correcciones: ["bug", "regression", "security", "fix"],
  novedades: ["enhancement", "feature", "feat", "functionality"],
  mejoras: ["ui/ux", "ui", "ux", "performance", "accessibility", "localization", "compatibility"],
};
const PREFIXES = { correcciones: ["fix", "bug"], novedades: ["feat"], mejoras: ["perf", "refactor", "style"] };
const INTERNAL_PREFIXES = new Set(["chore", "test", "ci", "build", "docs"]);
const SKIP_LABELS = new Set(["duplicate", "invalid", "wontfix"]);

const prefixOf = (title) => title.match(/^\s*(?:\[[^\]]*\]\s*)*([a-z]+)(?:\([^)]*\))?!?:/i)?.[1]?.toLowerCase() ?? null;

/** The PR title the bot copied, without `[scope]` tags or a conventional-commit prefix. */
export function cleanTitle(title) {
  const text = title
    .replace(/^\s*(?:\[[^\]]*\]\s*)+/, "")
    .replace(/^[a-z]+(?:\([^)]*\))?!?:\s*/i, "")
    .trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Section key for an issue, or null when it does not belong in user-facing notes. */
export function classify(issue) {
  const labels = issue.labels.map((l) => l.toLowerCase());
  if (labels.some((l) => SKIP_LABELS.has(l))) return null;
  const prefix = prefixOf(issue.title);
  for (const key of ["correcciones", "novedades", "mejoras"]) {
    if (labels.some((l) => LABELS[key].includes(l))) return key;
  }
  for (const key of ["correcciones", "novedades", "mejoras"]) {
    if (prefix && PREFIXES[key].includes(prefix)) return key;
  }
  if (prefix && INTERNAL_PREFIXES.has(prefix)) return null;
  return "otros";
}

/** Replaces Markdown links `[label](url)` with their label. */
export function unlink(text) {
  let out = "";
  let from = 0;
  let open = text.indexOf("[");
  while (open !== -1) {
    const close = text.indexOf("]", open + 1);
    if (close === -1) break;
    const end = text[close + 1] === "(" ? text.indexOf(")", close + 2) : close;
    if (end === -1) break;
    if (close > open + 1 && end > close + 2) {
      out += text.slice(from, open) + text.slice(open + 1, close);
      from = end + 1;
    }
    open = text.indexOf("[", Math.max(close, from));
  }
  return out + text.slice(from);
}

/** First paragraph of the issue body (the bot puts the PR summary there), without links or numbers. */
export function summary(body, max = 320) {
  const intro = (body ?? "").replaceAll("\r\n", "\n").split(/\n#{1,6}\s/)[0];
  const paragraph = intro.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !p.startsWith("<!--")) ?? "";
  let text = unlink(paragraph.replace(/<!--[\s\S]*?-->/g, ""))
    .replace(/(?<!\s)\s*\((?:[\w.-]+\/[\w.-]+)?#\d+\)/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/(^|\s)(?:[\w.-]+\/[\w.-]+)?#\d+\b/g, "$1")
    .replace(/^[-*]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > max) {
    const cut = text.slice(0, max);
    const end = cut.lastIndexOf(". ");
    text = end > max / 2 ? cut.slice(0, end + 1) : `${cut.trimEnd()}…`;
  }
  return text;
}

export function versionOf(milestone) {
  const parts = milestone.trimEnd().split(/[^\d.]/).at(-1).split(".").slice(-3);
  if (parts.length < 3 || !parts.every(Boolean)) throw new Error(`Milestone "${milestone}" does not end in X.Y.Z`);
  return parts.join(".");
}

/** Splits milestone issues into note sections and the lists the owner should look at. */
export function plan(issues) {
  const sections = Object.fromEntries(SECTIONS.map((s) => [s.key, []]));
  const open = [];
  const internal = [];
  for (const issue of issues) {
    if (issue.state !== "closed") {
      open.push(issue);
      continue;
    }
    const key = classify(issue);
    if (key) sections[key].push(issue);
    else internal.push(issue);
  }
  return { sections, open, internal };
}

/** Merged PRs that close no issue of the milestone. */
export function prsWithoutIssue(prs, issues) {
  const inMilestone = new Set(issues.map((i) => `${i.repo}#${i.number}`));
  return prs.filter((pr) => !pr.closes.some((n) => inMilestone.has(`${pr.repo}#${n}`)));
}

export function render({ version, date, milestone, issues }) {
  const { sections } = plan(issues);
  const lines = [
    `# Release Notes v${version} — ModularIoT Trama`,
    "",
    `### Fecha: ${date}`,
    "",
    `**Objetivo**: ${PENDING}: una o dos frases sobre lo que cambia para quien analiza datos en Trama.`,
  ];
  const listed = [];
  for (const { key, title } of SECTIONS) {
    const items = sections[key];
    if (!items.length) continue;
    lines.push("", `## ${title}`, "");
    for (const issue of items) {
      const text = summary(issue.body);
      lines.push(text ? `- **${cleanTitle(issue.title)}**: ${text}` : `- **${cleanTitle(issue.title)}**`);
      listed.push(issue);
    }
  }
  if (!listed.length) lines.push("", "Esta versión no tiene cambios visibles.");
  lines.push("", "## Referencias", "", `Milestone: ${milestone}.`, "");
  for (const issue of listed) lines.push(`- [${cleanTitle(issue.title)}](${issue.url})`);
  return `${lines.join("\n").trimEnd()}\n`;
}

export function notesPath(root, version) {
  return join(root, NOTES_DIR, `v${version}.md`);
}

/** Problems with the notes of a version; empty when ready to publish. */
export function checkNotes(root, version) {
  const path = notesPath(root, version);
  if (!existsSync(path)) return [`Missing ${NOTES_DIR}/v${version}.md; run: node scripts/release-notes.mjs draft --milestone ${MILESTONE_PREFIX}${version}`];
  const text = readFileSync(path, "utf8");
  const problems = [];
  if (!text.startsWith(`# Release Notes v${version} — `)) problems.push(`${NOTES_DIR}/v${version}.md must start with "# Release Notes v${version} — "`);
  if (text.includes(PENDING)) problems.push(`${NOTES_DIR}/v${version}.md still contains "${PENDING}"; review the draft`);
  return problems;
}

/** The notes without their title line, for the GitHub Release and the updater. */
export function body(root, version) {
  return readFileSync(notesPath(root, version), "utf8").replace(/^# .*\n+/, "").trim();
}

function gh(args) {
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })); // NOSONAR: dev script runs the gh CLI from the user's PATH
}

/** Issues and merged PRs of the milestone, read with `gh` (read-only). */
export function fetchMilestone(repo, title) {
  const milestones = gh(["api", `repos/${repo}/milestones?state=all&per_page=100`]);
  const milestone = milestones.find((m) => m.title === title);
  if (!milestone) return { issues: [], prs: [], found: false };
  const pages = gh(["api", "--paginate", "--slurp", `repos/${repo}/issues?milestone=${milestone.number}&state=all&per_page=100`]);
  const issues = pages.flat().filter((i) => !i.pull_request).map((i) => ({
    repo, number: i.number, title: i.title, body: i.body ?? "", labels: i.labels.map((l) => l.name),
    state: i.state, url: i.html_url, milestone: title,
  }));
  const since = milestone.created_at.slice(0, 10);
  const prs = gh(["pr", "list", "-R", repo, "--state", "merged", "--search", `merged:>=${since}`, "--limit", "500",
    "--json", "number,title,url,closingIssuesReferences"]).map((pr) => ({
    repo, number: pr.number, title: pr.title, url: pr.url, closes: pr.closingIssuesReferences.map((r) => r.number),
  }));
  return { issues, prs, found: true };
}

function today() {
  const d = new Date();
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
}

function parseArgs(argv) {
  const opts = { repos: [], force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--milestone") opts.milestone = argv[++i];
    else if (a === "--repo") opts.repos.push(argv[++i]);
    else if (a === "--date") opts.date = argv[++i];
    else if (a === "--input") opts.input = argv[++i];
    else if (a === "--force") opts.force = true;
    else throw new Error(`Unknown option ${a}`);
  }
  if (!opts.repos.length) opts.repos.push(DEFAULT_REPO);
  return opts;
}

function draft(root, opts) {
  if (!opts.milestone) throw new Error("--milestone is required");
  const version = versionOf(opts.milestone);
  let issues = [];
  let prs = [];
  if (opts.input) {
    ({ issues, prs = [] } = JSON.parse(readFileSync(opts.input, "utf8")));
  } else {
    for (const repo of opts.repos) {
      const got = fetchMilestone(repo, opts.milestone);
      if (!got.found) console.error(`${repo}: no milestone "${opts.milestone}"`);
      issues.push(...got.issues);
      prs.push(...got.prs);
    }
  }
  const path = notesPath(root, version);
  if (existsSync(path) && !opts.force) throw new Error(`${NOTES_DIR}/v${version}.md exists; pass --force to replace it`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, render({ version, date: opts.date ?? today(), milestone: opts.milestone, issues }));
  const { open, internal } = plan(issues);
  const report = [`Wrote ${NOTES_DIR}/v${version}.md from ${issues.length} issues of ${opts.milestone}.`];
  const list = (title, items) => {
    if (items.length) report.push("", title, ...items.map((x) => `  ${x.repo}#${x.number} ${x.title} ${x.url}`));
  };
  list("Open issues (left out):", open);
  list("Internal issues (left out: chore/test/ci/build/docs or skip labels):", internal);
  list("Merged PRs without an issue in the milestone (check the issue bot observes this repo):", prsWithoutIssue(prs, issues));
  report.push("", `Next: rewrite the items in Spanish for analysts and replace "${PENDING}" in the objective.`);
  console.error(report.join("\n"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (command === "draft") draft(root, parseArgs(rest));
    else if (command === "check" && rest[0]) {
      const problems = checkNotes(root, rest[0]);
      if (problems.length) {
        console.error(problems.join("\n"));
        process.exit(1);
      }
    } else if (command === "body" && rest[0]) process.stdout.write(`${body(root, rest[0])}\n`);
    else {
      console.error("Usage: release-notes.mjs draft --milestone <title> [--repo owner/name]... | check X.Y.Z | body X.Y.Z");
      process.exit(2);
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
