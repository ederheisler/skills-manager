import { lstat, readFile, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { documentedSkillsDirectories } from "../onboarding.js";
import { isRecord } from "../state/validation.js";

/** Known agent skill directories in the current HOME context. */
export async function globalSkillDirectories(): Promise<string[]> {
  return [...new Set(documentedSkillsDirectories().map((entry) => entry.path))];
}

/** Global directories that contain a directory for a name tracked in the lock under `stateHome`. */
export async function matchingGlobalSkillPaths(stateHome: string, _cwd: string): Promise<string[]> {
  let names: string[] = [];
  try {
    const lock: unknown = JSON.parse(await readFile(path.join(stateHome, "skills", ".skill-lock.json"), "utf8"));
    if (isRecord(lock) && isRecord(lock.skills)) names = Object.keys(lock.skills);
  } catch { /* no readable lock: nothing tracked */ }
  const results: string[] = [];
  for (const directory of await globalSkillDirectories()) {
    for (const name of names) {
      const skillPath = path.join(directory, name);
      try {
        if ((await stat(skillPath)).isDirectory()) results.push(skillPath);
      } catch { /* not installed here */ }
    }
  }
  return results;
}

async function optionalRealpath(file: string): Promise<string | null> {
  try { return await realpath(file); }
  catch (cause) {
    if (isRecord(cause) && (cause.code === "ENOENT" || cause.code === "ENOTDIR" || cause.code === "ELOOP")) return null;
    throw cause;
  }
}

async function referencesEntry(file: string, selected: readonly string[]): Promise<boolean> {
  let current = path.parse(file).root, links = 0;
  const pending = [{ parts: file.slice(current.length).split(path.sep), index: 0 }];
  while (pending.length) {
    const frame = pending[pending.length - 1]!;
    if (frame.index === frame.parts.length) { pending.pop(); continue; }
    const part = frame.parts[frame.index++]!;
    if (!part || part === ".") continue;
    if (part === "..") { current = path.dirname(current); continue; }
    current = path.join(current, part);
    if (selected.some((entry) => current === entry || current.startsWith(entry + path.sep))) return true;
    const entry = await lstat(current).catch((cause: unknown) => {
      if (isRecord(cause) && (cause.code === "ENOENT" || cause.code === "ENOTDIR")) return null;
      throw cause;
    });
    if (!entry) return false;
    if (entry.isSymbolicLink()) {
      if (++links > 64) throw new Error("A global skill link chain is too deep to validate.");
      const target = await readlink(current), absolute = path.parse(target).root;
      current = absolute || path.dirname(current);
      pending.push({ parts: target.slice(absolute.length).split(path.sep), index: 0 });
    }
  }
  return false;
}

/** Prove selected-key global authority without following any link for a write. */
export async function globalCatalogUse(root: { path: string }, name: string, directories: readonly string[], matchingPaths: readonly string[] = []): Promise<{ authorized: boolean; otherActive: boolean }> {
  const selected = [path.join(root.path, name), path.join(root.path, ".disabled_skills", name)];
  let authorized = false;
  for (const directory of directories) {
    if (await optionalRealpath(directory) === root.path
      || await referencesEntry(path.join(directory, name, "SKILL.md"), selected)) {
      authorized = true;
      break;
    }
  }
  for (const directory of matchingPaths) {
    const skill = path.join(directory, "SKILL.md");
    if (await referencesEntry(skill, selected)) continue;
    try {
      if ((await stat(skill)).isFile()) return { authorized, otherActive: true };
    } catch (cause) {
      if (!isRecord(cause) || !["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(String(cause.code))) throw cause;
    }
  }
  return { authorized, otherActive: false };
}
