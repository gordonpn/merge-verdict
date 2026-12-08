# Cutting and Verifying Releases

Merge Verdict uses [the release workflow](../.github/workflows/release.yml) to validate, smoke-test, tag, and publish standalone GitHub Action releases containing `action.yml` and a prebuilt `dist/action.js` bundle (without committing generated `dist/` build outputs to `main`).

## Release Procedure

1. Open **Actions -> release -> Run workflow** on GitHub.
2. First run with:
   - `version`: semantic tag (`vMAJOR.MINOR.PATCH`, for example `v0.1.0`)
   - `dry_run`: `true`
3. Verify the dry-run succeeds:
   - Checks out the protected default branch and verifies it with [assert-default-branch.sh](../scripts/assert-default-branch.sh).
   - Runs `pnpm run typecheck`, `pnpm run lint`, `pnpm test`, and `pnpm run test:build`.
   - Stages `action.yml`, `dist/action.js`, `dist/action.js.map`, `package.json`, `LICENSE`, and `README.md`, executes a standalone Node 24 smoke run (`MERGE_VERDICT_DISABLE_AUTORUN=true`), and generates `SHA256SUMS.txt`.
4. Run **release** again with `dry_run: false` and the same `version` tag to create the annotated release tag and publish the GitHub Release with attached `dist/action.js`, `dist/action.js.map`, and `SHA256SUMS.txt` assets.

## Pinning Released Actions in Consuming Repositories

After publishing `vX.Y.Z`, resolve the release tag's full 40-character commit SHA and reference it immutably:

```sh
git ls-remote --tags https://github.com/gordonpn/merge-verdict.git refs/tags/v0.1.0^{}
```

Use that 40-character commit SHA in downstream `uses:` references rather than a mutable tag name.
