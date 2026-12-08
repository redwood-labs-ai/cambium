---
name: cambium-release
description: Cut a Cambium release end to end — assess what merged, close the CHANGELOG, bump versions in lockstep, run the gates, land the Forgejo PR, mirror to the public GitHub repo, tag both remotes, publish to npm. Use when the user says "cut a release", "release 0.x", "ship 0.x", "bump to 0.x", "do the release", "do the github mirror", or "do the tags". Encodes the two-remote dance (Forgejo is the working remote, GitHub is a squash-per-release mirror with an unrelated history) and the traps that have actually bitten: `commit-tree` preconditions, contributor attribution surviving a squash, the Ruby container gate archiving HEAD rather than the working tree, and `ls-remote` sorting refs lexically.
---

# Cutting a Cambium release

## The shape of the problem

`origin` (Forgejo, `source.deerlarch.net/sbkeider/cambium`) is the working remote — every branch,
every PR. `github` (`redwood-labs-ai/cambium`) is a public mirror synced **only at release
boundaries, as one squash commit per release**. Its whole history is those squashes.

The consequence that governs everything below: **the two `main`s share almost no graph.** The
merge-base between any current branch and `github/main` is `411873f` (2026-04-23), pre-0.2.0. A
3-way merge against `github/main` therefore diffs from an ancient baseline, conflicts on content
that is byte-identical, and GitHub's PR UI shows the entire release history instead of the delta.
Step 6 exists to sidestep that entirely.

This skill stops being necessary once GitHub is a full mirror rather than a squash-per-release one.

## Standing rules — these bound every step

- **Never push or force-push `main` on any remote.** Everything lands via PR, releases included. If
  a step seems to need it, stop and surface it.
- **Never push to `github` without asking, per push**, even if an earlier push this session was
  approved. Ask again. The one exception is a correction the user just directed.
- **Never inspect credential state** — `~/.npmrc`, `npm whoami`, token files, `gh auth status`. Hand
  the user commands to run.
- **The deploy target is Ruby 3.4** (Alpine), not the dev machine's interpreter. The dev machine
  runs Ruby 4.x; `scripts/test-on-ruby.mjs` (a docker gate) runs the full suite against
  `ruby:3.4-alpine`, and is the only gate that exercises the deploy target. Do not "fix" failures
  by downgrading or pinning the dev interpreter — run the container gate and read the failure.

---

## 1. Assess

Find the last release tag, then enumerate what landed on top of it.

```bash
git checkout main && git pull
git ls-remote --tags origin | grep -v '\^{}' | awk '{print $2}' | sed 's|refs/tags/||' | sort -V | tail -5
git log <last-tag>..main --oneline --merges
```

**Coverage check — do not skip this.** A merged PR with no CHANGELOG entry is the single most common
defect at release time, and it is invisible unless you look for it. Collect the issue numbers from
the merge subjects, then:

```bash
for n in <issue numbers>; do
  c=$(awk '/^## \[Unreleased\]/,/^## \[/' CHANGELOG.md | grep -c "#$n\b")
  printf "#%-5s %s\n" "$n" "$([ "$c" -gt 0 ] && echo OK || echo MISSING)"
done
```

Anything MISSING needs an entry written from the actual diff before the release closes — read the
commits, don't guess from the subject line.

Also check for **stale cross-references**: an entry written mid-cycle may say "(this release)" about
something that shipped in the *previous* one. Grep the `[Unreleased]` block for `this release`.

### Choosing the number

`COMPATIBILITY.md` § "What the version number means" is authoritative, not vibes:

- **MINOR** — anything additive on a promised surface: a new DSL keyword, IR field, trace step type,
  CLI verb or flag, serve route, or runner export.
- **PATCH** — internal only. Bug fixes, performance, docs. **No promised surface moves.**

Shipping a new primitive as a patch contradicts the document Cambium asks people to trust. When a
release adds any DSL/IR/CLI/wire/export surface, it is a MINOR — say which surfaces moved in the
bump commit message.

`error.kind` is a **closed enum** at 1.0. Adding a value is a pre-1.0-only move and belongs in
Breaking Changes with a `COMPATIBILITY.md` § 3 reference.

### Release name

Every minor carries one — The Contract (0.9), The Ground Floor (0.10), The Meter (0.11), The Catalog
(0.12), The Verdict (0.13), The Receipt (0.14). Concrete noun, definite article. **This is the
user's call** — offer two or three that fit the release's throughline and let them pick.
(Patch releases carry no name — e.g. 0.14.1 is just a patch.)

---

## 2. Pre-release fixes land first, in their own PR

If assessment or the gates turn up a defect, fix it in a **separate PR merged before the release
PR**. The release PR should be versions + changelog only — that is the house pattern and it keeps
the release reviewable.

Route the fix through the specialist reviewers per `CLAUDE.md` § Specialist agents
(`cambium-security`, `cambium-docs`) when it touches their surfaces. They are cheap and have caught
real drift at release time.

Branch naming: `<issue>/<slug>` when there's an issue, `red-bug/<slug>` for spontaneous work.

> **macOS refs collision.** `.git/refs/heads/RED-bug/` exists from history, and on a
> case-insensitive filesystem a new `red-bug/...` branch is written into that same directory while
> Git's lookup stays case-sensitive — so `git push -u origin red-bug/x` fails with
> `cannot be resolved to branch`. The commit is fine; only the name is. Either use the on-disk
> casing (`RED-bug/x`) and push to the lowercase remote name explicitly:
> `git push origin RED-bug/x:refs/heads/red-bug/x`, or run `git pack-refs --all` to clear the loose
> directory first.

---

## 3. Close the CHANGELOG

Branch: `release/<version>`.

Rewrite `## [Unreleased]` into `## [<version>] — <YYYY-MM-DD> — <Name>`, leaving a fresh
`## [Unreleased]` with `_Nothing yet._` above it.

**Section order, matching every release since 0.9.0:**

```
### Breaking Changes
### Added
### Changed          <- version bump entries live here
### Fixed
### Security         <- only when there is security content
### Upgrade from <previous>
```

Entries already written mid-cycle move **verbatim** — do not reword them. If breaking entries were
filed under `Changed` (common, since that's where they get written), promote them into
`Breaking Changes` unchanged and let `Changed` become the version-bump section.

**Narrative.** Open the section with three to five paragraphs: the concrete failure or gap that
motivated the release, what it revealed, what now exists, and the second theme if there is one. Lead
with a specific incident where one exists — a real run that died, a real thing that was silently
wrong. Read the 0.11 and 0.12 sections for register.

**`### Upgrade from <previous>`.** State plainly what requires no change ("nothing in the DSL, the
IR, or the serve wire"), then a bolded paragraph per behavior that differs. Lead with whatever
changes behavior for an *existing* gen. Give the concrete migration — the number to halve, the flag
to add, the field to read instead. Cover new-but-inert surfaces in one line so readers know they can
ignore them.

**Verify nothing was lost in the restructure.** Moving blocks around is exactly where content
disappears silently:

```bash
git show HEAD:CHANGELOG.md | awk '/^## \[Unreleased\]/,/^## \[<prev>\]/' | grep -v '^$' | sort > /tmp/before.txt
awk '/^## \[<version>\]/,/^## \[<prev>\]/' CHANGELOG.md | grep -v '^$' | sort > /tmp/after.txt
comm -23 /tmp/before.txt /tmp/after.txt   # EXPECT: only the old '## [Unreleased]' header
```

Then check for double blank lines introduced by the splicing.

Commit the changelog close on its own, before the bump.

---

## 4. Bump versions

Exactly four strings, always in lockstep:

```bash
sed -i '' 's/"version": "<old>"/"version": "<new>"/' package.json packages/cambium-runner/package.json
sed -i '' 's|"@redwood-labs/cambium-runner": "<old>"|"@redwood-labs/cambium-runner": "<new>"|' package.json
npm install --package-lock-only --ignore-scripts
git diff package-lock.json    # EXPECT: 4 version lines, nothing else
```

Any dependency resolution churn in that diff means something else moved — investigate before
committing.

**`cambium-client` (Python) is independently versioned.** Bump it only if
`packages/cambium-client-python/` actually changed:
`git log <last-tag>..main -- packages/cambium-client-python/`. Say either way in the commit message.

The bump commit message should name which promised surfaces moved and why that makes it a MINOR.

---

## 5. Gates

Run all of them. Record the numbers — they go in the runbook and the PR.

| Gate | Command |
|---|---|
| Test suite | `npm test` |
| Supply chain | `npm run audit:all` |
| Pre-publish (incl. Ruby 3.4 container) | `npm run pre-publish-check` |
| Self-lint | `node ./cli/cambium.mjs lint` |
| Pack contents | `npm pack --dry-run` and `npm pack --dry-run -w @redwood-labs/cambium-runner` |

**`npm pack --dry-run` must show `README.md` in both packages.** Both carry an explicit `files`
allowlist, which overrides npm's README-always-included default. This shipped broken once, at 0.7.0.

> **The Ruby container gate archives HEAD, not the working tree.** `scripts/test-on-ruby.mjs` pipes
> `git archive HEAD` into the image. Two consequences. First: **commit before re-running it**, or
> you re-test the code you just changed away from. Second: the export has **no `.git`**, so any test
> shelling out to `git` fails there and only there — such a test must skip on a
> `git rev-parse --is-inside-work-tree` probe, not fail. This gate has caught real portability bugs
> that the local suite and CI both miss; when it goes red, read the actual failure rather than
> assuming it's environmental.

If a gate fails, go back to step 2 — fix in its own PR (or its own commit on the release branch if
the release PR is already open and the fix is release-blocking), then re-run.

---

## 6. The Forgejo release PR

Push the branch and open the PR. **Merge in the UI — never push `main`.**

```
https://source.deerlarch.net/sbkeider/cambium/compare/main...release/<version>
```

Wait for the user to confirm the merge before continuing.

---

## 7. Mirror to GitHub

### 7a. Re-verify the superset precondition

`commit-tree` takes `origin/main`'s tree **wholesale**, so it silently destroys anything that exists
only on `github/main`. Verify it doesn't:

```bash
git fetch origin main && git fetch github main
comm -23 <(git ls-tree -r --name-only github/main | sort) \
         <(git ls-tree -r --name-only origin/main | sort)
# EXPECT: empty. Anything listed exists ONLY on GitHub and would be dropped.
```

Do **not** infer this from `git diff github/main origin/main --stat` — a large insertion count in
that direction is just older versions of modified lines, not GitHub-unique files. Only the
`ls-tree`/`comm` check answers the question. Also confirm the GitHub-only commits are all release
squashes: `git log origin/main..github/main --oneline`.

### 7b. Build the mirror commit

One commit whose **parent is `github/main`** and whose **tree is `origin/main`'s exact tree**. No
3-way merge, so the ancient merge-base never enters into it.

```bash
NEW=$(git commit-tree 'origin/main^{tree}' -p github/main -F <message-file>)
git branch -f release-<version>-github "$NEW"

git diff release-<version>-github origin/main --stat      # EXPECT: empty
git log github/main..release-<version>-github --oneline    # EXPECT: exactly 1 commit
git rev-parse 'release-<version>-github^{tree}'            # EXPECT: == origin/main^{tree}
```

Do **not** `git merge` or `git merge --squash` onto `github/main`. Do **not** trust three-arg
`git merge-tree` reporting 0 conflicts — it gives false negatives (at 0.6.0 it reported clean and
the real merge conflicted in 24 files).

The subject must carry **no number** — GitHub's squash-merge appends ` (#N)`.

### 7c. Contributor attribution — the squash erases it otherwise

**Check every release for non-Steve authors:**

```bash
git log <last-tag>..main --format='%an <%ae>' --no-merges | sort | uniq -c | sort -rn
```

The mirror collapses the entire release into one commit, so a contributor whose work reached
`origin/main` as their own commits has **nowhere to survive** on the public mirror. Their credit has
to be a `Co-Authored-By:` trailer in the `commit-tree` message — that is why 7b uses `-F` with a
message file rather than `-m`.

Use the contributor's **GitHub noreply address**
(`<id>+<login>@users.noreply.github.com`, visible on any commit of theirs already in
`github/main`), not their employer email. The noreply address is what links to their GitHub profile
and earns them contribution credit, and it keeps a customer-domain address off a public repo.

```
Cambium <major.minor> — <Name>

Co-Authored-By: <login> <<id>+<login>@users.noreply.github.com>
```

This does not apply when their work already reached `github/main` as a merged GitHub PR — then the
authorship is native and needs nothing. It applies when the contribution came in via Forgejo.

After the squash-merge, verify it survived:
`git log -1 --format='%B' github/main | grep -i co-authored`.

### 7d. Push and open the PR — ASK FIRST

Pushing to `github` needs explicit permission, every time.

```bash
git push github release-<version>-github
```

Then open a PR with `gh pr create` and let the user **squash-merge** it. A release PR body is three
to five paragraphs adapted from the changelog narrative, closing with a line on version bumps and a
pointer to the Upgrade section.

### 7e. Verify the merge before tagging

```bash
git fetch github main
git rev-parse 'github/main^{tree}'   # EXPECT: == git rev-parse 'origin/main^{tree}'
```

---

## 8. Tags — two-sided

`v<version>` points at a **different commit per remote** — Forgejo's merge commit and GitHub's
squash commit — so one local tag cannot serve both.

```bash
# Forgejo (safe as soon as the release PR is merged; does not wait on GitHub)
git tag -a v<version> origin/main -m "Cambium <version> — <Name>"
git push origin v<version>

# GitHub — temp tag at its own squash commit, pushed under the real name
git fetch github main
git tag -a _tmp github/main -m "Cambium <version> — <Name>"
git push github _tmp:refs/tags/v<version>
git tag -d _tmp
```

Verify both dereference to their own remote's head:

```bash
git ls-remote origin 'refs/tags/v<version>^{}'
git ls-remote github 'refs/tags/v<version>^{}'
```

> **`git ls-remote --tags | tail` lies.** Refs sort lexically, so `v0.10.0` and `v0.12.0` land next
> to `v0.1.0` near the *top* of the list, not the bottom. Tailing it produces a confident, wrong
> "this release was never tagged" claim. Always pipe through `sort -V`.

---

## 9. Publish to npm

**Runner first, then CLI** — the CLI pins the runner exactly, so the pin must resolve on the
registry before the CLI is published.

```bash
npm publish -w @redwood-labs/cambium-runner
npm publish
```

Authentication is the user's to handle — hand them the commands and let them run them. Do not
inspect or ask for credential state.

Confirm afterward:

```bash
npm view @redwood-labs/cambium version
npm view @redwood-labs/cambium-runner version
npm view @redwood-labs/cambium@<version> dependencies.@redwood-labs/cambium-runner
```

**PyPI** (`cambium-client`) is separate and usually a no-op — only when
`packages/cambium-client-python/` changed.

---

## 10. Record the runbook

Write `records/RELEASE-RUNBOOK-<version>.md` (the directory is gitignored — these are working
records, not shipped docs). Carry forward: verified state of both remotes, the gate results with
their numbers, a step table with commits, anything newly learned, and open follow-ups.

Each release's runbook is derived from the previous one. When a step surprises you, write the
surprise down there **and** fold it back into this skill.

---

## Traps, collected

Each of these cost real time at least once.

| Trap | What happens | Guard |
|---|---|---|
| Dev interpreter ≠ deploy target | EOL/modern dev Ruby masks Alpine/Ruby-3.4 breakage (RED-377) | Run the `test-on-ruby.mjs` container gate; read the failure |
| `test-on-ruby.mjs` archives HEAD | Re-running after an uncommitted fix retests the old code | Commit first |
| That archive has no `.git` | Tests shelling out to `git` fail only there | Skip on a `rev-parse` probe |
| `ls-remote --tags \| tail` | `v0.1x` sorts near `v0.1.0`; looks untagged | `sort -V` |
| `diff github/main origin/main` | Insertions look like GitHub-unique content | `ls-tree` + `comm -23` |
| Three-arg `git merge-tree` | Reports 0 conflicts, real merge conflicts | Don't merge; use `commit-tree` |
| Mirror squash | Contributor authorship vanishes on the public repo | `Co-Authored-By:` in the commit-tree message |
| `files` allowlist | README silently missing from the tarball | `npm pack --dry-run \| grep README` |
| Case-insensitive refs dir | `red-bug/x` unresolvable next to `RED-bug/` | Match on-disk casing, or `git pack-refs --all` |
| Merged PR, no changelog entry | Ships undocumented | The coverage loop in step 1 |
| "(this release)" written mid-cycle | Points at the previous release once closed | Grep before closing |
