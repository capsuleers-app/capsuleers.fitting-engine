# Release & wiring checklist

Everything in the package is built, tested (parity 662/0, differential harness
0 unexpected diffs, coverage 0 silent) and publish-verified
(`npm publish --dry-run` → tarball with dist/ + data/).
The steps below need **your npm + GitHub credentials** and so must be run by you.

## 0. Check the name is free (one-time)

The package is **unscoped**: `eve-fit-engine`. Confirm it's available before
publishing:

```bash
npm view eve-fit-engine   # expect E404 (free). If it returns a package, the
                          # name is taken — rename in package.json + re-run the
                          # repo-wide rename, e.g. to @williamfalci/eve-fit-engine.
```

## 1. First publish (manual, one-time)

```bash
cd Capsuleers.FitEngine
npm login                # your npm account
npm publish              # unscoped public package; runs prepublishOnly (typecheck + build)
```

After this, `npm view eve-fit-engine version` → `0.1.0`.

> Subsequent data updates publish **automatically**: `.github/workflows/sde-refresh.yml` commits them and `release.yml` publishes
> (only when the SDE actually changes + parity stays green).

## 2. Enable auto-publish CI (one-time)

1. npm uses **trusted publishing** (OIDC), no token: on npmjs.com → package **Settings → Trusted Publisher**,
   add GitHub Actions `capsuleers-app/capsuleers.fitting-engine` for `release.yml` (the only
   workflow that publishes), environment `prod`, "Allow npm publish" ticked. (Bypass-2FA tokens are being
   restricted by npm: an `NPM_TOKEN` started returning `E404` on publish in Dec 2026.)
2. `release.yml` declares `id-token: write` and upgrades npm to >= 11.5.1 before `npm publish`.
3. (Optional) Trigger `sde-refresh.yml` once via **Actions → sde-refresh → Run workflow**
   to validate the pipeline (on unchanged data it will say "up to date" and not publish).

## 3. Point capsuleers.app at the published package

In `Capsuleers.Site/package.json`, change the dependency:

```diff
- "eve-fit-engine": "file:../Capsuleers.FitEngine",
+ "eve-fit-engine": "^0.1.0",
```

Then `npm install` in the app. **Required before the Docker build** — the `file:`
spec does not resolve inside Docker (the sibling repo isn't in the build context).

## 4. Ship the app + deploy (same release)

The Dockerfile already bakes the package's `data/` into the image and the K8s
manifest already drops the old `build-fitting-bundle` init container + reads
`NUXT_FITTING_BUNDLE_OUT=/app/fitting-data`. Build the app image and apply the
manifest together so the removed init container and the new image land at once.

## Ongoing (hands-off)

- **Merge to `master`** → `release.yml` gates (`test:pyfa`, `audit:coverage`, `test:drones`), bumps,
  publishes and tags automatically (`chore(release): vX.Y.Z [auto]`). Version = the Go twin's highest tag
  if higher than this package's, else patch + 1 (`scripts/next-version.sh`), so twin PRs merged together
  release the same version in both repos. Docs/CI/test/script-only pushes release nothing
  (`paths-ignore`, listed in `release.yml`); PRs never publish. A minor/major is a manual
  **Actions → release → Run workflow** (`bump`).
- **EVE SDE update** → `sde-refresh.yml` (daily) rebuilds `data/` from CCP, runs
  parity/coverage, and commits it if green; that push starts `release.yml`, which publishes a patch. Bump the app dependency
  + redeploy to pick it up.
- **Pyfa code change** → `pyfa-drift.yml` (weekly) opens an issue listing the
  changed effect IDs for a human to port (then parity gates the release).
