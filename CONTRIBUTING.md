# Contributing to Turnweave

This repository holds three packages: `@turnweave/gateway`, `@turnweave/coding`, and `@turnweave/mcp`. The same rules apply to all of them. Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Before you start

- **Found a bug?** Open a [bug report](https://github.com/phuoctrung-ppt/turnweave-sdk/issues/new/choose) with the shortest code that shows it.
- **Want a new feature or a change of the API?** Open a feature request first, so that we agree on the approach before you write code.
- **Found a vulnerability?** Do not open an issue. Follow [SECURITY.md](SECURITY.md).

## Setup

You need Node.js 22 or later.

```sh
git clone https://github.com/phuoctrung-ppt/turnweave-sdk.git
cd turnweave-sdk
npm ci
npm run check
```

`npm run check` runs formatting, linting, build, types, tests, and a clean install of the packages. CI runs the same command. The [README](README.md#development) lists the other commands.

## Making a change

1. Create a branch from `main` for each change.
2. Import local files by their real extension: `./gateway.ts`, not `./gateway.js`.
3. Add tests for any behavior you change. They must run without a network or an API key.
4. Keep `@turnweave/gateway` free of dependencies, and keep the SDK stateless: storage, identity, and permissions belong to the application.
5. Describe changes that users notice in [CHANGELOG.md](CHANGELOG.md), under `## Unreleased`. Add that heading at the top if it is missing.
6. Update the README of the package when its API changes. `docs/index.html` is generated: edit `docs/guide` or the examples, then run `npm run docs`.
7. Run `npm run check` before you open the pull request.

Never commit API keys or `.env` files.

## Commits and pull requests

- Write commit subjects as `type(scope): summary`, for example `fix(gateway): keep the draft when a turn stops`. Common types are `feat`, `fix`, `docs`, and `chore`.
- Keep a pull request to one topic, and say why the change is needed.

All packages share one version number, and the maintainer publishes the releases.

## License

Your contributions are licensed under the [MIT License](LICENSE).
