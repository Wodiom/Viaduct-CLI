# Contributing

## Reporting a bug

[Open an issue](https://github.com/Wodiom/Viaduct-CLI/issues/new/choose) and pick
the form that fits:

- **Conversion failure** if `viaduct` stopped with an error.
- **Converted but broken** if it converted but the extension misbehaves in Safari.
- **Other bug** for anything else in the command itself.

Include the extension (a Chrome Web Store link or the `.zip`), the full terminal
output, and your macOS and Xcode versions. `viaduct --version` prints the
viaduct version.

## Building

You need macOS with a full Xcode install and Node.js 18 or newer.

```
npm install
npm run build
node dist/cli.js <input> [options]
```

`npm test` builds and runs the test suite. `npm run typecheck` checks the types.
How the converter works is in [docs/guide.md](docs/guide.md) and the
[documentation](https://wodiom.com/viaduct-cli/docs/).

## Pull requests

Pull requests that fix a bug are welcome. Keep each one to a single fix, add a
test under `test/` when the bug can be reproduced, and say in the description
which Safari behavior caused it. Every line of the runtime shim runs inside every
converted extension, so a fix has to be general: detect the behavior, never the
extension's name or ID. For larger changes or new features, open an issue first.

## License

Viaduct CLI is released under the [PolyForm Shield License 1.0.0](LICENSE). By
contributing you agree that your contribution is licensed the same way.
