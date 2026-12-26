# Contributing to factory

Thank you for your help.

## Report a bug or ask for a feature

1. Search the [issues](https://github.com/dean0x/factory/issues) first.
2. If no issue matches, open a new issue. Use the bug report form or the feature request form.
3. Do not report a security problem in a public issue. Follow [SECURITY.md](SECURITY.md).

## Build and test

```bash
git clone https://github.com/dean0x/factory.git
cd factory
npm ci
npm run typecheck
npm run build
npm run test:unit
npm run test:integration
```

factory needs Node.js 22 or later. The integration tests need `tmux`.

CI also runs these checks:

```bash
npm run test:mod
npm run exit-check
npm run install-check
npm run check:docs
```

`npm run test:mod` validates the board mod and the repo marketplace, and runs the mod tests. It needs `claude` on the `PATH`, because only the Claude Code mod test host runs the mod tests. CI installs a pinned Claude Code version for this step.

The integration tests, the exit check and the install check use `dist/factory.js`, so run `npm run build` first. Some integration tests need tmux 3.0 or newer, and skip with a note when tmux is missing. At most 4 integration files run at the same time. On a loaded machine, set `FACTORY_TEST_WAIT_FACTOR` to a number from 1 to 100, for example `FACTORY_TEST_WAIT_FACTOR=3 npm run test:integration`. The waits of the integration tests for a launch, a file, a screen or the end of a process are then that many times longer. So are the limits of their child processes and the time limits of all tests. A wait that runs out shows the load of the machine. The exit check makes the tarball of the package and installs it in a throw-away `HOME`. Then it runs `init` in a repo whose https origin a local bare repo serves. It runs `start --dry-run` and `doctor` from the factory folder, from the coordinator folder and from the clone. Last, it searches the generated files and the help text for names that must not be there. It never writes the real `HOME`, the real state folder or the real tmux server.

The install check pushes the commit of this checkout into a throw-away bare repo. Then `npm pack` builds that commit with `prepare`, and `npm install --global` installs the tarball in a throw-away prefix. The check compares the installed `dist/factory.js` with the build. It runs the install scripts of the packages, and it needs the npm registry. It never writes the real `HOME`, the real npm prefix or this repo.

`npm run check:docs` checks that the design documents agree with each other.

The folder `docs/` holds the user guides, the design, the roadmap, the plans and the review summaries of the project. The design, the plans and the reviews describe the setup of the author as the first user. You do not need them to use factory.

## Pull requests

1. Make a branch from `main`.
2. Make the change. Add or update tests where the project has tests.
3. Do the checks in the "Build and test" section and make sure that they pass.
4. Open a pull request against `main` and fill in the template.

The maintainer squash-merges each pull request.
The pull request title becomes the commit title.
Use a [Conventional Commits](https://www.conventionalcommits.org/) title, for example `fix: handle an empty file`.

## License

By contributing, you agree that your contributions are licensed under the MIT License.
