import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const temporaryRoots: string[] = [];
const loader = import.meta.resolve("tsx");
const modules = Object.fromEntries([
  ["boundary", "actions/boundary"],
  ["toggle", "actions/toggle"],
  ["remove", "actions/remove"],
  ["repo", "state/repo"],
  ["provenance", "state/upstreamProvenance"],
].map(([name, module]) => [name, new URL(`../src/${module}.ts`, import.meta.url).href]));
const skillsModule = import.meta.resolve("skills");
const skillText = "---\nname: foo\ndescription: Private lifecycle fixture\n---\n\nOriginal instructions.\n";
// v3 permits an empty skillFolderHash (the CLI also writes it when unavailable).
// These fields are opaque tracking data, not a locally invented version or hash.
const originalRecord = {
  source: "fixture/skills",
  sourceType: "github",
  sourceUrl: "https://github.com/fixture/skills",
  skillPath: "skills/foo/SKILL.md",
  skillFolderHash: "",
  installedAt: "2026-01-02T03:04:05.000Z",
  updatedAt: "2026-02-03T04:05:06.000Z",
  futureCliField: { channel: "stable", values: ["keep", 7, null], nested: { enabled: true } },
};
const unrelatedRecord = {
  ...originalRecord,
  source: "fixture/unrelated",
  sourceUrl: "https://github.com/fixture/unrelated",
  skillPath: "skills/unrelated/SKILL.md",
  futureCliField: { untouched: [false, "unrelated"] },
};
const originalCatalog = {
  version: 3,
  skills: { foo: originalRecord, unrelated: unrelatedRecord },
  dismissed: { "fixture-prompt": true },
  lastSelectedAgents: ["universal"],
  futureCatalogField: { preserve: "catalog metadata" },
};
const withoutFoo = { ...originalCatalog, skills: { unrelated: unrelatedRecord } };

interface Fixture {
  base: string;
  home: string;
  skills: string;
  otherAgent: string;
  catalog: string;
  env: NodeJS.ProcessEnv;
}
interface ScannedSkill {
  name: string;
  enabled: boolean;
  path: string;
  orphaned: boolean;
  lockEntry: { source: string } | null;
}

// A new process imports both the application and the actual installed CLI only
// after HOME/XDG are private: supported agent paths are cached at module load.
const child = `
  import { mkdir, writeFile } from "node:fs/promises";
  import { dirname, join } from "node:path";
  const request = JSON.parse(process.argv[1]);
  const modules = JSON.parse(process.argv[2]);
  const boundary = await import(modules.boundary);
  let result = null;
  if (request.action === "agents") {
    const { getSupportedAgents } = await import(process.argv[3]);
    result = getSupportedAgents();
  } else if (request.action === "list") {
    const { listSkills } = await import(process.argv[3]);
    result = await listSkills({ scope: "global", cwd: process.cwd() });
  } else if (request.action === "scan") {
    const { scanSkills } = await import(modules.repo);
    result = await scanSkills(request.root);
  } else {
    const root = await boundary.approveSkillsRoot(request.root);
    if (request.action === "seed") {
      const { cliLockPath } = await import(modules.provenance);
      result = await boundary.withSkillsLock(root, async () => {
        const catalog = await cliLockPath(root.path);
        await mkdir(dirname(catalog), { recursive: true });
        await writeFile(catalog, request.content);
        return catalog;
      });
    } else {
      const entry = request.disabled ? join(root.path, ".disabled_skills", "foo") : join(root.path, "foo");
      const version = await boundary.fingerprintTree(entry);
      if (request.action === "remove") {
        const { removeManagedSkill } = await import(modules.remove);
        await removeManagedSkill(root, "foo", entry, version);
      } else {
        const { disableSkill, enableSkill } = await import(modules.toggle);
        await (request.action === "enable" ? enableSkill : disableSkill)(root, "foo", version);
      }
    }
  }
  console.log(JSON.stringify(result));
`;

async function invoke<T = null>(fixture: Fixture, action: string, root = fixture.skills, extra: Record<string, unknown> = {}): Promise<T> {
  const { stdout } = await run(process.execPath, [
    "--import", loader, "--input-type=module", "-e", child,
    JSON.stringify({ action, root, ...extra }), JSON.stringify(modules), skillsModule,
  ], { cwd: fixture.base, env: fixture.env, timeout: 20_000, maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout.trim()) as T;
}

async function writeCatalog(file: string, catalog = originalCatalog): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(catalog, null, 2)}\n`);
}

async function readCatalog(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, "utf8"));
}

async function putSkill(directory: string, text = skillText): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "SKILL.md"), text);
}

async function missing(file: string): Promise<void> {
  await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
}

async function fixture(xdg = true): Promise<Fixture> {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "skills-tracking-lifecycle-")));
  temporaryRoots.push(base);
  const home = path.join(base, "home");
  const skills = path.join(home, ".agents", "skills");
  const state = path.join(base, "state");
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: path.join(base, "config"),
    XDG_CACHE_HOME: path.join(base, "cache"),
    XDG_DATA_HOME: path.join(base, "data"),
    TMPDIR: path.join(base, "tmp"),
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    CI: "1", NO_COLOR: "1", FORCE_COLOR: "0",
    DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1", NODE_DISABLE_COMPILE_CACHE: "1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0", LANG: "C.UTF-8",
  };
  if (xdg) env.XDG_STATE_HOME = state;
  await Promise.all([skills, state, env.XDG_CONFIG_HOME!, env.XDG_CACHE_HOME!, env.XDG_DATA_HOME!, env.TMPDIR!]
    .map((directory) => mkdir(directory, { recursive: true })));
  const result: Fixture = {
    base, home, skills, otherAgent: "", env,
    catalog: xdg ? path.join(state, "skills", ".skill-lock.json") : path.join(home, ".agents", ".skill-lock.json"),
  };
  const agents = await invoke<Array<{ id: string; globalSkillsDir: string | null }>>(result, "agents");
  const other = agents.find((agent) => agent.id === "claude-code");
  if (!other?.globalSkillsDir || !other.globalSkillsDir.startsWith(`${home}${path.sep}`)) {
    throw new Error("The installed CLI must expose a private Claude Code global placement for this fixture");
  }
  result.otherAgent = other.globalSkillsDir;
  await putSkill(path.join(skills, "foo"));
  await writeCatalog(result.catalog);
  return result;
}

async function seedOwnedCatalog(f: Fixture, root: string): Promise<string> {
  return invoke<string>(f, "seed", root, { content: `${JSON.stringify(originalCatalog, null, 2)}\n` });
}

async function expectNoCliFoo(f: Fixture): Promise<void> {
  const listing = await invoke<{ skills: Array<{ name: string; status: string }> }>(f, "list");
  expect(listing.skills.filter((skill) => skill.name === "foo")).toEqual([]);
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("native actions preserve CLI tracking lifecycle", () => {
  it.each([false, true])("withdraws the last active placement and restores the exact opaque record (XDG=%s)", async (xdg) => {
    const f = await fixture(xdg);
    const active = path.join(f.skills, "foo");
    const disabled = path.join(f.skills, ".disabled_skills", "foo");
    const fallback = path.join(f.home, ".agents", ".skill-lock.json");
    if (xdg) await writeCatalog(fallback, { ...originalCatalog, futureCatalogField: { preserve: "unused HOME catalog" } });
    const fallbackBefore = xdg ? await readFile(fallback, "utf8") : null;
    const beforeScan = await readFile(f.catalog, "utf8");
    expect((await invoke<ScannedSkill[]>(f, "scan")).find((skill) => skill.name === "foo")?.lockEntry?.source).toBe(originalRecord.source);
    expect(await readFile(f.catalog, "utf8")).toBe(beforeScan);

    await invoke(f, "disable");

    await missing(active);
    expect(await readFile(path.join(disabled, "SKILL.md"), "utf8")).toBe(skillText);
    expect(await readCatalog(f.catalog)).toEqual(withoutFoo);
    await expectNoCliFoo(f);
    const disabledCatalog = await readFile(f.catalog, "utf8");
    expect((await invoke<ScannedSkill[]>(f, "scan")).filter((skill) => skill.name === "foo")).toMatchObject([
      { enabled: false, path: disabled, orphaned: false },
    ]);
    expect(await readFile(f.catalog, "utf8")).toBe(disabledCatalog);

    // A fresh consumer process must recover the saved record, not process memory.
    await invoke(f, "enable", f.skills, { disabled: true });

    await missing(disabled);
    expect(await readFile(path.join(active, "SKILL.md"), "utf8")).toBe(skillText);
    expect(await readCatalog(f.catalog)).toEqual(originalCatalog);
    if (xdg) expect(await readFile(fallback, "utf8")).toBe(fallbackBefore);
  }, 20_000);

  it.each([false, true])("deletes an owned record without changing unrelated keys (disabled=%s)", async (disabled) => {
    const f = await fixture();
    if (disabled) await invoke(f, "disable");
    const entry = disabled ? path.join(f.skills, ".disabled_skills", "foo") : path.join(f.skills, "foo");

    await invoke(f, "remove", f.skills, { disabled });

    await missing(entry);
    expect(await readCatalog(f.catalog)).toEqual(withoutFoo);
    expect((await invoke<ScannedSkill[]>(f, "scan")).filter((skill) => skill.name === "foo")).toEqual([]);
    await expectNoCliFoo(f);
    // Reusing the deleted name must not resurrect the deleted suspended record.
    await putSkill(path.join(f.skills, "foo"), "---\nname: foo\ndescription: Untracked replacement\n---\nNew local instructions.\n");
    await invoke(f, "disable");
    await invoke(f, "enable", f.skills, { disabled: true });
    expect(await readCatalog(f.catalog)).toEqual(withoutFoo);
  }, 20_000);

  it.each([
    ["disable", "independent"], ["remove", "independent"],
    ["disable", "dependent-link"], ["remove", "dependent-link"],
    ["disable", "dangling-link"], ["remove", "dangling-link"],
  ] as const)("%s retains global tracking only for an independent active copy (%s)", async (action, placement) => {
    const f = await fixture();
    const active = path.join(f.skills, "foo");
    const other = path.join(f.otherAgent, "foo");
    await mkdir(f.otherAgent, { recursive: true });
    const target = placement === "dangling-link" ? path.join(f.base, "missing-target") : active;
    if (placement === "independent") await putSkill(other);
    else await symlink(target, other, "dir");

    await invoke(f, action);

    await missing(active);
    expect(await readCatalog(f.catalog)).toEqual(placement === "independent" ? originalCatalog : withoutFoo);
    if (placement === "independent") {
      expect(await readFile(path.join(other, "SKILL.md"), "utf8")).toBe(skillText);
    } else {
      expect((await lstat(other)).isSymbolicLink()).toBe(true);
      expect(await readlink(other)).toBe(target);
      await expect(readFile(path.join(other, "SKILL.md"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      await expectNoCliFoo(f);
    }
  }, 20_000);

  it("moves and deletes tracked leaf links without changing their external target or nested links", async () => {
    const f = await fixture();
    const active = path.join(f.skills, "foo");
    const disabled = path.join(f.skills, ".disabled_skills", "foo");
    const external = path.join(f.base, "external-skill");
    const sentinel = path.join(f.base, "external-sentinel");
    const dangling = path.join(f.base, "never-created");
    await putSkill(external);
    await writeFile(sentinel, "external data stays unchanged\n");
    await symlink(sentinel, path.join(external, "nested-link"));
    await symlink(dangling, path.join(external, "dangling-link"));
    await rm(active, { recursive: true });
    await symlink(external, active, "dir");

    await invoke(f, "disable");
    expect(await readlink(disabled)).toBe(external);
    expect(await readCatalog(f.catalog)).toEqual(withoutFoo);
    await invoke(f, "enable", f.skills, { disabled: true });
    expect(await readlink(active)).toBe(external);
    expect(await readCatalog(f.catalog)).toEqual(originalCatalog);
    await invoke(f, "remove");

    await missing(active);
    expect(await readCatalog(f.catalog)).toEqual(withoutFoo);
    expect(await readFile(path.join(external, "SKILL.md"), "utf8")).toBe(skillText);
    expect(await readFile(sentinel, "utf8")).toBe("external data stays unchanged\n");
    expect(await readlink(path.join(external, "nested-link"))).toBe(sentinel);
    expect(await readlink(path.join(external, "dangling-link"))).toBe(dangling);
    await missing(dangling);
  }, 20_000);

  it("changes only a custom root's owned catalog, not a same-name global or inherited repository record", async () => {
    const f = await fixture();
    await rm(path.join(f.skills, "foo"), { recursive: true });
    const selected = path.join(f.base, "repository", "skills");
    const inherited = path.join(path.dirname(selected), ".skill-lock.json");
    await putSkill(path.join(selected, "foo"));
    await writeCatalog(inherited);
    const owned = await seedOwnedCatalog(f, selected);
    const inheritedBefore = await readFile(inherited, "utf8");
    const globalBefore = await readFile(f.catalog, "utf8");

    await invoke(f, "disable", selected);
    expect(await readCatalog(owned)).toEqual(withoutFoo);
    await invoke(f, "enable", selected, { disabled: true });
    expect(await readCatalog(owned)).toEqual(originalCatalog);
    await invoke(f, "remove", selected);

    expect(await readCatalog(owned)).toEqual(withoutFoo);
    expect(await readFile(f.catalog, "utf8")).toBe(globalBefore);
    expect(await readFile(inherited, "utf8")).toBe(inheritedBefore);
    await missing(path.join(selected, "foo"));
  }, 20_000);

  it("updates both owned and global tracking when a custom placement backs the global link", async () => {
    const f = await fixture();
    const globalLink = path.join(f.skills, "foo");
    await rm(globalLink, { recursive: true });
    const selected = path.join(f.base, "selected-custom-skills");
    const active = path.join(selected, "foo");
    await putSkill(active);
    await symlink(active, globalLink, "dir");
    const owned = await seedOwnedCatalog(f, selected);

    await invoke(f, "disable", selected);

    expect(await readCatalog(owned)).toEqual(withoutFoo);
    expect(await readCatalog(f.catalog)).toEqual(withoutFoo);
    expect(await readlink(globalLink)).toBe(active);
    await missing(active);
    await invoke(f, "enable", selected, { disabled: true });
    expect(await readCatalog(owned)).toEqual(originalCatalog);
    expect(await readCatalog(f.catalog)).toEqual(originalCatalog);
    expect(await readFile(path.join(globalLink, "SKILL.md"), "utf8")).toBe(skillText);
    await invoke(f, "remove", selected);
    expect(await readCatalog(owned)).toEqual(withoutFoo);
    expect(await readCatalog(f.catalog)).toEqual(withoutFoo);
    expect(await readlink(globalLink)).toBe(active);
    await missing(active);
  }, 20_000);

  it("does not adopt an inherited repository record as mutable global tracking for an unrelated custom root", async () => {
    const f = await fixture();
    const selected = path.join(f.base, "upstream-checkout", "skills");
    const inherited = path.join(path.dirname(selected), ".skill-lock.json");
    await putSkill(path.join(selected, "foo"));
    await writeCatalog(inherited);
    const inheritedBefore = await readFile(inherited, "utf8");
    const globalBefore = await readFile(f.catalog, "utf8");
    const scanned = await invoke<ScannedSkill[]>(f, "scan", selected);
    expect(scanned.find((skill) => skill.name === "foo")?.lockEntry?.source).toBe(originalRecord.source);
    expect(await readFile(inherited, "utf8")).toBe(inheritedBefore);
    expect(await readFile(f.catalog, "utf8")).toBe(globalBefore);

    await invoke(f, "disable", selected);
    await invoke(f, "enable", selected, { disabled: true });
    await invoke(f, "remove", selected);

    await missing(path.join(selected, "foo"));
    expect(await readFile(inherited, "utf8")).toBe(inheritedBefore);
    expect(await readFile(f.catalog, "utf8")).toBe(globalBefore);
    expect(await readFile(path.join(f.skills, "foo", "SKILL.md"), "utf8")).toBe(skillText);
  }, 20_000);
});
