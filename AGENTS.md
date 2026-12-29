# skills-manager

Terminal UI for managing skills across configured directories, including
Universal (`~/.agents/skills`) and Claude Code (`~/.claude/skills`).
Keep visible directories separate from the default install destination.
Adopt existing installations in place; `--skills-dir` selects one root.

For structural, portability, distribution, or skills layout changes, read
`docs/decisions/README.md` first. The original design in
`docs/superpowers/specs/2026-09-16-skills-manager-design.md` is historical.

## Reference table of contents

| Reference | Read when |
| --- | --- |
| [Release procedure](docs/releasing.md) | After successful implementation or before publication. |

## Worktree workflow

- Use separate `main` and `release` worktrees. Keep `main` for the clean,
  current integration checkout; make all implementation and verification
  changes in the `release` worktree, with its own branch.
- Before starting work, locate both worktrees and verify their repository
  identity and that the `main` checkout has branch `main` checked out.
  Fetch `main`'s configured upstream and verify that its checkout has no
  staged, unstaged, or untracked changes. This rule supplies standing
  authorization to fast-forward a clean, behind-only `main` to that
  upstream; use `--ff-only`, then verify both commits match.
  On a wrong checkout, dirty tree, divergence, local-only commits, or
  missing upstream, preserve the state and ask how to proceed; do not
  reset, clean, or stash it.
- Start new release work from the synchronized `main` commit. Continue an
  existing release task in its owning worktree without resetting or
  rebasing its work automatically. Preserve unrelated changes in every
  checkout.
- Before delegating or writing, verify the release worktree's absolute
  root, branch, and shared Git directory. Give every writer that exact
  path and require the same checks in its own execution context.
- Worktree setup does not authorize commits, pushes, or integration into
  `main`; those remain explicit actions.

## Stack

TypeScript, OpenTUI (direct renderables, not Ink), bounded data-only YAML,
and the Vercel `skills` dependency behind an operating-system boundary.

## Rules

- Treat the selected skills directory itself as the optional Git root.
  Keep Git initialization, commit, remote configuration, and push explicit.
  Preserve containing repositories and unrelated staged or unstaged files.
- Move enabled entries between `<skills-dir>/<name>` and
  `<skills-dir>/.disabled_skills/<name>` through the native filesystem boundary.
  Preserve links. A link does not authorize changes to its target.
- Keep upstream locks read-only. Derive declared authors and source evidence
  on each scan. Missing evidence is unknown, not ownership or "mine".
- Keep adoption and local browsing read-only and offline. Remote actions
  require explicit user action and verified process confinement.

## Dependency audit

- Before completing a project change, run `npm audit --audit-level=moderate`
  alongside any lint checks. Include development dependencies.
- After changing `package.json` or `package-lock.json`, run
  `npm ls vitest @vitest/mocker vite esbuild --all` to inspect the resolved
  versions of the packages involved in the current advisories.

## Release authorization

- After successful implementation, ask once through `ask` whether to publish,
  unless current explicit authorization already covers publication.
- Proceed within accepted authorization without repeated approvals. A PR-only
  request does not authorize its merge.
- Follow the [release procedure](docs/releasing.md) for preparation, PR checks,
  merge authorization, release verification, and clean `main` synchronization.

## Dependency management
- The `skills` npm dependency is the Vercel skills CLI backend. It is a
  subprocess tool, not an imported module. Its programmatic API was removed;
  do not use `import.meta.resolve("skills")` or import its internals.
- When the app reports "Different Vercel skills CLI," the fix is updating the
  dependency (`npm install skills@latest`) and committing the lock, not
  building runtime update mechanisms. The app cannot update its own
  `node_modules` at runtime.
- Do not build in-app flows to update npm dependencies. Update them, commit
  the lock change, and release.

## TUI interaction and rendering
- This is a terminal UI project, not a frontend project. Never load or use the
  `impeccable` skill here. For every TUI change, load the local `opentui` skill
  first; use its terminal-layout and interaction guidance instead.

- Treat shortcut labels as rendered behavior, not decoration. Preserve the user's
  specified spelling, order, and character styling exactly.
- Never overlay individual characters on a native box or scrollbox title to color a
  shortcut. Terminal cell positioning varies and creates split words such as
  `s cope` or `e nabled`. Render the full title once with one `TextRenderable`
  containing contiguous styled chunks.
- When a header gets new state, append it after existing components. The active
  skill filter belongs after `scope` and `state` and reads
  `filter: <query> (Esc to clear)`.
- For every title/header styling change, test the captured character frame for the
  exact contiguous phrase and explicit negative split-word cases. Do not report the
  UI correct based only on source inspection or a passing type check.
- Git view's `t` binding is a full-context diff toggle. The header must present it
  as pink `t` followed immediately by `oggle`; do not insert a space between the
  binding and label.
- Place a shortcut in the header of the pane it controls. Git's `t` toggle
  belongs above the diff content pane, never above the working-tree file list.
  Verify its captured rendered line contains both the selected path and `toggle`.
- Git status filtering uses pink `s` followed immediately by `tatus`, never
  `f status` or a split `s tatus`.
- The commit-message editor is a right-aligned footer block. The center footer
  remains empty for ephemeral status messages; never let the message label
  begin immediately after the left toolbar controls.
