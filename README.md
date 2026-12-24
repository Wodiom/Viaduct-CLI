<div align="center">

# Viaduct CLI

A macOS command-line tool that converts a Chrome extension into a working Safari extension, for developers porting to Safari and anyone who wants their Chrome extensions in Safari on a Mac, iPhone or iPad.

<img src="https://raw.githubusercontent.com/Wodiom/Viaduct-CLI/main/.github/media/poster.png" alt="Viaduct CLI: the word viaduct with a terminal cursor, above the line: Port your Chrome extension to Safari, in one command" width="760">

[Install](#install) · [Website](https://wodiom.com/viaduct-cli/?utm_source=github&utm_medium=readme&utm_campaign=viaduct-cli) · [Docs](https://wodiom.com/viaduct-cli/docs/?utm_source=github&utm_medium=readme&utm_campaign=viaduct-cli)

[![macOS](https://img.shields.io/badge/macOS-Xcode%20required-555?logo=apple)](#requirements)
[![npm](https://img.shields.io/npm/v/@wodiom/viaduct?label=npm)](https://www.npmjs.com/package/@wodiom/viaduct)
[![License: PolyForm Shield 1.0.0](https://img.shields.io/badge/license-PolyForm%20Shield%201.0.0-blue)](LICENSE)

</div>

## Install

```
npm install -g @wodiom/viaduct
viaduct --doctor
```

The command is `viaduct`. `--doctor` checks that Xcode and its Safari packager
are in place and lists paired iPhones and iPads.

## Requirements

- macOS with a full Xcode install, not just the Command Line Tools, for the
  packaging and build steps. Both `xcrun safari-web-extension-packager` and
  `xcodebuild` come with Xcode.
- Node.js 18.11 or newer.
- For installing on an iPhone or iPad: Xcode 15 or newer (for `devicectl`), an
  Apple ID signed in to Xcode, and a paired device with Developer Mode on.

<p align="center"><img src="https://github.com/user-attachments/assets/6605a42a-f1a5-4c2c-8877-c1836e1c9488" alt="Dark Reader, converted by Viaduct, running in Safari" width="760"></p>

## Quick start

Convert straight from a Chrome Web Store link, build it and install it into
Safari:

```
viaduct "https://chromewebstore.google.com/detail/dark-reader/eimadpbcbfnmbkopoojfekhnkhdbieeh" --install
```

Then turn the extension on in Safari, under Settings, Extensions.

To see what Safari will object to before you convert anything, use `--analyze`:

```
$ viaduct dark-reader.zip --analyze
› viaduct 3.2.0
› Dark Reader (MV3)

WARN (5)
  • [content_scripts] manifest.json
    content_scripts[0] uses world:"MAIN"; supported only on Safari 18.4+ and has no chrome.* access.
    fix: Provide an ISOLATED-world fallback, or feature-detect and degrade on older Safari.
  • [permission] manifest.json [auto-fixed]
    Unsupported permission "fontSettings" will be removed.
    fontSettings has no Safari equivalent; drop.
  …

5 warnings · 8 info (3 auto-fixed, 1 shimmed)

Convertible: no blocking issues.

Manifest changes the converter would apply (4)
  • Dropped `key` (Chrome-only).
  • Dropped `minimum_chrome_version` (Chrome-only).
  • Removed permission(s): `fontSettings`.
  • Added `browser_specific_settings.safari.strict_min_version`.
```

`[auto-fixed]` means the converter handles it for you. `[shimmed]` means Safari
lacks the API but the injected shim emulates it. Add `--json` for a
machine-readable report you can gate CI on.

More examples:

```
viaduct ./my-extension.zip --temp-load          # stage for Safari's "Add Temporary Extension", no Xcode build
viaduct ./my-extension.zip --platforms ios --install   # install on a paired iPhone or iPad
viaduct ./one.zip ./two.crx ./unpacked-dir       # several extensions in one run
viaduct --uninstall <AppName>                     # remove an app you installed
```

## What it does

- Takes a `.zip`, `.crx`, `.xpi`, an unpacked folder, a Chrome Web Store, Edge
  Add-ons or Opera add-ons link, or a direct download link. A renamed CRX still works, since the type comes from
  the file's contents.
- Reports what Safari will refuse before it converts, in a readable
  `CONVERSION_REPORT.md` or as JSON.
- Rewrites the manifest for Safari: drops Chrome-only keys and unsupported
  permissions, turns an MV3 service worker into a non-persistent background
  page, and flags icons, shortcuts, locale strings and URLs that would break.
- Injects a runtime shim for the `chrome.*` APIs Safari doesn't implement, so
  popups and options pages don't load blank.
- Revives toolbar buttons Safari never clicks, with a keyboard shortcut or a
  tiny popup.
- Builds and signs the app with Xcode, finds your Apple team on its own and
  installs into `~/Applications`. A team-signed build survives Safari restarts.
- Installs on a paired iPhone or iPad over USB or Wi-Fi, or writes an `.ipa`.

The [guide](docs/guide.md#what-it-does) walks through every rewrite and shim.

## Options

The flags you'll use most:

| Flag | What it does |
|---|---|
| `--install` | Build, sign and install into Safari (`~/Applications`) |
| `--team <id\|auto>` | Sign with an Apple Team ID; `auto` (the default with `--install`) finds it in Xcode |
| `--platforms <p>` | `macos` (default), `ios` or `all` |
| `--device <name\|UDID>` | With `--platforms ios`: which iPhone or iPad to install on |
| `--ipa <file.ipa>` | With `--platforms ios`: write a signed `.ipa` instead of installing |
| `--archive` | Build a team-signed release `.xcarchive` for each platform |
| `--export <method>` | Archive and export it: `app-store`, `testflight`, `developer-id` or `development`; `--upload` sends it to App Store Connect |
| `--analyze` | Report issues without converting; add `--json` for JSON |
| `--test` | Run the build in a hidden Safari Technology Preview and report what ran; `--test-url <url>` picks the pages |
| `--temp-load` | Stage only, for Safari 18's "Add Temporary Extension" |
| `--watch` | With an extension folder: re-convert on every change until Ctrl-C |
| `--no-build` | Generate the Xcode project but don't build it |
| `--ci` | Clean-copy resources (safe for CI and TestFlight) |
| `--strict` | Treat warnings as blocking (CI gate); auto-fixed ones don't count |
| `--baseline <file>` | With `--analyze`: fail only on issues an earlier `--analyze --json` report doesn't list |
| `--min-safari <ver>` | Minimum Safari version (default `15.4`) |
| `-o, --output <dir>` | Output directory (default `./<AppName>_Safari`). Re-running into it keeps your own files in the Xcode project, `ViaductNativeHooks.swift` included |
| `--uninstall <name>` | Remove an installed app and unregister it |
| `--doctor` | Check the Xcode toolchain and list paired devices |

`viaduct --help` prints all of them. The [guide](docs/guide.md#options) has the
full list, plus [installing on a Mac](docs/guide.md#installing-a-built-app),
[team signing](docs/guide.md#persisting-across-safari-restarts-team-signing) and
[installing on an iPhone or iPad](docs/guide.md#installing-on-an-iphone-or-ipad).

To check an extension's Safari compatibility on every pull request, use the
GitHub Action, `uses: Wodiom/Viaduct-CLI@v3` on a macOS runner. The wiki's
[GitHub Action](https://github.com/Wodiom/Viaduct-CLI/wiki/GitHub-Action) page
has an example workflow.

## Tested extensions

Dark Reader and TWP (Translate Web Pages) are verified working on the current
build. Claude in Chrome worked for a while and no longer does: its panel is now
a claude.ai page, which can't sign in from a Safari extension. Cloaked gets as
far as a real sign-in window, which is where testing stopped for want of an
account. Grammarly, LastPass, and several others were verified in an earlier
round and are due a re-check. The wiki keeps the full list, including what was
actually exercised in Safari and what is still untested:
[Tested Extensions][tested].

[tested]: https://github.com/Wodiom/Viaduct-CLI/wiki/Tested-Extensions

## Limitations

- Ad blockers built on blocking `webRequest`, full uBlock Origin among them,
  can't block network requests in Safari. Convert the `declarativeNetRequest`
  build instead, such as uBlock Origin Lite, which does block once converted.
- Sign-in through `chrome.identity` or a hardcoded `chrome-extension://` OAuth
  redirect can't complete, because the provider registered the Chrome identity.
- `storage.sync` maps to `storage.local`, so settings persist but don't sync
  across devices. `--icloud-sync` syncs them through iCloud, with a paid Apple
  Developer Program team.
- APIs with no Safari equivalent are stubbed so the extension loads, but the
  feature behind them doesn't work. The analyzer names each one.

Native messaging, `declarativeNetRequest` header rules and the rest are covered
in the [guide](docs/guide.md#limitations).

## Upgrading from 2.x

viaduct 3.0 converts for Safari only, and the package is now `@wodiom/viaduct`:

```
npm uninstall -g @magicelk235/viaduct
npm install -g @wodiom/viaduct
```

The Safari inputs, flags and output are the same as in 2.x. `--browser safari`
is still accepted. `--browser firefox` stops with a pointer to
[lavaduct](https://github.com/Wodiom/Lavaduct), which converts for Firefox on
macOS, Windows and Linux:

```
npm install -g @wodiom/lavaduct
```

## Feedback

Found a bug or an extension that won't convert?
[Open an issue](https://github.com/Wodiom/Viaduct-CLI/issues/new/choose). Fixes
are welcome as pull requests; see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

PolyForm Shield 1.0.0 — free to use and modify; you can't use it to build a
competing product. See [LICENSE](LICENSE).
