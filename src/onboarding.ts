import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { approveSkillsRoot, type ApprovedSkillsRoot } from "./actions/boundary.js";
import { readSavedSkillsCollection, writeSavedSkillsCollection, type SavedSetup, type SavedSkillsCollection } from "./state/config.js";
import { escapeTerminalSingleLine, quoteTerminalPath } from "./terminalText.js";

export interface OnboardingPrompt {
  title: string;
  description?: string;
  choices?: Array<{ label: string; value: string }>;
  defaultIndex?: number;
}

export interface OnboardingIO {
  ask(prompt: string, presentation?: OnboardingPrompt): Promise<string | null>;
  write(message: string): void;
  warn?(message: string): void;
}

export interface DirectoryCandidate {
  label: string;
  path: string;
}

export interface DirectorySelectionOptions {
  home?: string;
  cwd?: string;
  explicitSkillsDir?: string;
  currentSkillsDir?: string;
  currentCollection?: SkillsCollection;
}

export type SkillsRootSelection = ApprovedSkillsRoot | { path: string; identity: null };

export interface SkillsDirectorySelection {
  root: SkillsRootSelection;
  warnings?: string[];
}

export interface SkillsCollection {
  roots: Array<{ label: string; selectedPath: string; root: SkillsRootSelection; visible: boolean }>;
  defaultInstallRoot: string;
  explicitOverride: boolean;
  home?: string;
}

export interface SkillsOnboardingResult extends SkillsDirectorySelection {
  collection: SkillsCollection;
}

export interface InspectedSkillsDirectory {
  selectedPath: string;
  skillsDir: string;
  missing: boolean;
  linkTarget: string | null;
}

// Listing candidates is deliberately independent of the filesystem: only the
// user's selected directory is inspected.
export function documentedSkillsDirectories(home = homedir()): DirectoryCandidate[] {
  const prefix = home.replace(/\/+$/, "");
  return [
    { label: "Codex / Cursor / OpenCode (default)", path: `${prefix}/.agents/skills` },
    { label: "Claude Code / OpenCode", path: `${prefix}/.claude/skills` },
    { label: "Cursor", path: `${prefix}/.cursor/skills` },
    { label: "OpenCode", path: `${prefix}/.config/opencode/skills` },
    { label: "Amp / Replit / Universal installer destination", path: `${prefix}/.config/agents/skills` },
  ];
}

export function resolveSkillsDirectory(input: string, home = homedir(), cwd = process.cwd()): string {
  if (input === "~") return home;
  if (path.isAbsolute(input)) return input;
  const usesHome = input.startsWith("~/");
  const base = usesHome ? home : cwd;
  const relative = usesHome ? input.slice(2) : input;
  // Do not normalize ".." before the filesystem resolves any symlinks.
  return `${base.replace(/\/+$/, "")}/${relative}`;
}

function isMissing(error: unknown): boolean {
  return error !== null && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

// For a missing directory, resolve its existing ancestor without creating any
// part of the path. This also prevents an approved ancestor link from later
// redirecting a mutation merely by being retargeted.
async function resolveMissingDirectory(selectedPath: string): Promise<string> {
  const components: string[] = [];
  let ancestor = selectedPath;
  for (;;) {
    try {
      const entry = await lstat(ancestor);
      const resolved = await realpath(ancestor);
      const resolvedEntry = entry.isSymbolicLink() ? await stat(resolved) : entry;
      if (!resolvedEntry.isDirectory()) throw new Error(`Not a directory: ${quoteTerminalPath(ancestor)}`);
      return path.join(resolved, ...components);
    } catch (error) {
      if (!isMissing(error)) throw error;
      // A dangling ancestor symlink is not a missing directory we can adopt.
      try {
        const entry = await lstat(ancestor);
        if (entry.isSymbolicLink()) {
          const target = await readlink(ancestor);
          throw new Error(`Broken or inaccessible link: ${quoteTerminalPath(ancestor)} -> ${quoteTerminalPath(target)}`);
        }
      } catch (entryError) {
        if (!isMissing(entryError)) throw entryError;
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      components.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

export async function inspectSelectedSkillsDirectory(selectedPath: string): Promise<InspectedSkillsDirectory> {
  const absolutePath = resolveSkillsDirectory(selectedPath);
  let entry;
  try {
    entry = await lstat(absolutePath);
  } catch (error) {
    if (!isMissing(error)) throw error;
    if (absolutePath.split(path.sep).includes("..")) {
      throw new Error(`Cannot select a missing directory containing '..': ${quoteTerminalPath(absolutePath)}`);
    }
    return {
      selectedPath: absolutePath,
      skillsDir: await resolveMissingDirectory(absolutePath),
      missing: true,
      linkTarget: null,
    };
  }

  const linkTarget = entry.isSymbolicLink() ? await readlink(absolutePath) : null;
  let resolved: string;
  try {
    resolved = await realpath(absolutePath);
  } catch (error) {
    if (linkTarget !== null) {
      throw new Error(`Broken or inaccessible link: ${quoteTerminalPath(absolutePath)} -> ${quoteTerminalPath(linkTarget)} (${error instanceof Error ? error.message : String(error)})`);
    }
    throw error;
  }
  if (!(await stat(resolved)).isDirectory()) throw new Error(`Not a directory: ${quoteTerminalPath(absolutePath)}`);
  return { selectedPath: absolutePath, skillsDir: resolved, missing: false, linkTarget };
}

interface CompletedSelection {
  selectedPath: string;
  result: SkillsDirectorySelection;
}

async function chooseSkillsDirectory(io: OnboardingIO, options: DirectorySelectionOptions): Promise<CompletedSelection | null> {
  const home = options.home ?? homedir();
  const cwd = options.cwd ?? process.cwd();
  const candidates = documentedSkillsDirectories(home);
  let selected = options.explicitSkillsDir;

  for (;;) {
    if (selected === undefined) {
      const answer = await io.ask(options.currentSkillsDir === undefined ? "Choose [1] (q to cancel): " : "Choose [0] (q to cancel): ", {
        title: "Skills directory",
        description: "Only the selected directory is inspected. Existing skills are not changed.",
        choices: [
          ...(options.currentSkillsDir === undefined ? [] : [{ label: `Keep current: ${quoteTerminalPath(options.currentSkillsDir)}`, value: "0" }]),
          { label: "~/.agents/skills (default)", value: "1" },
          { label: "Choose another directory", value: "2" },
        ],
      });
      if (answer === null) return null;
      const choice = answer.trim().toLowerCase();
      if (choice === "q" || choice === "quit" || (options.currentSkillsDir !== undefined && (choice === "" || choice === "0"))) return null;
      if (choice === "" || choice === "1") {
        selected = candidates[0].path;
      } else if (choice === "2") {
        const custom = await io.ask("Skills directory path (blank to go back): ", {
          title: "Skills directory path",
          description: "Enter an absolute path, ~/path, or a path relative to the current directory.",
        });
        if (custom === null) return null;
        if (custom.trim().length === 0) continue;
        selected = custom;
      } else {
        io.write("Choose one of the listed numbers or q.\n");
        continue;
      }
    }

    const selectedPath = resolveSkillsDirectory(selected, home, cwd);
    selected = undefined;
    let inspection: InspectedSkillsDirectory;
    let approval: ApprovedSkillsRoot | null = null;
    try {
      inspection = await inspectSelectedSkillsDirectory(selectedPath);
      if (!inspection.missing) {
        approval = await approveSkillsRoot(inspection.skillsDir);
        if (approval.path !== inspection.skillsDir) throw new Error("Approved root does not match the selected target");
      }
    } catch (error) {
      io.write(`Cannot use ${quoteTerminalPath(selectedPath)}: ${escapeTerminalSingleLine(error instanceof Error ? error.message : String(error))}\n`);
      continue;
    }

    if (inspection.linkTarget !== null) {
      io.write(`Selected link: ${quoteTerminalPath(inspection.selectedPath)} -> ${quoteTerminalPath(inspection.linkTarget)}\n`);
    }
    if (inspection.linkTarget !== null || path.resolve(inspection.selectedPath) !== inspection.skillsDir) {
      io.write(`Selected path: ${quoteTerminalPath(inspection.selectedPath)}\nResolved target: ${quoteTerminalPath(inspection.skillsDir)}\n`);
      const answer = await io.ask("Manage this resolved target? [y/N]: ", {
        title: "Manage this resolved target?",
        choices: [{ label: "Manage resolved target", value: "y" }],
        defaultIndex: -1,
      });
      if (answer === null) return null;
      if (!["y", "yes"].includes(answer.trim().toLowerCase())) {
        io.write("Selection cancelled; the link was not changed.\n");
        continue;
      }
    }

    io.write(`Selected skills directory: ${quoteTerminalPath(inspection.skillsDir)}\n`);
    if (inspection.missing) {
      io.write(`The directory does not exist: ${quoteTerminalPath(inspection.skillsDir)}\nThe app does not create it. Create it before you make changes.\n`);
      const answer = await io.ask("Continue in read-only mode? [Y/n]: ", {
        title: "Continue in read-only mode?",
        choices: [{ label: "Browse read-only", value: "y" }, { label: "Choose another directory", value: "n" }],
      });
      if (answer === null) return null;
      if (!["", "y", "yes"].includes(answer.trim().toLowerCase())) continue;
    }
    if (approval !== null) {
      try {
        const selectedAgain = await inspectSelectedSkillsDirectory(inspection.selectedPath);
        const current = await approveSkillsRoot(inspection.skillsDir);
        if (selectedAgain.missing || selectedAgain.skillsDir !== inspection.skillsDir
          || current.path !== approval.path || current.identity !== approval.identity) {
          io.write("The selected directory changed during approval. Select it again before making changes.\n");
          continue;
        }
      } catch (error) {
        io.write(`Cannot recheck the selected directory: ${escapeTerminalSingleLine(error instanceof Error ? error.message : String(error))}\n`);
        continue;
      }
      return { selectedPath: inspection.selectedPath, result: { root: approval } };
    }
    return {
      selectedPath: inspection.selectedPath,
      result: { root: { path: inspection.skillsDir, identity: null } },
    };
  }
}

/** Selects a directory without scanning its contents or writing any state. */
export async function selectSkillsDirectory(io: OnboardingIO, options: DirectorySelectionOptions = {}): Promise<SkillsDirectorySelection | null> {
  return (await chooseSkillsDirectory(io, options))?.result ?? null;
}

async function reusableSetup(saved: SavedSetup, explicitPath: string | undefined): Promise<SkillsDirectorySelection | null> {
  if (saved.identity === null) return null;
  try {
    const selected = await inspectSelectedSkillsDirectory(saved.selectedPath);
    if (selected.missing || selected.skillsDir !== saved.canonicalRoot) return null;
    const root = await approveSkillsRoot(selected.skillsDir);
    if (root.path !== saved.canonicalRoot || root.identity !== saved.identity) return null;

    // The saved path may include a link. Check it again after capturing the
    // live identity, and also resolve the explicit path the caller supplied.
    const rechecked = await inspectSelectedSkillsDirectory(saved.selectedPath);
    if (rechecked.missing || rechecked.skillsDir !== root.path) return null;
    if (explicitPath !== undefined) {
      const explicit = await inspectSelectedSkillsDirectory(explicitPath);
      if (explicit.missing || explicit.skillsDir !== root.path) return null;
    }
    return { root };
  } catch {
    return null;
  }
}

function collectionLabel(selectedPath: string, home: string): string {
  const candidates = documentedSkillsDirectories(home);
  if (selectedPath === candidates[0].path) return "Universal";
  if (selectedPath === candidates[1].path) return "Claude Code";
  return path.basename(selectedPath) || "Custom";
}

function uniqueCollectionRoots(roots: SkillsCollection["roots"]): SkillsCollection["roots"] {
  const unique: SkillsCollection["roots"] = [];
  const positions = new Map<string, number>();
  for (const entry of roots) {
    const position = positions.get(entry.root.path);
    if (position === undefined) {
      positions.set(entry.root.path, unique.length);
      unique.push(entry);
    } else {
      const previous = unique[position]!;
      if (entry.visible && !previous.visible) unique[position] = { ...previous, visible: true };
    }
  }
  return unique;
}

async function revalidateCollection(collection: SkillsCollection): Promise<void> {
  if (collection.roots.length === 0 || !collection.roots.some((entry) => entry.root.path === collection.defaultInstallRoot)) {
    throw new Error("Choose a configured default install folder");
  }
  for (const entry of collection.roots) {
    const selected = await inspectSelectedSkillsDirectory(entry.selectedPath);
    if (selected.skillsDir !== entry.root.path || selected.missing !== (entry.root.identity === null)) {
      throw new Error(`Skills folder changed; select it again: ${quoteTerminalPath(entry.selectedPath)}`);
    }
    if (entry.root.identity !== null) {
      const current = await approveSkillsRoot(selected.skillsDir);
      const rechecked = await inspectSelectedSkillsDirectory(entry.selectedPath);
      if (current.path !== entry.root.path || current.identity !== entry.root.identity
        || rechecked.missing || rechecked.skillsDir !== entry.root.path) {
        throw new Error(`Skills folder changed; select it again: ${quoteTerminalPath(entry.selectedPath)}`);
      }
    }
  }
}

/** Saves recognition hints, never write permissions or an explicit CLI override. */
export async function saveSkillsCollection(collection: SkillsCollection): Promise<void> {
  if (collection.explicitOverride) return;
  const roots = uniqueCollectionRoots(collection.roots).map((entry) => ({ ...entry, root: { ...entry.root } }));
  const checked = { ...collection, roots };
  await revalidateCollection(checked);
  const setup: SavedSkillsCollection = {
    kind: "skills-manager-setup", version: 2,
    roots: roots.map((entry) => ({
      label: entry.label, selectedPath: entry.selectedPath, canonicalRoot: entry.root.path,
      identity: entry.root.identity, visible: entry.visible,
    })),
    defaultInstallRoot: checked.defaultInstallRoot,
  };
  await writeSavedSkillsCollection(checked.home ?? homedir(), setup, [], async () => {
    await revalidateCollection(checked);
  });
}

async function chooseDefaultInstallRoot(io: OnboardingIO, collection: SkillsCollection): Promise<string | null> {
  if (collection.roots.length === 1) return collection.roots[0]!.root.path;
  const current = collection.roots.findIndex((entry) => entry.root.path === collection.defaultInstallRoot);
  for (;;) {
    const answer = await io.ask(`Default install folder [${Math.max(current, 0) + 1}] (q to go back): `, {
      title: "Default install folder",
      description: "Choose one install destination. This does not change which folders are visible.",
      choices: collection.roots.map((entry, index) => ({
        label: `${escapeTerminalSingleLine(entry.label)}: ${quoteTerminalPath(entry.root.path)}`, value: String(index + 1),
      })),
      defaultIndex: Math.max(current, 0),
    });
    if (answer === null || ["q", "quit"].includes(answer.trim().toLowerCase())) return null;
    const chosen = answer.trim() === "" ? Math.max(current, 0) : Number(answer.trim()) - 1;
    if (collection.roots[chosen]) return collection.roots[chosen]!.root.path;
    io.write("Choose one of the listed numbers or q.\n");
  }
}

async function addCollectionFolder(io: OnboardingIO, options: DirectorySelectionOptions): Promise<SkillsCollection["roots"][number] | null> {
  const home = options.home ?? homedir();
  for (;;) {
    const answer = await io.ask("Add folder [1] (q to go back): ", {
      title: "Add skills folder",
      choices: [
        { label: "Universal: ~/.agents/skills", value: "1" },
        { label: "Claude Code: ~/.claude/skills", value: "2" },
        { label: "Custom folder", value: "3" },
      ],
    });
    if (answer === null || ["q", "quit"].includes(answer.trim().toLowerCase())) return null;
    const choice = answer.trim() || "1";
    let selectedPath: string;
    if (choice === "1" || choice === "2") {
      selectedPath = documentedSkillsDirectories(home)[Number(choice) - 1]!.path;
    } else if (choice === "3") {
      const custom = await io.ask("Skills directory path (blank to go back): ", {
        title: "Skills directory path",
        description: "Enter an absolute path, ~/path, or a path relative to the current directory.",
      });
      if (custom === null) return null;
      if (custom.trim() === "") continue;
      selectedPath = resolveSkillsDirectory(custom, home, options.cwd ?? process.cwd());
    } else {
      io.write("Choose one of the listed numbers or q.\n");
      continue;
    }
    const chosen = await chooseSkillsDirectory(io, { home, cwd: options.cwd, explicitSkillsDir: selectedPath });
    if (chosen === null) return null;
    return {
      label: collectionLabel(chosen.selectedPath, home), selectedPath: chosen.selectedPath,
      root: chosen.result.root, visible: true,
    };
  }
}

async function editSkillsCollection(io: OnboardingIO, options: DirectorySelectionOptions, current: SkillsCollection): Promise<SkillsCollection | null> {
  const collection: SkillsCollection = {
    ...current, home: options.home ?? current.home ?? homedir(),
    roots: current.roots.map((entry) => ({ ...entry })),
  };
  for (;;) {
    const answer = await io.ask("Choose [s] (q to cancel): ", {
      title: "Skills folders",
      description: "Visibility and the default install folder are independent. Removing a folder only removes its configuration.",
      choices: [
        ...collection.roots.map((entry, index) => ({
          label: `${escapeTerminalSingleLine(entry.label)} [${entry.visible ? "shown" : "hidden"}]${entry.root.path === collection.defaultInstallRoot ? " [default install]" : ""}: ${quoteTerminalPath(entry.selectedPath)}`,
          value: String(index + 1),
        })),
        { label: "Add folder", value: "a" },
        { label: "Default install folder", value: "d" },
        { label: "Save folders", value: "s" },
      ],
      defaultIndex: collection.roots.length + 2,
    });
    if (answer === null || ["q", "quit"].includes(answer.trim().toLowerCase())) return null;
    const choice = answer.trim().toLowerCase() || "s";
    if (choice === "a") {
      const added = await addCollectionFolder(io, options);
      if (added !== null) {
        collection.roots = uniqueCollectionRoots([...collection.roots, added]);
        if (collection.defaultInstallRoot === "") collection.defaultInstallRoot = added.root.path;
      }
    } else if (choice === "d") {
      if (collection.roots.length === 0) {
        io.write("Add a folder before choosing the default install destination.\n");
        continue;
      }
      const selected = await chooseDefaultInstallRoot(io, collection);
      if (selected !== null) collection.defaultInstallRoot = selected;
    } else if (choice === "s") {
      if (collection.roots.length === 0) {
        io.write("Add at least one skills folder before saving.\n");
        continue;
      }
      if (!collection.roots.some((entry) => entry.root.path === collection.defaultInstallRoot)) {
        const selected = await chooseDefaultInstallRoot(io, collection);
        if (selected === null) continue;
        collection.defaultInstallRoot = selected;
      }
      try {
        await revalidateCollection(collection);
        return collection;
      } catch (error) {
        io.write(`${escapeTerminalSingleLine(error instanceof Error ? error.message : String(error))}\n`);
      }
    } else {
      const entry = collection.roots[Number(choice) - 1];
      if (entry === undefined) {
        io.write("Choose a listed folder, a, d, s, or q.\n");
        continue;
      }
      const action = await io.ask("Folder action (q to go back): ", {
        title: escapeTerminalSingleLine(entry.label),
        description: quoteTerminalPath(entry.selectedPath),
        choices: [
          { label: entry.visible ? "Hide folder" : "Show folder", value: "1" },
          { label: "Use as default install folder", value: "2" },
          { label: "Remove folder from configuration", value: "3" },
        ],
        defaultIndex: -1,
      });
      if (action === null) return null;
      if (action?.trim() === "1") entry.visible = !entry.visible;
      else if (action?.trim() === "2") collection.defaultInstallRoot = entry.root.path;
      else if (action?.trim() === "3") {
        collection.roots = collection.roots.filter((candidate) => candidate !== entry);
        if (collection.defaultInstallRoot === entry.root.path) collection.defaultInstallRoot = "";
      }
    }
  }
}

async function chooseSkillsCollection(io: OnboardingIO, options: DirectorySelectionOptions): Promise<SkillsCollection | null> {
  const home = options.home ?? homedir();
  const candidates = documentedSkillsDirectories(home).slice(0, 2);
  const detected = await Promise.all(candidates.map(async (candidate) => {
    try { return (await inspectSelectedSkillsDirectory(candidate.path)).missing ? "not found" : "detected"; }
    catch { return "unavailable"; }
  }));
  for (;;) {
    const answer = await io.ask("Choose [1] (q to cancel): ", {
      title: "Skills folders",
      description: "Enable folders explicitly. Existing skills, links, and repositories are not changed.",
      choices: [
        { label: `Universal: ~/.agents/skills (${detected[0]})`, value: "1" },
        { label: `Claude Code: ~/.claude/skills (${detected[1]})`, value: "2" },
        { label: "Universal + Claude Code", value: "3" },
        { label: "Choose folders (custom)", value: "4" },
      ],
    });
    if (answer === null || ["q", "quit"].includes(answer.trim().toLowerCase())) return null;
    const choice = answer.trim() || "1";
    const collection: SkillsCollection = { roots: [], defaultInstallRoot: "", explicitOverride: false, home };
    if (choice === "4") return editSkillsCollection(io, options, collection);
    if (!["1", "2", "3"].includes(choice)) {
      io.write("Choose one of the listed numbers or q.\n");
      continue;
    }
    const selected = choice === "3" ? candidates : [candidates[Number(choice) - 1]!];
    for (const candidate of selected) {
      const chosen = await chooseSkillsDirectory(io, { home, cwd: options.cwd, explicitSkillsDir: candidate.path });
      if (chosen === null) return null;
      collection.roots.push({
        label: collectionLabel(chosen.selectedPath, home), selectedPath: chosen.selectedPath,
        root: chosen.result.root, visible: true,
      });
    }
    collection.roots = uniqueCollectionRoots(collection.roots);
    const defaultRoot = await chooseDefaultInstallRoot(io, collection);
    if (defaultRoot === null) return null;
    collection.defaultInstallRoot = defaultRoot;
    try {
      await revalidateCollection(collection);
      return collection;
    } catch (error) {
      io.write(`${escapeTerminalSingleLine(error instanceof Error ? error.message : String(error))}\n`);
    }
  }
}

/** Loads all configured roots, or applies a non-persistent one-root CLI override. */
export async function selectSavedSkillsCollection(io: OnboardingIO, options: DirectorySelectionOptions = {}): Promise<SkillsOnboardingResult | null> {
  const home = options.home ?? options.currentCollection?.home ?? homedir();
  const explicit = options.explicitSkillsDir === undefined
    ? undefined : resolveSkillsDirectory(options.explicitSkillsDir, home, options.cwd ?? process.cwd());
  let saved: SavedSetup | SavedSkillsCollection | null = null;
  try {
    saved = await readSavedSkillsCollection(home, [
      ...(explicit === undefined ? [] : [explicit]),
      ...(options.currentCollection?.roots.flatMap((entry) => [entry.selectedPath, entry.root.path]) ?? []),
    ]);
  } catch (error) {
    (io.warn ?? io.write)(`Warning: saved setup could not be read safely; select folders again (${escapeTerminalSingleLine(error instanceof Error ? error.message : String(error))}).\n`);
  }
  const savedRoots = saved === null ? [] : saved.version === 1
    ? [{ label: collectionLabel(saved.selectedPath, home), visible: true, ...saved }]
    : saved.roots;
  if (explicit !== undefined) {
    let root: SkillsRootSelection | undefined;
    let knownTarget = false;
    let selected: InspectedSkillsDirectory | undefined;
    try { selected = await inspectSelectedSkillsDirectory(explicit); }
    catch { /* The selection primitive reports invalid explicit paths. */ }
    for (const entry of savedRoots) {
      if (selected === undefined || (selected.skillsDir !== entry.canonicalRoot && explicit !== entry.selectedPath)) continue;
      if (!selected.missing) knownTarget = true;
      const reused = await reusableSetup({
        kind: "skills-manager-setup", version: 1, selectedPath: entry.selectedPath,
        canonicalRoot: entry.canonicalRoot, identity: entry.identity,
      }, explicit);
      if (reused !== null) {
        root = reused.root;
        break;
      }
    }
    if (root === undefined) {
      if (knownTarget) {
        const answer = await io.ask("Use this directory? [y/N]: ", {
          title: "The saved folder changed. Use this directory?",
          description: quoteTerminalPath(explicit),
          choices: [{ label: "Use directory", value: "y" }],
          defaultIndex: -1,
        });
        if (!["y", "yes"].includes(answer?.trim().toLowerCase() ?? "")) return null;
      }
      const chosen = await chooseSkillsDirectory(io, { ...options, home, explicitSkillsDir: explicit });
      if (chosen === null) return null;
      root = chosen.result.root;
      const collection: SkillsCollection = {
        roots: [{ label: collectionLabel(chosen.selectedPath, home), selectedPath: chosen.selectedPath, root, visible: true }],
        defaultInstallRoot: root.path, explicitOverride: true, home,
      };
      return { root, collection };
    }
    const collection: SkillsCollection = {
      roots: [{ label: collectionLabel(explicit, home), selectedPath: explicit, root, visible: true }],
      defaultInstallRoot: root.path, explicitOverride: true, home,
    };
    return { root, collection };
  }

  let collection: SkillsCollection | null = null;
  let needsSave = true;
  if (options.currentCollection !== undefined) {
    collection = await editSkillsCollection(io, { ...options, home }, options.currentCollection);
  } else if (saved !== null) {
    const restored: SkillsCollection["roots"] = [];
    for (const entry of savedRoots) {
      const reused = await reusableSetup({
        kind: "skills-manager-setup", version: 1, selectedPath: entry.selectedPath,
        canonicalRoot: entry.canonicalRoot, identity: entry.identity,
      }, undefined);
      if (reused === null) break;
      restored.push({ label: entry.label, selectedPath: entry.selectedPath, root: reused.root, visible: entry.visible });
    }
    if (restored.length === savedRoots.length) {
      collection = {
        roots: uniqueCollectionRoots(restored),
        defaultInstallRoot: saved.version === 1 ? saved.canonicalRoot : saved.defaultInstallRoot,
        explicitOverride: false, home,
      };
      needsSave = saved.version === 1 || collection.roots.length !== restored.length;
    } else {
      io.write("A saved skills folder changed or is missing. Choose folders again before managing it.\n");
      collection = await chooseSkillsCollection(io, { ...options, home });
    }
  } else {
    collection = await chooseSkillsCollection(io, { ...options, home });
  }
  if (collection === null) return null;
  if (needsSave) {
    try { await saveSkillsCollection(collection); }
    catch (error) {
      (io.warn ?? io.write)(`Warning: these folders could not be saved safely and may need to be selected again (${escapeTerminalSingleLine(error instanceof Error ? error.message : String(error))}).\n`);
    }
  }
  return { root: collection.roots.find((entry) => entry.root.path === collection.defaultInstallRoot)!.root, collection };
}
