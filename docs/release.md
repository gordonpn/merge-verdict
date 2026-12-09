# Cutting and Verifying Releases

Merge Verdict uses [the release workflow](../.github/workflows/release.yml) to validate, smoke-test, tag, and publish standalone GitHub Action releases containing `action.yml` and a prebuilt `dist/action.js` bundle (without committing generated `dist/` build outputs to `main`).

## Release Procedure

1. Ensure the target version matches `package.json` and `src/index.ts` (`VERSION`) on the default branch.
2. Open **Actions -> release -> Run workflow** on GitHub from the default branch.
3. First run with:
   - `version`: semantic tag (`vMAJOR.MINOR.PATCH`, for example `v0.1.0`)
   - `dry_run`: `true`
4. Verify the read-only `verify` job succeeds:
   - Rejects non-semver tags and non-default-branch dispatches.
   - Checks out the protected default branch and verifies it with [assert-default-branch.sh](../scripts/assert-default-branch.sh).
   - Verifies the release tag version matches `package.json` and `src/index.ts`.
   - Runs `pnpm run typecheck`, `pnpm run lint`, `pnpm test`, and `pnpm run test:build`.
   - Smoke-tests `dist/action.js` inside an isolated ESM directory without repo dependencies and generates `SHA256SUMS.txt` over `action.yml`, `dist/action.js`, and `dist/action.js.map`.
5. Run **release** again from the default branch with `dry_run: false` and the same `version` tag to execute the `publish` job (`contents: write`):
   - Re-verifies `SHA256SUMS.txt` and cross-job `bundle_sha256` provenance.
   - Commits `dist/action.js`, `dist/action.js.map`, and `SHA256SUMS.txt` directly as a child commit of the verified `main` commit (without advancing `main`), creates annotated tag `vX.Y.Z`, and pushes only `refs/tags/vX.Y.Z` (or, on retry, verifies that the existing tag is a single child of the verified source commit with the release commit subject, the bundle digest, SHA256SUMS.txt, and every file named in that checksum file).
   - Creates the GitHub Release and attaches `action.yml`, `dist/action.js`, `dist/action.js.map`, and `SHA256SUMS.txt` as Release assets.

## Pinning Released Actions in Consuming Repositories

After publishing `vX.Y.Z`, resolve the annotated release tag's full 40-character commit SHA (whose tree contains `action.yml` and prebuilt `dist/action.js`, and whose parent is the verified `main` commit) and reference it immutably:

```sh
git ls-remote --tags https://github.com/gordonpn/merge-verdict.git refs/tags/v0.1.0^{}
```

Use that 40-character commit SHA in downstream `uses:` references rather than a mutable tag name.
