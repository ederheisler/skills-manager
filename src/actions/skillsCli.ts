import { lstat, mkdir, mkdtemp, readdir, realpath, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertApprovedSkillsRoot, deleteReviewedSkill, directoryIdentity, fingerprintContents, fingerprintSkill, fingerprintTree, globalCliLockPath, importSkill, listSkillPaths, moveReviewedSkill, readManagedMetadata, readSkillFiles, readSkillPath, removeDisposableTree, snapshotCliLock, withCliLocks, withSkillsLock, type ApprovedSkillsRoot, type CliLockPublication, type CliLockSnapshot } from "./boundary.js";
import { runConfinedSkills } from "./sandbox.js";
import { globalCatalogUse, globalSkillDirectories, matchingGlobalSkillPaths } from "./cliDirectories.js";
import type { LockEntry, Skill } from "../state/types.js";
import { isRecord } from "../state/validation.js";
import { cliLockPath, cliSourceEntry, matchUpstreamReceipt, physicalRootIdentity, readExternalClaim, readSuspendedCliTracking, suspendedCliMetadata, validSourceEntry, type SuspendedCliRecord } from "../state/upstreamProvenance.js";


export interface PreparedSkillChange {
  kind: "add" | "update";
  skillsDir: string;
  source: string;
  changes: Array<{ name: string; destination: string; enabled: boolean; files: string[]; action: "install" | "replace"; review: string }>;
  failed?: Array<{ id: string; name: string; reason: string }>;
  workspace: string;
}

interface PendingImport {
  name: string;
  staged: string;
  stagedVersion: string;
  destination: string;
  expectedVersion?: string;
  metadata?: string;
  expectedMetadata?: string | null;
}

interface CliTracking {
  snapshot: CliLockSnapshot;
  inherited?: CliLockSnapshot;
}

interface Pending {
  root: ApprovedSkillsRoot;
  workspace: string;
  workspaceIdentity: string;
  imports: PendingImport[];
  cliLocks?: Array<CliTracking & { content: string }>;
  consumed: boolean;
}

const pending = new WeakMap<PreparedSkillChange, Pending>();
const MAX_REVIEW_BYTES = 2 * 1024 * 1024;
const CONTROL = /[\u0000-\u001f\u007f]/;
const SHORTHAND = /^[\w.-]+\/[\w.-]+(?:\/[\w./-]+)?(?:@[\w.-]+)?$/;
const FRAGMENT = /^(?:[\w.!~*'()\/-]|%[a-fA-F0-9]{2})*(?:@(?:[\w.!~*'()\/-]|%[a-fA-F0-9]{2})+)?$/;

function validName(name: string): boolean {
  return !["", ".", "..", ".git", ".disabled_skills", ".skills-manager"].includes(name.toLowerCase())
    && Buffer.byteLength(name) <= 255 && !name.includes("/") && !name.includes("\\") && !CONTROL.test(name);
}


async function sourceForSandbox(source: string): Promise<{ argument: string; localSource?: string }> {
  if (!source || source.startsWith("-") || CONTROL.test(source)) throw new Error("Invalid source.");
  if (source.startsWith("/") || source.startsWith("./") || source.startsWith("../")) {
    const localSource = await realpath(source);
    if (!(await lstat(localSource)).isDirectory()) throw new Error("The selected local source is not a directory.");
    return { argument: process.platform === "linux" ? "/source" : localSource, localSource };
  }
  const hash = source.indexOf("#");
  const repository = hash < 0 ? source : source.slice(0, hash);
  if (SHORTHAND.test(repository) && (hash < 0 || FRAGMENT.test(source.slice(hash + 1)))) return { argument: source };
  let url: URL;
  try { url = new URL(source); } catch { throw new Error("Enter a supported repository URL or local source directory."); }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.search) {
    throw new Error("Source URL must be HTTP(S) without embedded credentials or query parameters.");
  }
  return { argument: source };
}

/** Pass a selector only when the CLI parser will not apply it itself. */
function replacementSkillArgument(source: string, targetName: string, localSource?: string): string | null {
  if (localSource) return targetName;
  const hash = source.indexOf("#");
  const repository = hash < 0 ? source : source.slice(0, hash);
  if (/^[\w.-]+\/[\w.-]+@[\w.-]+$/.test(repository)) return null;
  const separator = hash < 0 ? -1 : source.indexOf("@", hash + 1);
  if (separator < 0 || separator === source.length - 1) return targetName;
  if (SHORTHAND.test(repository)) return null;
  try {
    const segments = new URL(repository).pathname.split("/").filter(Boolean);
    const index = segments.indexOf("_git");
    if (index >= 0 && index < segments.length - 1) return null;
  } catch { return targetName; }
  const encoded = source.slice(separator + 1);
  let selector: string;
  try { selector = decodeURIComponent(encoded); } catch { selector = encoded; }
  if (!validName(selector) || selector.startsWith("-")) throw new Error("Invalid source skill selector.");
  return selector;
}

/** Match the CLI's normalized JSON source against its full-URL lock source. */
function matchesStagedSource(entry: LockEntry, reported: string, requested: string): boolean {
  if (entry.source === reported || entry.sourceUrl === reported) return true;
  try {
    const source = new URL(requested);
    const staged = new URL(entry.sourceUrl);
    source.hash = "";
    return source.href === staged.href && staged.pathname.slice(1).replace(/\.git$/, "") === reported;
  } catch { return false; }
}
function stagedLockEntry(value: unknown, name: string): LockEntry | null {
  if (!isRecord(value) || value.version !== 3 || !isRecord(value.skills)) return null;
  return cliSourceEntry(value.skills[name]);
}

function explicitSourceEntry(source: string, localSource?: string): LockEntry {
  const now = new Date().toISOString();
  const hash = source.indexOf("#");
  const shorthand = SHORTHAND.test(hash < 0 ? source : source.slice(0, hash));
  const sourceUrl = localSource ?? (shorthand ? `https://github.com/${source.replace(/@[\w.-]+(?=#|$)/, "")}` : source);
  return {
    source: localSource ?? sourceUrl, sourceType: localSource ? "local" : "git", sourceUrl,
    skillPath: "", skillFolderHash: "", installedAt: now, updatedAt: now,
  };
}

async function exists(file: string): Promise<boolean> {
  try { await lstat(file); return true; }
  catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return false;
    throw error;
  }
}

function addReviewFile(files: Map<string, string>, filename: string, content: string, bytes: number): number {
  if (CONTROL.test(filename) || filename.includes("\ufffd")
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(content)) {
    throw new Error(`Skill contains an unreviewable name or control sequence: ${filename}`);
  }
  bytes += Buffer.byteLength(content);
  if (bytes > MAX_REVIEW_BYTES || files.size >= 10_000 || files.has(filename)) throw new Error("Skill is too large or ambiguous to review safely.");
  files.set(filename, content);
  return bytes;
}

async function textFiles(directory: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  let bytes = 0;
  for (const file of (await readSkillFiles(directory)).files) bytes = addReviewFile(files, file.path, file.content, bytes);
  return files;
}

/** Read only the selected subtree, checking its fingerprint before and after review. */
async function approvedTextFiles(approved: ApprovedSkillsRoot, name: string, destination: string): Promise<{ files: Map<string, string>; version: string }> {
  const version = await fingerprintSkill(approved, name, destination);
  const relativePath = path.relative(approved.path, destination);
  const entries = await listSkillPaths(approved.path, { relativePath, expectedRoot: approved, includeHidden: true });
  if (entries.length > 10_000) throw new Error("Skill has too many entries to review safely.");
  const files = new Map<string, string>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  for (const entry of entries) {
    if (path.isAbsolute(entry.path) || entry.path.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("Unsafe path in skill listing.");
    if (entry.path.split("/").length > 50) throw new Error("Skill exceeds the review depth limit.");
    if (entry.kind === "symlink") throw new Error("Skill contains a symbolic link and cannot be reviewed safely.");
    if (entry.kind !== "file") continue;
    const value = await readSkillPath(approved.path, path.join(relativePath, entry.path), { expectedRoot: approved, maxBytes: MAX_REVIEW_BYTES - bytes });
    if (value.kind !== "file" || value.truncated) throw new Error("Skill exceeds the review byte limit or changed while reading.");
    bytes = addReviewFile(files, entry.path, decoder.decode(value.content), bytes);
  }
  if (await fingerprintSkill(approved, name, destination) !== version) throw new Error("Skill changed while preparing its review; retry.");
  return { files, version };
}

function reviewFiles(before: Map<string, string>, after: Map<string, string>): string {
  const names = [...new Set([...before.keys(), ...after.keys()])].sort();
  const parts: string[] = [];
  for (const name of names) {
    const oldText = before.get(name);
    const newText = after.get(name);
    if (oldText === newText) continue;
    parts.push(`--- ${name} (${oldText === undefined ? "added" : newText === undefined ? "removed" : "changed"})`);
    if (oldText !== undefined) parts.push(`BEFORE:\n${oldText}`);
    if (newText !== undefined) parts.push(`AFTER:\n${newText}`);
  }
  const review = parts.join("\n");
  if (Buffer.byteLength(review) > MAX_REVIEW_BYTES) throw new Error("Complete change is too large to review safely.");
  return review || "No file content changes.";
}

async function cleanupWorkspace(item: Pending): Promise<void> {
  await removeDisposableTree(item.workspace, item.workspaceIdentity);
}

interface CliLock { version: number; skills: Record<string, unknown>; [key: string]: unknown }

function hasUnsafeLinkDiagnostic(stderr: string): boolean {
  return stderr.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split(/[\r\n]+/)
    .some((line) => /^(?:\[SKILLS_(?:BROKEN_SYMLINK|SYMLINK_OUTSIDE_SKILL|SYMLINK_CYCLE)\]\s+)?Skipping (?:broken symlink:|symlink that )/.test(line.trim()));
}

function parseCliLock(content: string): CliLock {
  let value: unknown;
  try { value = JSON.parse(content); } catch { throw new Error("The skills CLI lock is corrupt; it cannot safely be updated."); }
  if (!isRecord(value) || value.version !== 3 || !isRecord(value.skills)) {
    throw new Error("The skills CLI lock has an unsupported format.");
  }
  return value as CliLock;
}

function parseCliSnapshot(snapshot: CliLockSnapshot): CliLock {
  return snapshot.identity === "missing" ? { version: 3, skills: {} } : parseCliLock(snapshot.content);
}

function assertOnlySelectedLockEntriesChanged(before: CliLock, after: CliLock, names: Set<string>, originalMissing: boolean): void {
  const { skills: beforeSkills, ...beforeRest } = before;
  const { skills: afterSkills, ...afterRest } = after;

  if (!originalMissing && !isDeepStrictEqual(beforeRest, afterRest)) throw new Error("The skills CLI changed unrelated lock data.");
  for (const key of new Set([...Object.keys(beforeSkills), ...Object.keys(afterSkills)])) {
    if (!names.has(key) && !isDeepStrictEqual(beforeSkills[key], afterSkills[key])) {
      throw new Error(`The skills CLI changed an unrelated lock entry: ${key}`);
    }
  }
}

async function snapshotInstallationLock(root: ApprovedSkillsRoot): Promise<CliTracking> {
  const lockPath = await cliLockPath(root.path);
  const scoped = lockPath === path.join(root.path, ".skills-manager", "skills", ".skill-lock.json");
  const snapshot = async (): Promise<CliTracking> => {
    await assertApprovedSkillsRoot(root);
    const current = await snapshotCliLock(lockPath);
    if (!scoped || current.identity !== "missing") return { snapshot: current };
    const inherited = await snapshotCliLock(path.join(path.dirname(root.path), ".skill-lock.json"));
    return { snapshot: current, inherited };
  };
  // Bootstrap owned state first so its creation cannot invalidate a missing-parent snapshot.
  return scoped ? withSkillsLock(root, snapshot) : snapshot();
}
async function pruneCliCatalog(snapshot: CliLockSnapshot, names: ReadonlySet<string>): Promise<string> {
  const before = parseCliSnapshot(snapshot);
  const selected = [...names].filter((name) => Object.hasOwn(before.skills, name));
  if (!selected.length) return snapshot.content;
  if (selected.some((name) => !validName(name) || name.startsWith("-"))) throw new Error("The CLI cannot safely select this tracking key.");
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "skills-manager-tracking-")));
  const identity = await directoryIdentity(workspace);
  try {
    await Promise.all(["home", "config", "cache", "data", "state", "tmp"].map((name) => mkdir(path.join(workspace, name))));
    await mkdir(path.join(workspace, "state", "skills"));
    await writeFile(path.join(workspace, "state", "skills", ".skill-lock.json"), snapshot.content);
    // Lock keys are native selectors even when the skill is already absent.
    // Never run host remove: it can delete every agent's canonical/shared copy.
    await runConfinedSkills(workspace, ["remove", ...selected, "-g", "-y", "--agent", "codex"]);
    const generated = await snapshotCliLock(path.join(workspace, "state", "skills", ".skill-lock.json"));
    if (generated.identity === "missing") throw new Error("The CLI did not publish its removal tracking.");
    const after = parseCliLock(generated.content);
    assertOnlySelectedLockEntriesChanged(before, after, new Set(selected), false);
    if (selected.some((name) => Object.hasOwn(after.skills, name))) throw new Error("The CLI did not remove the selected tracking key.");
    return generated.content;
  } finally { await removeDisposableTree(workspace, identity); }
}

async function globalTrackedPaths(name: string, entry: Record<string, unknown>): Promise<string[]> {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "skills-manager-global-list-")));
  const identity = await directoryIdentity(workspace);
  try {
    const state = path.join(workspace, "state");
    await mkdir(path.join(state, "skills"), { recursive: true });
    await writeFile(path.join(state, "skills", ".skill-lock.json"), JSON.stringify({ version: 3, skills: { [name]: entry } }));
    return await matchingGlobalSkillPaths(state, workspace);
  } finally { await removeDisposableTree(workspace, identity); }
}

async function inheritedLifecycleCatalog(root: ApprovedSkillsRoot): Promise<{ snapshot: CliLockSnapshot; lock: CliLock } | null> {
  const file = path.join(path.dirname(root.path), ".skill-lock.json");
  const entry = await lstat(file).catch((cause: unknown) => {
    if (isRecord(cause) && cause.code === "ENOENT") return null;
    throw cause;
  });
  // This is unowned evidence, never a publication destination or link authority.
  if (!entry?.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || entry.size > 1024 * 1024) return null;
  const snapshot = await snapshotCliLock(file);
  let value: unknown;
  try { value = JSON.parse(snapshot.content); } catch { return null; }
  if (!isRecord(value) || value.version !== 3 || !isRecord(value.skills)) return null;
  return { snapshot, lock: value as CliLock };
}

function restoreCliRecord(snapshot: CliLockSnapshot, name: string, entry: Record<string, unknown>, inherited?: CliLock): string {
  const current = parseCliSnapshot(snapshot);
  if (Object.hasOwn(current.skills, name)) {
    if (!isDeepStrictEqual(current.skills[name], entry)) throw new Error("A conflicting CLI source record already exists; refresh before enabling.");
    return snapshot.content;
  }
  // Transport the exact original record. Do not calculate a version/hash/ref or
  // invoke add, which would replace the original installation evidence.
  const baseline = snapshot.identity === "missing" && inherited ? inherited : current;
  return JSON.stringify({ ...baseline, skills: { ...baseline.skills, [name]: entry } }, null, 2) + "\n";
}

/** Native entry operations plus explicitly scoped CLI catalog bookkeeping. */
export async function changeSkillTracking(root: ApprovedSkillsRoot, name: string, expectedVersion: string, operation: "disable" | "enable" | "remove", expectedPath?: string): Promise<void> {
  if (!validName(name)) throw new Error("Invalid skill name.");
  const active = path.join(root.path, name), disabled = path.join(root.path, ".disabled_skills", name);
  const selected = operation === "enable" ? disabled : operation === "disable" ? active : expectedPath;
  if (selected !== active && selected !== disabled) throw new Error("Removal requires the exact selected skill path.");
  await withSkillsLock(root, async () => {
    if (await fingerprintSkill(root, name, selected) !== expectedVersion) throw new Error("Reviewed skill changed since confirmation.");
    const directories = await globalSkillDirectories();
    const ownPath = await cliLockPath(root.path), globalPath = globalCliLockPath();
    await withCliLocks([ownPath, globalPath], async () => {
      const placement = await globalCatalogUse(root, name, directories);
      const own = await snapshotCliLock(ownPath);
      const global = placement.authorized && ownPath !== globalPath ? await snapshotCliLock(globalPath) : ownPath === globalPath ? own : null;
      const inherited = own.identity === "missing" && ownPath !== globalPath ? await inheritedLifecycleCatalog(root) : null;
      const archive = await readSuspendedCliTracking(root, name);
      const rawMetadata = await readManagedMetadata(root.path, name, root);
      if (rawMetadata !== null) {
        const metadata: unknown = JSON.parse(rawMetadata);
        if (isRecord(metadata) && Object.hasOwn(metadata, "cliTracking") && !archive) throw new Error("Suspended CLI evidence is invalid; preserving the skill and metadata.");
      }
      const records: SuspendedCliRecord[] = [];
      const publications: CliLockPublication[] = [];
      const ownLock = inherited?.lock ?? parseCliSnapshot(own);
      const ownEntry = ownLock.skills[name];
      const globalEntry = global ? parseCliSnapshot(global).skills[name] : undefined;
      const matching = operation !== "enable" && isRecord(globalEntry) ? await globalTrackedPaths(name, globalEntry) : [];
      const use = matching.length ? await globalCatalogUse(root, name, directories, matching) : placement;
      const addPublication = (snapshot: CliLockSnapshot, content: string): void => {
        if (content !== snapshot.content) publications.push({ snapshot, content });
      };
      let metadata: string | null | undefined;
      if (operation === "enable") {
        for (const record of archive?.records ?? []) {
          if (record.scope === "global" && use.authorized && global) addPublication(global, restoreCliRecord(global, name, record.entry));
        }
        if (ownPath !== globalPath) {
          const record = archive?.records.find((item) => item.scope === "root") ?? archive?.records[0];
          if (record) addPublication(own, restoreCliRecord(own, name, record.entry, inherited?.lock));
        }
        metadata = archive ? await suspendedCliMetadata(root, name, []) : undefined;
      } else {
        if (isRecord(ownEntry)) records.push({ scope: ownPath === globalPath ? "global" : "root", entry: ownEntry });
        if (isRecord(globalEntry) && ownPath !== globalPath) records.push({ scope: "global", entry: globalEntry });
        if (Object.hasOwn(ownLock.skills, name) && (ownPath !== globalPath || !use.otherActive)) {
          addPublication(own, await pruneCliCatalog(inherited?.snapshot ?? own, new Set([name])));
        }
        if (global && ownPath !== globalPath && Object.hasOwn(parseCliSnapshot(global).skills, name) && !use.otherActive) {
          addPublication(global, await pruneCliCatalog(global, new Set([name])));
        }
        if (operation === "disable") metadata = records.length ? await suspendedCliMetadata(root, name, records) : undefined;
      }
      if (inherited && !isDeepStrictEqual(await snapshotCliLock(inherited.snapshot.path), inherited.snapshot)) throw new Error("Inherited CLI evidence changed; refresh before changing the skill.");
      if (operation === "remove") await deleteReviewedSkill(root, name, selected, expectedVersion, { locks: publications });
      else await moveReviewedSkill(root, name, expectedVersion, operation, { metadata, locks: publications });
    });
  });
}
async function prepareTrackingPublication(root: ApprovedSkillsRoot, imports: PendingImport[], tracking: CliTracking, generatedText: string, suspendedNames: ReadonlySet<string> = new Set()): Promise<Array<CliTracking & { content: string }>> {
  const disabled = imports.filter((entry) => path.dirname(entry.destination) === path.join(root.path, ".disabled_skills"));
  if (!disabled.length && !suspendedNames.size) return [{ ...tracking, content: generatedText }];
  const generated = parseCliLock(generatedText), original = parseCliSnapshot(tracking.snapshot);
  const globalPath = globalCliLockPath(), ownGlobal = tracking.snapshot.path === globalPath;
  const directories = await globalSkillDirectories();
  const pruneOwn = new Set<string>(), pruneGlobal = new Set<string>();
  let global: CliLockSnapshot | undefined;
  for (const name of suspendedNames) {
    if (imports.some((item) => item.name === name)) continue;
    if (Object.hasOwn(original.skills, name)) generated.skills[name] = original.skills[name];
    else pruneOwn.add(name);
  }
  for (const item of disabled) {
    const raw = generated.skills[item.name];
    if (!isRecord(raw)) throw new Error("The CLI did not retain the disabled skill's source evidence.");
    const metadata = await readManagedMetadata(root.path, item.name, root);
    if (item.expectedMetadata !== undefined && metadata !== item.expectedMetadata) throw new Error("Suspended source metadata changed during preparation.");
    const archive = await readSuspendedCliTracking(root, item.name);
    const placement = await globalCatalogUse(root, item.name, directories);
    if (!ownGlobal && placement.authorized) global ??= await snapshotCliLock(globalPath);
    const live = ownGlobal ? original.skills[item.name] : global ? parseCliSnapshot(global).skills[item.name] : undefined;
    const matching = placement.authorized && isRecord(live) ? await globalTrackedPaths(item.name, live) : [];
    const use = matching.length ? await globalCatalogUse(root, item.name, directories, matching) : placement;
    const scopes = new Set<"root" | "global">((archive?.records ?? []).map((record) => record.scope));
    scopes.add(ownGlobal ? "global" : "root");
    if (use.authorized) scopes.add("global");
    item.metadata = (await suspendedCliMetadata(root, item.name, [...scopes].map((scope) => ({ scope, entry: raw })), item.metadata ?? metadata ?? undefined))!;
    if (ownGlobal && use.otherActive && Object.hasOwn(original.skills, item.name)) {
      // The generated record belongs to the disabled copy, not another live
      // agent's installation. Preserve that live copy's opaque record verbatim.
      generated.skills[item.name] = original.skills[item.name];
    } else pruneOwn.add(item.name);
    if (global && use.authorized && !use.otherActive && Object.hasOwn(parseCliSnapshot(global).skills, item.name)) pruneGlobal.add(item.name);
  }
  let content = JSON.stringify(generated, null, 2) + "\n";
  if (pruneOwn.size) content = await pruneCliCatalog({ ...tracking.snapshot, identity: "prepared", content }, pruneOwn);
  const publications: Array<CliTracking & { content: string }> = [{ ...tracking, content }];
  if (global && pruneGlobal.size) publications.push({ snapshot: global, content: await pruneCliCatalog(global, pruneGlobal) });
  return publications;
}



export async function prepareSourceChange(approved: ApprovedSkillsRoot, source: string, target?: Skill, expected?: { ref?: string }): Promise<PreparedSkillChange> {
  await assertApprovedSkillsRoot(approved);
  const root = approved.path;
  const selected = target;
  if (selected) {
    const expectedPath = selected.enabled ? path.join(root, selected.name) : path.join(root, ".disabled_skills", selected.name);
    if (!validName(selected.name) || selected.orphaned || selected.entryKind !== "directory" || selected.path !== expectedPath
      || selected.id !== JSON.stringify([root, path.relative(root, expectedPath)])) {
      throw new Error("The selected skill no longer identifies a replaceable directory.");
    }
    await fingerprintSkill(approved, selected.name, expectedPath);
  }
  const originalMetadata = selected ? await readManagedMetadata(root, selected.name, approved) : undefined;
  const resolvedSource = await sourceForSandbox(source);
  const tracking = resolvedSource.localSource ? undefined : await snapshotInstallationLock(approved);
  const lockSnapshot = tracking?.inherited ?? tracking?.snapshot;
  const originalLock = lockSnapshot ? parseCliSnapshot(lockSnapshot) : undefined;
  // Fail before creating a workspace if the native safety boundary is unavailable.
  await assertApprovedSkillsRoot(approved);
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "skills-manager-upstream-")));
  let workspaceIdentity: string;
  try { workspaceIdentity = await directoryIdentity(workspace); }
  catch (error) {
    try { await rmdir(workspace); }
    catch (cleanup) { throw new Error(`Cannot identify temporary workspace; cleanup failed: ${String(cleanup)}`); }
    throw error;
  }
  const internal: Pending = { root: { ...approved }, workspace, workspaceIdentity, imports: [], consumed: false };
  try {
    await Promise.all(["home", "config", "cache", "data", "state", "tmp"].map((name) => mkdir(path.join(workspace, name))));
    if (lockSnapshot?.content) {
      await mkdir(path.join(workspace, "state", "skills"));
      await writeFile(path.join(workspace, "state", "skills", ".skill-lock.json"), lockSnapshot.content);
    }
    const args = ["add", resolvedSource.argument, "-g", "-y", "--agent", "codex", "--copy", "--json", "--full-depth"];
    const selector = selected ? replacementSkillArgument(source, selected.name, resolvedSource.localSource) : null;
    if (selector !== null) args.push("--skill", selector);
    const output = await runConfinedSkills(workspace, args, resolvedSource.localSource);
    if (hasUnsafeLinkDiagnostic(output.stderr)) {
      throw new Error("The confined installer skipped an unsafe source link.");
    }
    let result: unknown;
    try { result = JSON.parse(output.stdout); } catch { throw new Error("The installer returned invalid JSON."); }
    if (!Array.isArray(result) || result.length === 0 || result.some((item) => !isRecord(item) || item.status !== "installed" || typeof item.name !== "string" || typeof item.path !== "string" || typeof item.source !== "string")) {
      throw new Error("The installer did not produce a complete successful installation.");
    }
    if (selected && result.length !== 1) throw new Error("A replacement must produce exactly one staged skill.");
    const stagedRoot = path.join(workspace, "home", ".agents", "skills");
    const stagedFiles = await textFiles(stagedRoot);
    const stagedNames = new Set<string>();
    for (const filename of stagedFiles.keys()) {
      const separator = filename.indexOf("/");
      if (separator <= 0) throw new Error("Installer placed a file outside a staged skill.");
      stagedNames.add(filename.slice(0, separator));
    }
    if (stagedNames.size !== result.length) throw new Error("Installer results do not match the staged skills.");
    const stagedLockSnapshot = await snapshotCliLock(path.join(workspace, "state", "skills", ".skill-lock.json"));
    const lockText = stagedLockSnapshot.identity === "missing" ? undefined : stagedLockSnapshot.content;
    const stageLock = lockText === undefined ? null : parseCliLock(lockText);
    const changes: PreparedSkillChange["changes"] = [];
    const seen = new Set<string>();
    for (const item of result) {
      if (!isRecord(item) || typeof item.name !== "string" || typeof item.path !== "string" || typeof item.source !== "string") throw new Error("Invalid installer result.");
      const reported = item.path.replaceAll("\\", "/");
      const stagedName = path.posix.basename(reported);
      if (!validName(stagedName) || seen.has(stagedName) || !stagedNames.has(stagedName)) {
        throw new Error("Installer returned an unsafe or duplicate staged skill.");
      }
      seen.add(stagedName);
      const expectedReportedRoot = process.platform === "linux" ? "/workspace/home/.agents/skills" : stagedRoot;
      if (reported !== `${expectedReportedRoot}/${stagedName}`) throw new Error("Installer output escaped the staging directory.");
      const staged = path.join(stagedRoot, stagedName);
      const name = selected?.name ?? stagedName;
      if (lockSnapshot && item.name !== name) {
        throw new Error(`The CLI tracks this skill as "${item.name}", not "${name}". Add it under its normal name instead of replacing a differently named skill.`);
      }
      const destination = selected && !selected.enabled ? path.join(root, ".disabled_skills", name) : path.join(root, name);
      if (!selected && (await exists(path.join(root, name)) || await exists(path.join(root, ".disabled_skills", name)))) {
        throw new Error(`Destination already exists: ${destination}`);
      }
      const stagedVersion = await fingerprintTree(staged);
      const stagedContent = await fingerprintContents(staged);
      const after = await textFiles(staged);
      if (!after.has("SKILL.md")) throw new Error(`Staged skill has no SKILL.md: ${name}`);
      const original = selected ? await approvedTextFiles(approved, name, destination) : undefined;
      const expectedVersion = original?.version;
      const before = original?.files ?? new Map<string, string>();
      const priorReceipt = selected ? await matchUpstreamReceipt(root, destination, name, approved) : null;
      const review = reviewFiles(before, after);
      if (await fingerprintTree(staged) !== stagedVersion || (selected && await fingerprintSkill(approved, name, destination) !== expectedVersion)) {
        throw new Error("Skill changed while preparing its review; retry.");
      }
      let entry = stagedLockEntry(stageLock, item.name);
      const validStagedEntry = entry && validSourceEntry(entry) && matchesStagedSource(entry, item.source, source);
      if (expected && (!validStagedEntry || entry?.ref !== expected.ref)) {
        throw new Error("The staged source ref does not match the recorded ref.");
      }
      if (resolvedSource.localSource) {
        entry = { ...explicitSourceEntry(source, resolvedSource.localSource), skillPath: entry?.skillPath ?? "" };
      } else if (!validStagedEntry) {
        throw new Error("The skills CLI did not record the installed source in its lock.");
      }
      if (!entry || !validSourceEntry(entry)) throw new Error("The installer reported unsupported or unsafe source metadata.");
      if (priorReceipt?.entry.sourceUrl === entry.sourceUrl) entry.installedAt = priorReceipt.entry.installedAt;
      const historicalBaseline = selected ? priorReceipt?.historicalBaseline ?? "unknown" : "none";
      const rootIdentity = await physicalRootIdentity(approved);
      const metadata = JSON.stringify({ version: 2, root, rootIdentity, name, fingerprint: stagedContent, historicalBaseline, entry });
      internal.imports.push({ name, staged, stagedVersion, destination, expectedVersion, metadata, expectedMetadata: originalMetadata });
      changes.push({ name, destination, enabled: selected?.enabled ?? true, files: [...after.keys()], action: selected ? "replace" : "install", review });
    }
    if (tracking && lockSnapshot && originalLock) {
      if (lockText === undefined || !stageLock) throw new Error("The skills CLI did not write its installation lock.");
      const updatedLock = parseCliLock(lockText);
      assertOnlySelectedLockEntriesChanged(originalLock, updatedLock, seen, lockSnapshot.identity === "missing");
      internal.cliLocks = await prepareTrackingPublication(approved, internal.imports, tracking, lockText);
    }
    const prepared: PreparedSkillChange = { kind: selected ? "update" : "add", skillsDir: root, source, changes, workspace };
    for (const change of changes) { Object.freeze(change.files); Object.freeze(change); }
    Object.freeze(changes);
    Object.freeze(prepared);
    pending.set(prepared, internal);
    return prepared;
  } catch (error) {
    try { await cleanupWorkspace(internal); }
    catch (cleanup) { throw new Error(`${error instanceof Error ? error.message : String(error)} Cleanup failed: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`); }
    throw error;
  }
}

export async function prepareAdd(root: ApprovedSkillsRoot, source: string): Promise<PreparedSkillChange> {
  return prepareSourceChange(root, source);
}

/** The CLI determines updates in a disposable workspace; only its artifacts are published. */
export async function prepareCliUpdates(approved: ApprovedSkillsRoot, skills: readonly Skill[]): Promise<PreparedSkillChange> {
  await assertApprovedSkillsRoot(approved);
  const tracking = await snapshotInstallationLock(approved);
  const snapshot = tracking.inherited ?? tracking.snapshot;
  const originalLock = parseCliSnapshot(snapshot);
  let seedLock = originalLock;
  const failed: NonNullable<PreparedSkillChange["failed"]> = [];
  const selected: Array<{ skill: Skill; version: string; document: Buffer; metadata: string | null }> = [];
  const names = new Set<string>();
  const suspendedNames = new Set<string>();
  for (const skill of skills) {
    try {
      const expectedPath = skill.enabled ? path.join(approved.path, skill.name) : path.join(approved.path, ".disabled_skills", skill.name);
      if (!validName(skill.name) || skill.name.startsWith("-") || skill.name.trim() !== skill.name
        || /[\u0080-\u009f]/.test(skill.name) || skill.orphaned || skill.entryKind !== "directory"
        || skill.path !== expectedPath || skill.id !== JSON.stringify([approved.path, path.relative(approved.path, expectedPath)])) {
        throw new Error("The selected skill no longer identifies a safe directory.");
      }
      if (names.has(skill.name.toLowerCase())) throw new Error("Multiple selected skill names are ambiguous to the CLI.");
      names.add(skill.name.toLowerCase());
      const metadata = await readManagedMetadata(approved.path, skill.name, approved);
      const archive = skill.enabled ? null : await readSuspendedCliTracking(approved, skill.name);
      const record = archive?.records.find((item) => item.scope === (tracking.snapshot.path === globalCliLockPath() ? "global" : "root")) ?? archive?.records[0];
      const entry = record?.entry ?? originalLock.skills[skill.name];
      const claim = await readExternalClaim(approved.path, skill.path, skill.name, approved);
      if (!isRecord(entry) || !claim || claim.sourceType === "local") {
        throw new Error("The skills CLI does not track this remote skill. Review a replacement to associate it.");
      }
      const comparable = cliSourceEntry(entry);
      if (!skill.lockEntry || !isDeepStrictEqual(claim, skill.lockEntry) || !isDeepStrictEqual(comparable, claim)) {
        throw new Error("The saved source changed since selection. Refresh before updating.");
      }
      if (entry.installMode === "link") {
        throw new Error("The CLI link install mode cannot safely publish a temporary checkout.");
      }
      const version = await fingerprintSkill(approved, skill.name, skill.path);
      const document = await readSkillPath(approved.path, path.join(path.relative(approved.path, skill.path), "SKILL.md"),
        { expectedRoot: approved });
      if (document.kind !== "file" || document.truncated || await fingerprintSkill(approved, skill.name, skill.path) !== version) {
        throw new Error("The skill changed while preparing the CLI update.");
      }
      if (record) {
        seedLock = { ...seedLock, skills: { ...seedLock.skills, [skill.name]: record.entry } };
        suspendedNames.add(skill.name);
      }
      selected.push({ skill, version, document: document.content, metadata });
    } catch (error) {
      failed.push({ id: skill.id, name: skill.name, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  await assertApprovedSkillsRoot(approved);
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "skills-manager-update-")));
  let workspaceIdentity: string;
  try { workspaceIdentity = await directoryIdentity(workspace); }
  catch (error) {
    try { await rmdir(workspace); }
    catch (cleanup) { throw new Error(`Cannot identify temporary workspace; cleanup failed: ${String(cleanup)}`); }
    throw error;
  }
  const internal: Pending = { root: { ...approved }, workspace, workspaceIdentity, imports: [], consumed: false };
  try {
    await Promise.all(["home", "config", "cache", "data", "state", "tmp"].map((name) => mkdir(path.join(workspace, name))));
    const stagedRoot = path.join(workspace, "home", ".agents", "skills");
    await mkdir(stagedRoot, { recursive: true });
    await mkdir(path.join(workspace, "home", ".codex"));
    await mkdir(path.join(workspace, "state", "skills"));
    if (seedLock !== originalLock || snapshot.content) await writeFile(path.join(workspace, "state", "skills", ".skill-lock.json"), seedLock === originalLock ? snapshot.content : JSON.stringify(seedLock));
    for (const { skill, document } of selected) {
      const staged = path.join(stagedRoot, skill.name);
      await mkdir(staged);
      await writeFile(path.join(staged, "SKILL.md"), document);
    }
    const confirmed = new Set<string>();
    if (selected.length) {
      const result = await runConfinedSkills(workspace, ["update", "-g", "-y", ...selected.map(({ skill }) => skill.name)]);
      const output = result.stdout.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r/g, "\n");
      const errors = new Map<string, string>();
      const checkedSources = new Set<string>();
      let current: string | undefined;
      for (const line of output.split("\n").map((value) => value.trim())) {
        if (line.startsWith("Checking skills from source: ")) checkedSources.add(line.slice("Checking skills from source: ".length));
        if (line.startsWith("• ")) {
          const label = line.slice(2).split(" (", 1)[0];
          for (const { skill } of selected) {
            if (label === skill.name || label.split(", ").includes(skill.name)) errors.set(skill.name, line);
          }
        }
        const starting = selected.find(({ skill }) => line === `Updating ${skill.name}…`);
        if (starting) current = starting.skill.name;
        const cannotUpdate = selected.find(({ skill }) => line.startsWith(`✗ Cannot update ${skill.name}:`));
        if (cannotUpdate) {
          errors.set(cannotUpdate.skill.name, line.replace(/^✗\s*/, ""));
        } else if (line.startsWith("✗ Failed to check skills from ")) {
          const source = line.slice("✗ Failed to check skills from ".length);
          for (const { skill } of selected) {
            const entry = skill.lockEntry;
            if (entry?.source === source || (isRecord(entry) && entry.sourceBaseUrl === source)) errors.set(skill.name, line);
          }
        } else if (current && /^✗\s/.test(line)) {
          errors.set(current, line.replace(/^✗\s*/, ""));
        }
        for (const { skill } of selected) if (line === `✓ Updated ${skill.name}`) confirmed.add(skill.name);
      }
      if (hasUnsafeLinkDiagnostic(result.stderr)) {
        for (const { skill } of selected) errors.set(skill.name, "The CLI skipped an unsafe source link.");
      }
      const batchFinished = output.includes("All global skills are up to date")
        || /^✓ Updated [1-9]\d* skill\(s\)\s*$/m.test(output);
      for (const { skill } of selected) {
        const reason = errors.get(skill.name);
        const entry = skill.lockEntry;
        const checked = !!entry && (checkedSources.has(entry.source)
          || (isRecord(entry) && typeof entry.sourceBaseUrl === "string" && checkedSources.has(entry.sourceBaseUrl)));
        if (reason || (!confirmed.has(skill.name) && !(batchFinished && checked))) {
          confirmed.delete(skill.name);
          failed.push({ id: skill.id, name: skill.name, reason: reason ?? "The skills CLI did not confirm whether this skill was updated or current." });
        }
      }
    }
    for (const item of await readdir(stagedRoot)) {
      if (!selected.some(({ skill }) => skill.name === item)) throw new Error(`The skills CLI wrote an unselected destination: ${item}`);
    }
    const changes: PreparedSkillChange["changes"] = [];
    if (confirmed.size) {
      const generatedSnapshot = await snapshotCliLock(path.join(workspace, "state", "skills", ".skill-lock.json"));
      if (generatedSnapshot.identity === "missing") throw new Error("The skills CLI did not write its update lock.");
      const lockText = generatedSnapshot.content;
      const generated = parseCliLock(lockText);
      assertOnlySelectedLockEntriesChanged(seedLock, generated, confirmed, snapshot.identity === "missing");
      for (const { skill, version, metadata } of selected) {
        if (!confirmed.has(skill.name)) continue;
        if (!isRecord(generated.skills[skill.name])) throw new Error(`The CLI did not track the updated skill: ${skill.name}`);
        const staged = path.join(stagedRoot, skill.name);
        const stagedVersion = await fingerprintTree(staged);
        const entries = await listSkillPaths(staged, { includeHidden: true });
        if (!entries.some((entry) => entry.path === "SKILL.md" && entry.kind === "file")
          || entries.some((entry) => entry.kind === "symlink")) throw new Error(`The CLI produced an unsafe skill: ${skill.name}`);
        if (await fingerprintTree(staged) !== stagedVersion || await fingerprintSkill(approved, skill.name, skill.path) !== version) {
          throw new Error("The skill changed while preparing the CLI update.");
        }
        internal.imports.push({ name: skill.name, staged, stagedVersion, destination: skill.path, expectedVersion: version, expectedMetadata: metadata });
        changes.push({ name: skill.name, destination: skill.path, enabled: skill.enabled,
          files: entries.filter((entry) => entry.kind === "file").map((entry) => entry.path), action: "replace", review: "" });
      }
      internal.cliLocks = await prepareTrackingPublication(approved, internal.imports, tracking, lockText, suspendedNames);
    }
    const source = selected.length === 1 ? selected[0].skill.lockEntry!.sourceUrl : "multiple sources";
    const prepared: PreparedSkillChange = { kind: "update", skillsDir: approved.path, source, changes, failed, workspace };
    for (const change of changes) { Object.freeze(change.files); Object.freeze(change); }
    for (const failure of failed) Object.freeze(failure);
    Object.freeze(changes);
    Object.freeze(failed);
    Object.freeze(prepared);
    pending.set(prepared, internal);
    return prepared;
  } catch (error) {
    try { await cleanupWorkspace(internal); }
    catch (cleanup) { throw new Error(`${error instanceof Error ? `${error.message} ` : String(error)}Cleanup failed: ${cleanup instanceof Error ? cleanup.message : String(cleanup)}`); }
    throw error;
  }
}


/** Applies only the prepared and explicitly approved content, with a recoverable per-skill journal. */
export async function applyPreparedChange(change: PreparedSkillChange): Promise<void> {
  const item = pending.get(change);
  if (!item || item.consumed) throw new Error("Prepared change is unavailable or has already been consumed.");
  item.consumed = true;
  let failure: unknown;
  const applied: string[] = [];
  try {
    await withSkillsLock(item.root, async () => {
      const globalPath = globalCliLockPath();
      await withCliLocks([globalPath, ...(item.cliLocks ?? []).map(({ snapshot }) => snapshot.path)], async () => {
      for (const publication of item.cliLocks ?? []) {
        const current = await snapshotCliLock(publication.snapshot.path);
        if (!isDeepStrictEqual(current, publication.snapshot)) throw new Error("The skills CLI lock changed since preparation.");
        if (publication.inherited
          && !isDeepStrictEqual(await snapshotCliLock(publication.inherited.path), publication.inherited)) {
          throw new Error("The inherited skills CLI lock changed since preparation.");
        }
      }
      for (const entry of item.imports) {
        if (entry.expectedMetadata !== undefined && await readManagedMetadata(item.root.path, entry.name, item.root) !== entry.expectedMetadata) {
          throw new Error(`Saved source metadata changed after preparation: ${entry.name}`);
        }
        if (await fingerprintTree(entry.staged) !== entry.stagedVersion) throw new Error(`Staged skill changed after review: ${entry.name}`);
        if (entry.expectedVersion !== undefined) {
          if (await fingerprintSkill(item.root, entry.name, entry.destination) !== entry.expectedVersion) throw new Error(`Existing skill changed after review: ${entry.destination}`);
        } else if (await exists(path.join(item.root.path, entry.name)) || await exists(path.join(item.root.path, ".disabled_skills", entry.name))) {
          throw new Error(`Destination already exists: ${entry.destination}`);
        }
      }
      // No-op global plans remain read guards, but cannot grant recovery write
      // authority. Preserve host bytes instead of journaling formatting changes.
      const noOpGlobal = item.cliLocks?.findIndex(({ snapshot, content }) => snapshot.path === globalPath
        && isDeepStrictEqual(parseCliSnapshot(snapshot).skills, parseCliLock(content).skills)) ?? -1;
      const publications = noOpGlobal < 0 ? item.cliLocks : item.cliLocks!.filter((_, index) => index !== noOpGlobal);
      for (const entry of item.imports) {
        await importSkill(item.root, entry.name, entry.staged, {
          replace: entry.expectedVersion !== undefined, expectedPath: entry.expectedVersion === undefined ? undefined : entry.destination,
          expectedVersion: entry.expectedVersion, expectedStagedVersion: entry.stagedVersion, metadata: entry.metadata,
          cliLocks: entry === item.imports.at(-1) ? publications : undefined,
        });
        applied.push(entry.destination);
      }
      });
    });
  } catch (error) { failure = error; }
  try {
    await cleanupWorkspace(item);
    pending.delete(change);
  } catch (error) {
    failure = new Error(`${failure instanceof Error ? `${failure.message} ` : ""}Temporary workspace cleanup failed at ${item.workspace}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (failure) throw new Error(`${failure instanceof Error ? failure.message : String(failure)}${applied.length ? ` Already applied: ${applied.join(", ")}` : ""}`);
}

export async function discardPreparedChange(change: PreparedSkillChange): Promise<void> {
  const item = pending.get(change);
  if (!item) return;
  await cleanupWorkspace(item);
  pending.delete(change);
}
