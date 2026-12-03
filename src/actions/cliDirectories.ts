import { execFile } from "node:child_process";
import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isRecord } from "../state/validation.js";

async function sdkJson(source: string, overrides?: NodeJS.ProcessEnv, maxBuffer = 128 * 1024): Promise<unknown> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides, NODE_DISABLE_COMPILE_CACHE: "1", DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1" };
  delete env.NODE_OPTIONS;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", source], {
    encoding: "utf8", timeout: 5_000, maxBuffer, env,
  });
  return JSON.parse(stdout);
}
function sdkPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((directory) => typeof directory !== "string" || !path.isAbsolute(directory))) {
    throw new Error("The skills backend returned invalid global paths.");
  }
  return value as string[];
}

/** Read the installed SDK registry in the current HOME/XDG context, not its cached home. */
export async function globalSkillDirectories(): Promise<string[]> {
  const source = `import {getSupportedAgents} from ${JSON.stringify(import.meta.resolve("skills"))};process.stdout.write(JSON.stringify(getSupportedAgents().map(agent=>agent.globalSkillsDir).filter(Boolean)));`;
  const directories = sdkPaths(await sdkJson(source));
  // Canonical storage is scanned separately, even when the universal agent
  // advertises a different XDG/config directory. This does not scan skill bodies.
  return [...new Set([path.join(homedir(), ".agents", "skills"), ...directories as string[]])];
}

/** A one-record disposable catalog delegates name matching and metadata parsing to the SDK. */
export async function matchingGlobalSkillPaths(stateHome: string, cwd: string): Promise<string[]> {
  const source = `import {listSkills} from ${JSON.stringify(import.meta.resolve("skills"))};const result=await listSkills({scope:"global",cwd:${JSON.stringify(cwd)}});process.stdout.write(JSON.stringify([...new Set(result.skills.filter(skill=>skill.status==="tracked"||skill.status==="modified").flatMap(skill=>[skill.path,...skill.targets.map(target=>target.path)]))]));`;
  return sdkPaths(await sdkJson(source, { XDG_STATE_HOME: stateHome }, 2 * 1024 * 1024));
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
