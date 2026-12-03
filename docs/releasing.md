# Releasing

Read this procedure after successful implementation or before publication.
Use the separate worktrees required by [Worktree workflow](../AGENTS.md#worktree-workflow).
Publication covers the authorized PR, merge, and GitHub release only.
Other production operations require separate authorization.

## Isolated verification

Before candidate or postpublication checks, create a fresh temporary root.
Resolve that root with `realpath` before deriving HOME, TMPDIR, XDG, npm cache, prefix, and configuration paths.
Use those canonical paths in the environment.
Do not retain `/tmp`/`/private/tmp` or `/var`/`/private/var` aliases.

## 1. Complete the implementation

1. Finish the requested behavior and update its existing assertions.
2. Run scoped tests for the changed behavior and its directly affected callers.
3. Complete the [SCB review](../AGENTS.md#scb-review) and [dependency audit](../AGENTS.md#dependency-audit).
4. Run applicable lint and package checks from the current project configuration.
5. If onboarding, prompts, or update output changes, update `scripts/release-smoke.mjs` in the same PR.
   Run its relevant scenarios against an isolated installed package.
6. Resolve failures before calling the implementation successful.
   Report unavailable checks and their limits instead of treating them as passes.

## 2. Resolve publication authorization

After successful implementation, ask once through `ask`: “Publish this change through a PR, merge to main, and GitHub release?”
If current explicit authorization already covers publication, proceed within that scope without another approval.
A request to open a PR authorizes its necessary commits and branch push, not its merge.
If authorization covers only the PR, obtain merge authorization before merging.
If the user declines publication, report the implementation results and stop before publication actions.
If `ask` is unavailable, state the needed decision and notification limitation in chat.
Wait for the answer before taking the gated action.

Follow the [global commit and publishing rules](~/.agents/references/commit-and-publishing.md) throughout publication.
Existing authorization for the accepted scope remains valid through its fixes and retries.

## 3. Prepare the release commit

1. Inspect the current [Release workflow](../.github/workflows/release.yml) before selecting the version.
2. Choose an unused canonical SemVer appropriate to the change.
   Set `package.json`'s `version`, `package-lock.json`'s `version`, and `packages[""].version` to the same value.
   Do not create the tag locally. The workflow creates `v<version>` after the merge.
3. Re-run the affected local checks after version or release-preparation changes.
4. If `graphify-out/graph.json` exists, read the [global Graphify rules](~/.agents/references/graphify.md) before committing or merging.
   Apply their conditional update, community-name, artifact, and merge-driver gates.
   Preserve local-only artifacts and backups. Documentation changes do not authorize semantic extraction.
5. Inspect the task diff and exclude unrelated staged, unstaged, and untracked work.
6. Use the eval `commit` namespace for selective commits, under the global authorization rules linked above.
   Do not use `git add` or `git commit` for this workflow.
7. Inspect outgoing commits before each push.
   Use `git log --oneline @{u}..HEAD`, or `git log --oneline origin/main..HEAD` for a new branch.
   If unrelated commits appear, preserve the branch and ask how to proceed before pushing.

## 4. Publish and maintain the PR

1. Push only the authorized release branch.
2. Open the PR with `--base main` explicitly.
3. After every push, inspect current `main` branch protections.
   Query the checks for the latest PR commit and inspect the query outcome.
   If checks exist, watch them with `gh pr checks <number> --watch`.
   If no checks exist, require a successful query and no required checks in current branch protections.
   A nonzero CLI exit does not prove an empty check set.
   Resolve failed queries or missing required checks before merging.
   If a check fails, read `gh run view <run-id> --log-failed` before fixing its root cause.
   Push the scoped fix and watch again.
4. After updates to an existing PR, renew prior human review requests under the global reviewer-renewal rule.
   Preserve requests that remain pending. Report requests that cannot be renewed.
5. Make sure that required reviews and checks pass for the latest pushed commit before merging.
   If no hosted test workflow exists, retain the local verification gate from step 1.
   The current repository has only Release automation, not hosted build or test CI.
6. Before merging, test the exact pushed candidate through GitHub distribution.
   Record its full commit SHA. Use that SHA, not a floating branch.
   Prepare the environment under [Isolated verification](#isolated-verification) before packing or installing.
   In that environment, run `npm pack github:ederheisler/skills-manager#<full-candidate-sha>`.
   Inspect the actual tarball for the bundled skills backend, then install that tarball in the isolated workspace.
   Make sure that the installed app resolves and runs its packaged backend.
   Require zero vulnerabilities in the installed dependency audit, including the patched backend dependency.
   Run applicable UI/runtime smoke against that installation before merging.
   A local-directory pack does not prove GitHub distribution. Repeat this gate for each changed candidate SHA.
   Candidate smoke does not establish full updater behavior against `main`.
   Complete the expected-main-commit updater gate in section 6 after the merge.
7. With publication or merge authorization, merge the PR into `main` through the normal protected-branch flow.
   Preserve hooks and branch protections. Resolve actual conflicts without discarding unrelated work.
   If conflict resolution changes behavior, re-run the affected local checks before the next push.

## 5. Confirm the published release

The Release workflow runs after a push to protected `main`.
It reads matching canonical versions and creates an absent tag and its GitHub release.
It does not build, test, publish an npm package, or upload standalone native executables.
GitHub supplies source archives automatically.

1. Record the merged `main` commit and the expected `v<version>` tag.
2. Locate the actual Release run for that commit and watch it to completion.
   If it fails, read its failing logs and resolve the cause within the authorized scope.
   Do not move existing tags or overwrite releases to bypass a conflict.
3. Make sure that the run succeeds, the tag resolves to the intended commit, and the release exists without draft status.
   A skipped stale run or an unchanged old release does not establish a new release.
   If `main` advances, inspect the newer run and commit before claiming completion.
4. Download the release source archive into temporary storage.
   Make sure that the download works and its version and contents match the tagged commit.
   Report source archive availability separately from standalone assets. There are no standalone native application assets.

## 6. Check the live update path safely

Application update checks compare installed build identity with the `main` commit, not the latest release tag.
Normal application installation uses `github:ederheisler/skills-manager#main`.
See [the endpoint](../src/actions/softwareUpdates.ts) and [the installer](../src/actions/appUpdateWorker.ts).

1. Read `https://api.github.com/repos/ederheisler/skills-manager/commits/main` after publication.
   Make sure that its SHA includes the released changes and matches the intended current `main` commit.
2. Prepare a fresh workspace under [Isolated verification](#isolated-verification).
   Install the published source into that isolated workspace.
3. From the release worktree, run `scripts/release-smoke.mjs` against that package's absolute installed root with Node.
   Set `RELEASE_EXPECTED_COMMIT` to the full installed commit SHA.
   For publication, run the applicable smoke without `--ui-only` to exercise isolated persistent installation and update.
   Require this gate before claiming end-to-end updater verification.
   Use `--ui-only` only for supplemental prompt/UI diagnostics, not to satisfy the publication gate.
   The smoke uses temporary skills and an isolated global prefix. Its npm installs use the real network.
4. Make sure that installed build identity matches the expected commit and that the applicable smoke scenarios pass.
   The smoke stubs its UI update checks. Its success does not replace the live endpoint check above.
   Never use personal skills or the real global installation as smoke targets.

## 7. Synchronize and report

1. Fetch the configured upstream from the verified `main` worktree.
2. Follow [Worktree workflow](../AGENTS.md#worktree-workflow) to fast-forward only a clean, behind-only `main` with `--ff-only`.
   Preserve dirty trees, divergence, local-only commits, and missing upstreams for a user decision.
3. Make sure that `main` is clean and its commit equals its fetched upstream.
4. Report the PR, released version, commit, release URL, source archive availability, and scoped verification results.
   Name failed or unavailable gates explicitly. Do not report publication complete while a required gate remains unresolved.
