# Releasing npm packages

All eleven `@loyalty-interchange/*` workspaces are configured as public packages
with provenance, repository metadata, Node.js requirements, and restricted
`dist` package contents. The first release (v0.1.0) shipped through this
pipeline with provenance attestations.

## One-time npm setup

1. Create or claim the `@loyalty-interchange` npm organization.
2. A brand-new package must exist on npm before it can use trusted publishing.
   A maintainer publishes its first version with `npm publish --no-provenance`,
   then continues with step 3.
3. For each package, add a trusted publisher on npm: repository
   `craveup-oss/openregulars`, workflow `release.yml`, environment `npm`, with
   `npm publish` allowed. A new trusted publisher expires unless it publishes
   within two days.
4. Protect the GitHub `npm` environment with required reviewers.

The workflow stores no npm token. GitHub proves its identity to npm for each
package, and npm returns a short-lived credential.

Only jobs that use the `npm` environment can publish. The `build` job installs
dependencies, runs tests, and packs the packages without that environment. The
`publish` job runs no dependency code. It requires each packed `package.json` to
match the repository, then publishes the packed files. Never add the `npm`
environment to a job that runs `npm ci` or repository scripts. Dependency code in
the `build` job, including install scripts and tests, can still change the other
packed files.

## Verify without publishing

Run the **Publish npm packages** workflow manually with `dry_run` enabled, or:

```sh
npm ci
npm run verify
npm run spec:check
npm run release:manifest:check
npm run test:packages
```

## Release manifest evidence

Every release candidate carries an OpenRegulars release manifest. The manifest pins the
source commit and tag, OpenAPI digest, ordered Postgres migration-set digest,
package versions and npm SRI values, OCI image digest and provenance URL,
dependency evidence hashes, direct database connection mode, and conformance
run evidence.

The checked-in example must always validate:

```sh
npm run release:manifest:check
```

The published JSON Schema validates manifest shape. Consumers must also run the
OpenRegulars release manifest semantic validator, because release evidence contains
cross-field bindings that JSON Schema cannot express portably, including the
requirement that `image.reference` is pinned to `image.digest`.

Generate a release manifest only from release artifacts. The generator derives
Git commit, release tag, repository, OpenAPI SHA-256, migration-set SHA-256,
package integrities, lockfile hash, Node version, and npm version from the
checkout and toolchain. The remaining values come from release artifacts through
flags or matching environment variables:

```sh
npm run release:manifest -- \
  --out docs/releases/lip-release-manifest.generated.json \
  --image-reference ghcr.io/craveup-oss/openregulars@sha256:<digest> \
  --image-digest sha256:<digest> \
  --image-provenance-url https://github.com/craveup-oss/openregulars/actions/runs/<run>/attestations/sha256:<digest> \
  --audit-report-sha256 <64 lowercase hex> \
  --sbom-sha256 <64 lowercase hex> \
  --risk-register-sha256 <64 lowercase hex> \
  --moderate <count> \
  --high <count> \
  --critical <count> \
  --unapproved-high 0 \
  --unapproved-critical 0 \
  --verification-run-url https://github.com/craveup-oss/openregulars/actions/runs/<run> \
  --conformance-report-sha256 <64 lowercase hex>
```

Do not hand-edit generated manifests to make evidence line up. If the generator
cannot derive an exact source tag, package integrity, image digest, dependency
hash, or conformance digest, the release is missing evidence and must stop.
The release workflow enforces this for publish paths by generating
`.lip/release-manifest.json`, validating that candidate manifest, uploading it
with the npm audit report, CycloneDX SBOM, risk register, and conformance
report as workflow artifacts, and attaching those evidence files to the GitHub
release before any npm publish command runs. It generates the conformance report
in the build job, derives its digest during evidence preparation, builds the
candidate OCI image into a local archive, attests that candidate digest, and
copies the image to GHCR only after the manifest validates. Keep the
`LIP_RELEASE_RISK_REGISTER_PATH` repository variable populated for the candidate
release. The workflow installs and asserts the `package.json` `packageManager`
npm version before `npm ci`, audit, SBOM, package-integrity, and manifest
evidence generation. It derives npm audit, SBOM, risk-register, conformance,
image, and unapproved dependency counts from release evidence generated during
the run.

The dependency risk register must be JSON matching
`docs/releases/dependency-risk-register.example.json`. It binds to the exact
candidate `package-lock.json` and npm audit report with `lockfileSha256` and
`auditReportSha256`. Every moderate, high, and critical audit finding requires
one non-expired matching `name`, `severity`, and `range` entry with status
`approved` or `mitigated`; otherwise the release evidence gate fails. High and
critical findings also drive the manifest's zero-unapproved release assertion.

Current session-advisory-lease paths require direct database connections, so
`database.connectionMode` is intentionally fixed to `direct`. A transaction
pooler release requires a separately approved lease redesign and conformance
proof before this manifest contract changes.

## Publish

Bump changed package versions and internal dependency ranges together, then
publish a GitHub release. The release workflow verifies the repository and
publishes each package after the ones it depends on, and skips any version
already published. Rerun failed jobs to finish a partial publish.

The immutable GitHub `v0.2.0` release exists, but its two publish attempts
stopped at the first npm package because the `npm` environment supplied no
`NPM_TOKEN`. No `0.2.0` package exists in the live registry, and its changes
ship in `0.3.0`. Do not move or recreate that tag. Before creating a release,
run the workflow with `dry_run` enabled, which also checks that npm trusts the
workflow for every package.

Apart from a new package's first version, publishing is intentionally not
performed from a developer laptop. A failed package stops the workflow to avoid silently producing a partially ordered
release.
