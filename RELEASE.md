# Releasing Faimulus

Faimulus uses one committed application version for core, server, and docs.
Application releases publish the server container image and documentation site
together. The driver SDK remains independently versioned and published.

## GitHub Actions workflows

- `verify.yml` runs on pull requests, pushes to `master`, and as a prerequisite
  for every release. It executes `npm run check`, `npm test`, and
  `npm run build`.
- `release-application.yml` publishes `faimulus/server` to Docker Hub and
  deploys <https://faimulus.github.io/faimulus/> for `vX.Y.Z` tags. A successful
  image publication also creates the matching GitHub Release.
- `release-npm.yml` publishes `@faimulus/driver-sdk` for
  `driver-sdk-vX.Y.Z` tags and creates the matching GitHub Release after npm
  accepts the package.

The application workflow checks that the tag matches the version committed in
the root, core, server, docs, and lock manifests. It runs the reusable
verification workflow once before either deployment starts.

Application changes are curated under `Unreleased` in `CHANGELOG.md`. Driver
SDK changes are curated separately under `Unreleased` in
`projects/driver-sdk/CHANGELOG.md`. `npm run check:changelog` validates both
files. Release commands require at least one entry in the relevant
`Unreleased` section, promote it to the requested version and current UTC date,
and recreate an empty `Unreleased` section for subsequent work.

## Application releases

The version in the root `package.json` is canonical. The same version must be
present in the core, server, and docs manifests, the lockfile workspace entries,
and the server dependency on `@faimulus/core`. `npm run check:release-version`
enforces this contract.

The release helper requires a clean worktree. Add curated application notes to
the root changelog before invoking it. The helper promotes those notes, updates
all coordinated versions, runs checks, tests, and the full build, creates a
`release: vX.Y.Z` commit and annotated `vX.Y.Z` tag, then atomically pushes the
current branch and tag:

```console
npm run release:patch
npm run release:minor
npm run release:major
npm run release -- 1.2.3
```

An explicit version must be greater than the committed version. If verification
fails before the release commit, inspect the failure and either keep the
generated version and changelog changes while fixing it or restore the five
version files and `CHANGELOG.md` before retrying. If the atomic push fails, the
commit and tag remain local; resolve the remote or permission problem and push
that existing branch and tag instead of generating another release.

## npm packages

Publishing `@faimulus/core` to npm is temporarily disabled. Its manifest is
private, and no workflow responds to core tags. Core is still versioned, built,
tested, used to generate API documentation, and embedded in the matching server
image.

The driver SDK remains independent. Its helper accepts `patch`, `minor`,
`major`, or an explicit `X.Y.Z` version. Add curated SDK notes to
`projects/driver-sdk/CHANGELOG.md` before invoking it:

```console
npm run release:driver-sdk:patch
npm run release:driver-sdk -- 0.2.0
```

The SDK workflow builds the selected package, stamps the prepared manifest from
the `driver-sdk-vX.Y.Z` tag, and publishes to <https://www.npmjs.com/> with
public access and GitHub Actions provenance.
The source `projects/driver-sdk/package.json` intentionally remains at version
`0.0.0`; the release workflow stamps only the prepared package manifest.
The helper promotes the SDK changelog, runs full verification, creates a
`release: driver-sdk vX.Y.Z` commit and annotated tag, then atomically pushes
the current branch and tag. If verification fails, keep the promoted changelog
while fixing the problem or restore it before retrying.

After publication, the workflow creates a non-draft GitHub Release titled with
the `driver-sdk-vX.Y.Z` tag using that version's curated SDK changelog section.
Application changes are therefore not included. Driver SDK releases do not
replace the application release shown as the repository's **Latest** release.

Before the first release:

1. Confirm that the npm account or organization owns the `@faimulus` scope and
   can publish `@faimulus/driver-sdk`.
2. Create a granular npm automation token with permission to publish the
   package.
3. Add the token as the GitHub Actions repository secret `NPM_TOKEN`.
4. Run the first release. The publish step receives the secret as
   `NODE_AUTH_TOKEN`; this initial publication creates the package on npm.

After the package exists, open `@faimulus/driver-sdk` on npmjs.com and configure
**Settings > Trusted Publisher** for GitHub Actions with organization
`faimulus`, repository `faimulus`, workflow filename `release-npm.yml`, no
environment, and the `npm publish` action. Then remove the `NODE_AUTH_TOKEN`
environment block from `release-npm.yml`. Keep the workflow's `id-token: write`
permission, which allows npm to authenticate the workflow through OIDC and
automatically generate provenance. After one successful trusted publication,
delete the `NPM_TOKEN` GitHub secret and revoke its npm token.

Never commit a token-bearing `.npmrc`. The root `.npmrc` path is ignored for
local credentials. Trusted Publishing requires npm CLI 11.5.1 or newer, Node.js
22.14.0 or newer, and a GitHub-hosted runner; the workflow uses Node.js 24 and
`ubuntu-latest`.

## Server container

The application workflow publishes these Docker Hub tags from `vX.Y.Z`:

- `faimulus/server:latest`
- `faimulus/server:<major>`
- `faimulus/server:<major>.<minor>`
- `faimulus/server:<major>.<minor>.<patch>`

After the image push succeeds, the workflow creates a non-draft GitHub Release
titled with the `vX.Y.Z` tag, uses that version's curated root changelog section
as its notes, and marks it as **Latest**. The Docker Hub description update and
the documentation deployment run independently and do not gate GitHub Release
creation. An image can therefore be published with its GitHub Release even if
one of those maintenance tasks later fails.

GitHub Release jobs use the repository-provided `GITHUB_TOKEN` and grant
`contents: write` only at the job level. No additional release secret is
required.

Before the first release:

1. Create or confirm the public Docker Hub repository `faimulus/server`.
2. Create a Docker Hub personal access token with read, write, and delete scope.
   The description API requires this scope in addition to image push access.
3. Add the Docker Hub account name as `DOCKERHUB_USERNAME` and the access token
   as `DOCKERHUB_TOKEN` in GitHub Actions repository secrets.

The server image contains the channel runtime and unified driver SDK.
Application-owned memory, provider, and channel drivers are loaded from the
mounted workspace.

## Documentation

In **Settings > Pages**, set the source to **GitHub Actions**. A `vX.Y.Z` tag
builds VitePress with `DOCS_BASE=/faimulus/` and deploys the generated site to
the `github-pages` environment.

Before creating a documentation tag, verify the authored and generated site,
the self-hosted image, and optional subpath deployment:

```bash
npm run check:docs
npm run build:docs
docker build -f projects/docs/Dockerfile -t faimulus-docs:verify .
docker build --build-arg DOCS_BASE=/faimulus/ -f projects/docs/Dockerfile -t faimulus-docs:subpath-verify .
```

Confirm that `/healthz`, a nested clean URL, local search, generated TypeScript
reference pages, and the design-archive warnings are present. The self-hosted
image must run as the unprivileged `nginx` user. It is not published by the
GitHub release workflows.

## Channel runtime release checklist

Run these checks before creating a server tag that changes channel runtime or
workspace driver loading:

```bash
npm run format:check
npm run lint
npm run check:driver-sdk
npm run check:server
npm run test:driver-sdk
npm run test:server
npm run build:driver-sdk
npm run build:core
npm run build:server
docker build -f projects/server/Dockerfile -t faimulus/server:verify .
```

Also verify that:

- The image starts with a fresh data directory and reports a healthy server.
- An instance can be created, enabled, disabled, updated, and deleted through
  the generic Channels UI.
- A fake or test driver can submit a workflow and receive one authenticated,
  idempotent completion callback.
- A workspace driver with locked external dependencies installs once, reuses
  its run-data cache, and loads without an application-specific image.
- `CHANNEL_SECRET` is a retained long secret for signed channel callback
  payloads.
- `CHANNEL_SECRET_KEY` is a retained base64-encoded 32-byte key. Backups are not
  recoverable without it.
- Mounted workspace drivers are trusted and compatible with SDK API version 1.

When a driver SDK or callback-contract change is required by channels, release
the SDK first, update the application dependency, then create the coordinated
application release. Application-owned drivers are versioned and deployed with
their workspace.

## Repository rulesets

Configure a branch ruleset for `master` that requires pull requests and the
GitHub Actions verification status check. Both release helpers create and push
a release commit, so authorized maintainers or release automation need
permission to push that commit. If direct pushes are prohibited, promote the
relevant changelog and prepare the coordinated application version changes, if
applicable, through a pull request. After merging, run the release metadata
checks and create the matching tag from the merge commit.

Configure tag rulesets for `v*` and `driver-sdk-v*` that restrict tag creation,
update, and deletion to authorized release maintainers or explicit bypass
actors.

Rulesets control who may push release tags. The release workflows still reject
malformed lookalike tags before registry authentication or deployment.
