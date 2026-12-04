# DeepSeek reviewer source and runtime audit

The workflow pins [hustcer/deepseek-review v1.22](https://github.com/hustcer/deepseek-review/tree/15a228bf15e01ef1f4d195eab4febbd7809dd2ed) to its full commit SHA. The `v1` reference resolved to that commit during the 2026-12-04 inspection. This freezes the action's metadata and reviewer modules; it does not make its entire executable dependency graph immutable.

## Inspected execution path

- The upstream [action metadata](https://github.com/hustcer/deepseek-review/blob/15a228bf15e01ef1f4d195eab4febbd7809dd2ed/action.yaml) invokes `hustcer/setup-nu@v3.30`, requests Nushell `0.117.0`, and launches the pinned `nu/review.nu` module. Its imports reach `diff.nu`, `common.nu`, `util.nu` and the runtime's `std-rfc/kv` module.
- Reviewer code obtains PR metadata/diff over GitHub HTTPS and sends model requests to the configured DeepSeek endpoint; it publishes the response through GitHub. These are data/API calls, not evidence that provider output is correct. This audit did not execute provider calls or post a live review.
- The existing event guards, prompt, action inputs, GitHub permissions and credential failure behavior are preserved. The provider key is available only to the credential-validation step and reviewer action input, not job-wide to eligibility, checkout or prompt-reading steps. The composite's own child steps remain inside the credentialed action trust boundary.

## Remaining transitive trust

The composite's `setup-nu@v3.30` reference is mutable. Its annotated tag resolved to [commit 1b8faed9a8ff673c8ce0beae243e0b72d0787241](https://github.com/hustcer/setup-nu/tree/1b8faed9a8ff673c8ce0beae243e0b72d0787241). The inspected `src/setup.ts` downloads a release asset through `@actions/tool-cache` without checking a committed content digest. The compiled JavaScript and its dependency closure have not been independently reproduced in this audit.

Official [Nushell 0.117.0 release metadata](https://api.github.com/repos/nushell/nushell/releases/tags/0.117.0) reports Linux x86_64 archive asset `729055920` with SHA-256 `33b907da92b0e80bd10fea9fa0e8a1624cabfebd89ee2568e365da3c492ffc68`. This is an observed upstream digest, not a checksum currently enforced by this workflow. The fixed version alone does not authenticate replacement release bytes.

Removing these remaining mutable execution paths requires either an upstream composite update or a separately reviewed launcher/runtime installation path. This change deliberately preserves the provider contract instead of replacing that launcher without compatibility evidence. The direct source pin is a bounded improvement, not full supply-chain closure or evidence of an upstream compromise.

## Regression check and verification

`just check-action-pins` parses top-level repository workflow YAML with the installed `yaml` dependency, checking `jobs.<id>.uses` and `jobs.<id>.steps[].uses`. Ordinary input/environment fields named `uses` are data. It permits local actions, requires full 40-hex commit pins for external actions/reusable workflows, and SHA-256 digests for container actions. A container tag accompanying a digest retains the [digest identity](https://github.com/distribution/reference/blob/v0.6.0/normalize.go#L88-L118). CI runs this check. It does not recursively fetch upstream action metadata or authenticate runtime downloads; those remain subject to explicit review. GitHub [does not support workflow subdirectories](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows#creating-a-reusable-workflow).

Tooling tests exercise pinned and rejected action forms and run only the local credential-validation shell with dummy, blank and whitespace inputs. Workflow lint validates syntax. These checks do not use provider credentials, call the reviewer API or consume reviewer quota. Runtime installation and live reviewer behavior remain unverified here.
