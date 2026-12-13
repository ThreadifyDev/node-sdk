# npm releases

These workflows belong to `ThreadifyDev/node-sdk` (the SDK repository root),
not the parent Engine repository.

Pull requests and pushes to `main` run `.github/workflows/ci.yml` on Node 22 and
24. The checks install locked dependencies, build CommonJS, run the SDK tests,
and install an actual npm tarball into a temporary project to verify ESM and
CommonJS imports. They do not require a running Threadify engine.

Publishing a GitHub release triggers `.github/workflows/npm-publish.yml`.
Its verification job requires the release tag to equal `v<package.json version>`
and the lockfile to contain that same version. It runs tests and package checks,
then uploads the tested tarball. The separate publishing job publishes that exact
tarball directly with npm provenance. Stable releases use `latest`; prerelease versions
such as `0.2.0-beta.1` require the GitHub prerelease flag and use `next`.

## One-time configuration

In the npm settings for `@threadify/sdk`, add a GitHub Actions trusted publisher:

- Organization: `ThreadifyDev`
- Repository: `node-sdk`
- Workflow filename: `npm-publish.yml`
- Environment: leave blank.
- Allow direct publishing with `npm publish`.

No GitHub environment is configured for this workflow. It uses GitHub-hosted
runners, Node 24, and npm 11.19.0, which supports trusted publishing.
Authentication uses OIDC; no `NPM_TOKEN` secret is required.
See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).

## Release a version

Releases run from the workspace root (the folder that holds this SDK and the
Engine), with the GitHub CLI signed in (`gh auth login`):

1. `make sdk-version SDK=js V=<version>` updates `package.json` and the lockfile,
   and turns the `[Unreleased]` notes in `CHANGELOG.md` into a dated section.
   Review the changelog, then commit and push to `main`.
2. `make sdk-release SDK=js` checks the repo, versions, changelog and npm, runs
   the same checks as the workflow, pushes the `v<version>` tag, publishes the
   GitHub release with the changelog notes, follows the publish run and waits
   for npm. A release left as a draft is published.
3. `make sdk-status SDK=js` shows the tag, release, publish runs and npm
   dist-tags.

`make sdk-release-dry-run SDK=js` does the preflight and checks without tagging
or publishing.

No manual staging approval is needed. Pushing a commit or tag alone does not
publish; the trigger is a published GitHub release.

For local verification, run `npm ci`, `npm test`, and `npm run test:package`.
The final command writes `.release/package.tgz`. Nothing is published locally.

The protobuf codecs in `src/generated` are committed and shipped in both ESM
and CommonJS builds. To update them from the Engine workspace's canonical
`proto/threadify/v1/sdk.proto`, install `protoc` and the locked development
dependencies, then run `npm run generate:grpc` and `npm run check:grpc`.
For a separate schema checkout, set `THREADIFY_PROTO_ROOT` to its `proto`
directory. Generation uses the pinned `@protobuf-ts/plugin`; consumers and the
standalone SDK release workflow do not need `protoc` or the Engine checkout.
The SDK tests exercise native HTTP/2 and gRPC-Web on temporary loopback servers.

A staged version also reserves its version number. Review an existing staged
version before retrying its release. A version already published to npm cannot be
overwritten; use a new version for new package contents. The workflow does not
automatically bump versions.
