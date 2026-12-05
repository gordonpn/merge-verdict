# Merge Verdict Task Runner

default:
    @just --list

# Build standalone ESM and CommonJS distributions
build:
    pnpm run build

# Verify standalone distribution bundle integrity in an isolated directory
test-build:
    pnpm run test:build

# Verify existing bundles under the selected runtime without invoking build tooling
check-runtime:
    node scripts/check-build.mjs

# Run unit tests
test:
    pnpm test

# Execute default-branch assertion against isolated local Git repositories
test-default-branch:
    pnpm test tests/tooling/assert-default-branch.test.ts

# Verify PR-Agent posting receipts and workflow provenance discovery
test-pr-agent-producer:
    pnpm test tests/collector/pr-agent-publisher.test.ts tests/collector/pr-agent-provenance.test.ts

# Run unit tests with code coverage report
test-coverage:
    pnpm run test:coverage

# Lint GitHub Actions workflow definitions
lint-workflows:
    actionlint

# Reject mutable external action and reusable-workflow references
check-action-pins:
    node scripts/check-action-pins.mjs

# Audit production dependencies; set audit-level=low to also fail on lower severities
audit audit-level="high":
    pnpm audit --prod --audit-level={{quote(audit-level)}}

# Run linter checks
lint:
    pnpm run lint

# Automatically format codebase
format:
    pnpm run format

# Run TypeScript typechecker
typecheck:
    pnpm run typecheck

# Verify markdown files for broken links, em dashes, and emojis
check-docs:
    python3 scripts/check-docs.py
