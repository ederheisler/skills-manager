import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  saveSkillsCollection, selectSavedSkillsCollection, selectSkillsDirectory,
  type OnboardingIO, type OnboardingPrompt, type SkillsCollection,
} from "../src/onboarding.js";

let home: string;
let universal: string;
let claude: string;

function configPath(): string {
  return path.join(home, "config", "skills-manager", "config.json");
}

function scripted(answers: (string | null)[]) {
  const queue = [...answers];
  const output: string[] = [];
  const prompts: string[] = [];
  const presentations: (OnboardingPrompt | undefined)[] = [];
  const io: OnboardingIO = {
    async ask(prompt, presentation) {
      prompts.push(prompt);
      presentations.push(presentation);
      if (queue.length === 0) throw new Error(`Unexpected prompt: ${prompt}`);
      return queue.shift() ?? null;
    },
    write(message) { output.push(message); },
  };
  return { io, output, prompts, presentations };
}

async function makeRoot(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "sentinel"), directory);
}

async function writeVersionOne(selectedPath: string) {
  const selected = await selectSkillsDirectory(scripted(["yes"]).io, { home, explicitSkillsDir: selectedPath });
  if (selected === null) throw new Error("Fixture selection was cancelled");
  await mkdir(path.dirname(configPath()), { recursive: true, mode: 0o700 });
  await writeFile(configPath(), JSON.stringify({
    kind: "skills-manager-setup", version: 1, selectedPath,
    canonicalRoot: selected.root.path, identity: selected.root.identity,
  }), { mode: 0o600 });
  return selected;
}

async function dualRoots(defaultChoice = "1") {
  await makeRoot(universal);
  await makeRoot(claude);
  const session = scripted(["3", defaultChoice]);
  const result = await selectSavedSkillsCollection(session.io, { home, cwd: home });
  expect(result).not.toBeNull();
  return result!;
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(tmpdir(), "skills-manager-collection-")));
  universal = path.join(home, ".agents", "skills");
  claude = path.join(home, ".claude", "skills");
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", path.join(home, "config"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe("skills folder collections", () => {
  it("detects Universal and Claude without adopting either or creating state on cancel", async () => {
    await makeRoot(universal);
    await makeRoot(claude);
    const before = await readdir(home);
    const session = scripted(["q"]);
    await expect(selectSavedSkillsCollection(session.io, { home })).resolves.toBeNull();
    expect(session.presentations[0]?.choices?.slice(0, 2)).toEqual([
      { label: "Universal: ~/.agents/skills (detected)", value: "1" },
      { label: "Claude Code: ~/.claude/skills (detected)", value: "2" },
    ]);
    expect(await readdir(home)).toEqual(before);
    expect(await readFile(path.join(universal, "sentinel"), "utf8")).toBe(universal);
    expect(await readFile(path.join(claude, "sentinel"), "utf8")).toBe(claude);
  });

  it("keeps both selected folders and same-named skills independent, with a chosen install default", async () => {
    const chosen = await dualRoots("2");
    await mkdir(path.join(universal, "shared"));
    await mkdir(path.join(claude, "shared"));
    await writeFile(path.join(universal, "shared", "SKILL.md"), "Universal version");
    await writeFile(path.join(claude, "shared", "SKILL.md"), "Claude version");
    const repeat = scripted([]);
    const restored = await selectSavedSkillsCollection(repeat.io, { home });
    expect(restored).toEqual(chosen);
    expect(restored!.collection.roots).toEqual([
      { label: "Universal", selectedPath: universal, root: { path: universal, identity: expect.any(String) }, visible: true },
      { label: "Claude Code", selectedPath: claude, root: { path: claude, identity: expect.any(String) }, visible: true },
    ]);
    expect(restored!.collection.defaultInstallRoot).toBe(claude);
    expect(restored!.root.path).toBe(claude);
    expect(await readFile(path.join(universal, "shared", "SKILL.md"), "utf8")).toBe("Universal version");
    expect(await readFile(path.join(claude, "shared", "SKILL.md"), "utf8")).toBe("Claude version");
    expect(await readdir(universal)).not.toContain(".skills-manager");
    expect(await readdir(claude)).not.toContain(".skills-manager");
  });

  it("allows an explicitly configured Universal, Claude, and custom combination at onboarding", async () => {
    await makeRoot(universal);
    await makeRoot(claude);
    const custom = path.join(home, "custom");
    await makeRoot(custom);
    const session = scripted(["4", "a", "1", "a", "2", "a", "3", "./custom", "d", "3", "s"]);
    const result = await selectSavedSkillsCollection(session.io, { home, cwd: home });
    expect(result!.collection.roots.map((entry) => entry.root.path)).toEqual([universal, claude, custom]);
    expect(result!.collection.defaultInstallRoot).toBe(custom);
    expect(result!.root.path).toBe(custom);
    expect(await readFile(path.join(custom, "sentinel"), "utf8")).toBe(custom);
    const repeat = scripted([]);
    await expect(selectSavedSkillsCollection(repeat.io, { home })).resolves.toEqual(result);
  });

  it("deduplicates physical aliases only after link-target approval and preserves the link", async () => {
    await makeRoot(universal);
    await mkdir(path.dirname(claude), { recursive: true });
    await symlink(universal, claude);
    const session = scripted(["3", "yes"]);
    const chosen = await selectSavedSkillsCollection(session.io, { home });
    expect(chosen!.collection.roots).toEqual([
      { label: "Universal", selectedPath: universal, root: chosen!.root, visible: true },
    ]);
    expect(chosen!.collection.defaultInstallRoot).toBe(universal);
    expect(session.prompts.some((prompt) => /resolved target/i.test(prompt))).toBe(true);
    expect(await readlink(claude)).toBe(universal);
    expect(await readFile(path.join(universal, "sentinel"), "utf8")).toBe(universal);
    const repeat = scripted([]);
    await expect(selectSavedSkillsCollection(repeat.io, { home })).resolves.toEqual(chosen);
  });

  it("migrates a revalidated version-one selection without losing its approved alias", async () => {
    const target = path.join(home, "target");
    const alias = path.join(home, "alias");
    await makeRoot(target);
    await symlink(target, alias);
    const legacy = await writeVersionOne(alias);
    expect(JSON.parse(await readFile(configPath(), "utf8")).version).toBe(1);
    const migration = scripted([]);
    const migrated = await selectSavedSkillsCollection(migration.io, { home });
    expect(migrated!.root).toEqual(legacy!.root);
    expect(migrated!.collection.roots).toEqual([
      { label: "alias", selectedPath: alias, root: legacy!.root, visible: true },
    ]);
    expect(migrated!.collection.defaultInstallRoot).toBe(target);
    const saved = JSON.parse(await readFile(configPath(), "utf8"));
    expect(saved.version).toBe(2);
    expect(saved.roots[0]).toMatchObject({ selectedPath: alias, canonicalRoot: target, identity: legacy!.root.identity });
    expect(await readlink(alias)).toBe(target);
    expect(await readFile(path.join(target, "sentinel"), "utf8")).toBe(target);
  });

  it("applies an explicit one-root override without replacing a saved collection or install default", async () => {
    const original = await dualRoots("2");
    const stored = await readFile(configPath(), "utf8");
    const custom = path.join(home, "custom");
    await makeRoot(custom);
    const override = scripted([]);
    const chosen = await selectSavedSkillsCollection(override.io, { home, cwd: home, explicitSkillsDir: "./custom" });
    expect(chosen!.collection).toEqual({
      roots: [{ label: "custom", selectedPath: `${home}/./custom`, root: chosen!.root, visible: true }],
      defaultInstallRoot: custom, explicitOverride: true, home,
    });
    await saveSkillsCollection(chosen!.collection);
    expect(await readFile(configPath(), "utf8")).toBe(stored);
    const repeat = scripted([]);
    await expect(selectSavedSkillsCollection(repeat.io, { home })).resolves.toEqual(original);
  });

  it("does not persist a first-launch explicit override", async () => {
    await makeRoot(universal);
    const session = scripted([]);
    const result = await selectSavedSkillsCollection(session.io, { home, explicitSkillsDir: universal });
    expect(result!.collection.explicitOverride).toBe(true);
    await saveSkillsCollection(result!.collection);
    await expect(lstat(configPath())).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(home)).toEqual([".agents"]);
  });

  it("leaves a version-one setup intact during an explicit override, then migrates the original choice", async () => {
    await makeRoot(universal);
    await makeRoot(claude);
    await writeVersionOne(universal);
    const stored = await readFile(configPath(), "utf8");
    const override = scripted([]);
    const chosen = await selectSavedSkillsCollection(override.io, { home, explicitSkillsDir: claude });
    expect(chosen!.root.path).toBe(claude);
    expect(await readFile(configPath(), "utf8")).toBe(stored);
    const repeat = scripted([]);
    const migrated = await selectSavedSkillsCollection(repeat.io, { home });
    expect(migrated!.collection.defaultInstallRoot).toBe(universal);
    expect(migrated!.collection.roots.map((entry) => entry.root.path)).toEqual([universal]);
  });

  it("changes visibility independently of the default, including a default hidden from browsing", async () => {
    const first = await dualRoots();
    const hideDefault = scripted(["1", "1", "s"]);
    const hidden = await selectSavedSkillsCollection(hideDefault.io, { home, currentCollection: first.collection });
    expect(hidden!.collection.roots.map((entry) => entry.visible)).toEqual([false, true]);
    expect(hidden!.collection.defaultInstallRoot).toBe(universal);
    expect(first.collection.roots.map((entry) => entry.visible)).toEqual([true, true]);
    const repeat = scripted([]);
    await expect(selectSavedSkillsCollection(repeat.io, { home })).resolves.toEqual(hidden);

    const changeDefault = scripted(["d", "2", "s"]);
    const changed = await selectSavedSkillsCollection(changeDefault.io, { home, currentCollection: hidden!.collection });
    expect(changed!.root.path).toBe(claude);
    expect(changed!.collection.roots.map((entry) => entry.visible)).toEqual([false, true]);
    const hideOther = scripted(["2", "1", "s"]);
    const allHidden = await selectSavedSkillsCollection(hideOther.io, { home, currentCollection: changed!.collection });
    expect(allHidden!.collection.roots.map((entry) => entry.visible)).toEqual([false, false]);
    expect(allHidden!.collection.defaultInstallRoot).toBe(claude);
  });

  it("removes configuration only and explicitly replaces a removed default with the remaining folder", async () => {
    const first = await dualRoots();
    const remove = scripted(["1", "3", "s"]);
    const changed = await selectSavedSkillsCollection(remove.io, { home, currentCollection: first.collection });
    expect(changed!.collection.roots.map((entry) => entry.root.path)).toEqual([claude]);
    expect(changed!.collection.defaultInstallRoot).toBe(claude);
    expect(await readFile(path.join(universal, "sentinel"), "utf8")).toBe(universal);
    expect(await readFile(path.join(claude, "sentinel"), "utf8")).toBe(claude);
  });

  it("does not mutate the active collection or saved configuration when settings are cancelled", async () => {
    const first = await dualRoots();
    const stored = await readFile(configPath(), "utf8");
    const cancel = scripted(["1", "1", "q"]);
    await expect(selectSavedSkillsCollection(cancel.io, { home, currentCollection: first.collection })).resolves.toBeNull();
    expect(first.collection.roots.map((entry) => entry.visible)).toEqual([true, true]);
    expect(await readFile(configPath(), "utf8")).toBe(stored);
  });

  it("rejects stale identities on startup and requires fresh consent even for an explicit old path", async () => {
    const first = await dualRoots();
    const stored = await readFile(configPath(), "utf8");
    await rename(universal, path.join(home, "old-universal"));
    await makeRoot(universal);
    const restart = scripted(["q"]);
    await expect(selectSavedSkillsCollection(restart.io, { home })).resolves.toBeNull();
    const decline = scripted(["q"]);
    await expect(selectSavedSkillsCollection(decline.io, { home, explicitSkillsDir: universal })).resolves.toBeNull();
    const consent = scripted(["yes"]);
    const fresh = await selectSavedSkillsCollection(consent.io, { home, explicitSkillsDir: universal });
    expect(fresh!.root.identity).not.toBe(first.root.identity);
    expect(fresh!.collection.explicitOverride).toBe(true);
    expect(await readFile(configPath(), "utf8")).toBe(stored);
    expect(await readFile(path.join(universal, "sentinel"), "utf8")).toBe(universal);
  });

  it("revalidates hidden roots at the save boundary and leaves the previous configuration intact", async () => {
    const first = await dualRoots();
    const hidden: SkillsCollection = {
      ...first.collection, roots: first.collection.roots.map((entry) => ({ ...entry, visible: entry.root.path !== claude })),
    };
    await saveSkillsCollection(hidden);
    const stored = await readFile(configPath(), "utf8");
    await rename(claude, path.join(home, "old-claude"));
    await makeRoot(claude);
    await expect(saveSkillsCollection(hidden)).rejects.toThrow(/changed/i);
    expect(await readFile(configPath(), "utf8")).toBe(stored);
    const restart = scripted(["q"]);
    await expect(selectSavedSkillsCollection(restart.io, { home })).resolves.toBeNull();
  });

  it("keeps a missing selected root read-only and never upgrades it from saved hints when it appears", async () => {
    const session = scripted(["2", ""]);
    const missing = await selectSavedSkillsCollection(session.io, { home });
    expect(missing!.root).toEqual({ path: claude, identity: null });
    await expect(lstat(claude)).rejects.toMatchObject({ code: "ENOENT" });
    const stored = await readFile(configPath(), "utf8");
    const restart = scripted(["q"]);
    await expect(selectSavedSkillsCollection(restart.io, { home })).resolves.toBeNull();
    await makeRoot(claude);
    const appeared = scripted(["q"]);
    await expect(selectSavedSkillsCollection(appeared.io, { home })).resolves.toBeNull();
    expect(await readFile(configPath(), "utf8")).toBe(stored);
    const fresh = scripted(["2"]);
    const approved = await selectSavedSkillsCollection(fresh.io, { home });
    expect(approved!.root).toEqual({ path: claude, identity: expect.any(String) });
  });

  it("never reuses a retargeted selected link, including for its former canonical root", async () => {
    const target = path.join(home, "target");
    const replacement = path.join(home, "replacement");
    const alias = path.join(home, "alias");
    await makeRoot(target);
    await makeRoot(replacement);
    await symlink(target, alias);
    await writeVersionOne(alias);
    const migration = scripted([]);
    const selected = await selectSavedSkillsCollection(migration.io, { home });
    const stored = await readFile(configPath(), "utf8");
    await unlink(alias);
    await symlink(replacement, alias);
    await expect(saveSkillsCollection(selected!.collection)).rejects.toThrow(/changed/i);
    const oldTarget = scripted(["q"]);
    await expect(selectSavedSkillsCollection(oldTarget.io, { home, explicitSkillsDir: target })).resolves.toBeNull();
    const approved = scripted(["yes", "yes"]);
    const override = await selectSavedSkillsCollection(approved.io, { home, explicitSkillsDir: alias });
    expect(override!.root.path).toBe(replacement);
    expect(await readFile(configPath(), "utf8")).toBe(stored);
    expect(await readlink(alias)).toBe(replacement);
    expect(await readFile(path.join(target, "sentinel"), "utf8")).toBe(target);
    expect(await readFile(path.join(replacement, "sentinel"), "utf8")).toBe(replacement);
  });

  it("protects every configured root from setup-storage writes, not just the default", async () => {
    const selected = await dualRoots();
    const stored = await readFile(configPath(), "utf8");
    vi.stubEnv("XDG_CONFIG_HOME", claude);
    await expect(saveSkillsCollection(selected.collection)).rejects.toThrow(/overlap/i);
    await expect(lstat(path.join(claude, "skills-manager"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(configPath(), "utf8")).toBe(stored);
    expect(await readdir(claude)).toEqual(["sentinel"]);
  });

  it("preserves an invalid collection rather than trusting or overwriting its install destination", async () => {
    await dualRoots();
    const record = JSON.parse(await readFile(configPath(), "utf8"));
    record.defaultInstallRoot = path.join(home, "unconfigured");
    const invalid = JSON.stringify(record);
    await writeFile(configPath(), invalid);
    const session = scripted(["1"]);
    const result = await selectSavedSkillsCollection(session.io, { home });
    expect(result!.root.path).toBe(universal);
    expect(result!.collection.defaultInstallRoot).toBe(universal);
    expect(session.output.join("")).toContain("could not be read safely");
    expect(await readFile(configPath(), "utf8")).toBe(invalid);
    await expect(lstat(record.defaultInstallRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
