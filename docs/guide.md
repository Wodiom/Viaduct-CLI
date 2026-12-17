# Viaduct CLI guide

The full reference for the `viaduct` command: what a conversion changes, every
option, installing on a Mac, iPhone or iPad, and what Safari can't do. The short
version is in the [README](../README.md). The [documentation on
wodiom.com](https://wodiom.com/viaduct-cli/docs/) goes deeper still, down to the
commit behind each Safari workaround.

## What it does

### Input

Give it a `.zip`, a `.crx`, an `.xpi`, an unpacked extension directory, or a URL.
A Chrome Web Store link or a direct `.crx`/`.zip` download link is fetched for
you. The archive type comes from the file's magic bytes rather than its
extension, so a CRX someone renamed to `.zip` still works. Pass several inputs to
convert them in one run.

### Analysis

viaduct detects MV2 versus MV3 and reports what will break before it converts
anything. You get a readable `CONVERSION_REPORT.md`, and `--analyze --json`
prints the same findings as a machine-readable payload: issue counts,
`autoFixed`/`blocking` totals, a `convertible` verdict that uses the same gate as
a real conversion, the per-issue list, the permissions that were removed, and the
bundle id and name.

### Manifest rewrite

- Removes Chrome-only keys (`key`, `minimum_chrome_version`). `update_url`
  stays: Safari never fetches it, but some extensions read it back at runtime
  to find out whether they update themselves.
- Strips permissions Safari does not implement, such as `tabGroups`,
  `offscreen`, `sidePanel`, and `debugger`.
- Converts an MV3 service worker into a non-persistent background page, and
  forces `persistent: false` on MV2 backgrounds too, because Safari rejects a
  persistent MV3 background outright ("a manifest_version >= 3 must be
  non-persistent"). It also strips `background.type: "module"`, a known cause of
  popups that fail silently.
- Injects `browser_specific_settings.safari` with a minimum version (`15.4` by
  default, changed with `--min-safari`) and no maximum cap. An `18.*` cap hides
  the extension on Safari 18 and later, including Safari 26.
- Flags icons Safari cannot render (anything that is not PNG), `content_scripts`
  that use `world: "MAIN"` (Safari 18.4 and up only), and a missing App Store
  description.
- Flags hardcoded `chrome-extension://<id>/` URLs in JS, CSS, and HTML. Safari
  gives every install its own origin, so these need `chrome.runtime.getURL()`.
- Checks `commands` shortcuts. A chord with no primary modifier is dropped by
  Safari without a word, and ChromeOS-only modifiers like `Search` have no
  Safari equivalent.
- Checks `_locales` and `__MSG_*__` placeholders, so an unresolvable
  `name`/`description` reference does not ship as a literal placeholder string.
- Flags URL match patterns left behind in `permissions` under MV3, a common
  migration slip. Safari ignores them there; they belong in `host_permissions`.
- Validates the `version` string. A missing, non-numeric, or out-of-range version
  is rejected by Apple's `CFBundleShortVersionString` and fails the build.
- Clears `use_dynamic_url` on `web_accessible_resources`. Chrome rotates those
  URLs per session and Safari cannot serve such an entry at all, so
  `chrome.runtime.getURL()` hands back a URL that 404s. Anything loaded that way
  (a content script's injected CSS, an `<img>`, a `<link>`, an iframe `src`)
  fails without an error, which is a frequent reason an in-page panel toggles but
  never appears.

### Toolbar buttons Safari never clicks

Safari 26 does not dispatch `action.onClicked` to a converted background, and it
does not fire `commands.onCommand` either. A popup-less toolbar button that
toggles in-page UI, a sidebar or an overlay, is therefore dead on arrival.
viaduct has two ways to revive it and tries them in this order.

The first is an in-page hotkey, and it is preferred because it never involves a
popover. The toggle really happens inside the content script, in its
`runtime.onMessage` listener. The shim loads ahead of the bundle's content script
and captures those listeners; viaduct then reads, statically, the message the
`onClicked` handler sends to the tab (something like `{type:"TOGGLE_SHELL"}`) and
generates a content script that replays that message to the captured listeners
when you press a keyboard shortcut. The toggle happens with no toolbar popup and
no popover at all. The shortcut reuses a declared `commands` key when there is
one, since Safari cannot fire `onCommand` and that key is otherwise dead weight
(the inert command is removed), and falls back to `Ctrl+Shift+Y`. When this path
is wired the toolbar button is deliberately left inert, because giving it a popup
would flash Safari's popover on every click. It needs two things: a statically
determinable message, and an extension that has content scripts.

The second path is a synthetic popup, used only when the hotkey cannot be wired.
viaduct adds a tiny transparent `default_popup` that wakes the background on
click through `runtime.getBackgroundPage()`, which is the only call that wakes a
suspended Safari background (`runtime.sendMessage` does not), then replays the
captured `onClicked` listeners inside the background realm so their
`tabs.sendMessage` actually reaches the content script, deduped down to a single
toggle. This path carries a Safari limitation you will see: a toolbar popup
always draws a popover, so one flashes up on every click. The popup closes it
once the click is replayed, retrying because Safari ignores a `window.close()`
made while the popover is still opening.

### Runtime shim

The shim is injected into content scripts and into every extension HTML page:
popup, options, side panel. It:

- Routes `storage.sync` to `storage.local`, since Safari doesn't sync it
  between devices. With `--icloud-sync` it syncs through iCloud instead.
- Stubs `sidePanel`, `identity`, `notifications`, `tabGroups`, `debugger`, and
  `offscreen` so evaluating a module does not throw and leave you a blank page.
  The `sidePanel` fallback opens whichever panel page the extension actually
  configured, from the manifest's `side_panel.default_path` or a
  `setOptions({path})` call, instead of guessing at a filename.
- Completes `chrome.i18n` by backfilling `detectLanguage`, `getUILanguage`, and
  `getAcceptLanguages` without clobbering Safari's native `getMessage`, so code
  calling the missing `detectLanguage` degrades to `und` rather than throwing.
- Makes keyboard-shortcut management work without `chrome://extensions/shortcuts`,
  which Safari does not have. `chrome.commands.getAll()` is rebuilt from the
  manifest so an extension's own shortcut UI has something to show, and a
  navigation to `chrome://extensions/shortcuts` or `chrome://settings` is
  swallowed instead of opening a dead tab. Shortcuts themselves are edited in
  Safari, under Settings, Extensions. The analyzer warns when the source
  hardcodes one of those links.

### Staging, packaging, install

- Side-panel pages wired up as the action popup get sized automatically, so the
  popup is not a tiny collapsed window.
- Staging copies a clean tree and drops dev cruft (`*.map`, `*.ts`, `README`,
  lockfiles, store metadata) while keeping any file the manifest declares as a
  runtime asset. A web-accessible `LICENSE.txt` or a deliberately served `.map`
  will not go missing and 404 in Safari.
- The extension is packaged into an Xcode project, bundle identifiers are
  patched, and the app is optionally built ad-hoc or team-signed.
- The bundle identifier is verified on the compiled `.appex` rather than on the
  project files, so the wrong extension never gets registered with Safari.
- With `--install` the built host app is moved into `~/Applications`, with no
  copy left behind, and registered with Safari. When it is team-signed it
  survives Safari restarts.
- With `--platforms ios --install` the iOS app is built for a real device,
  signed with your Apple team, and installed on a paired iPhone or iPad over USB
  or Wi-Fi. `--ipa` writes it to an `.ipa` file instead.

## Usage

Convert straight from a Chrome Web Store link and let viaduct download the CRX:

```
viaduct "https://chromewebstore.google.com/detail/ublock-origin/cjpalhdlnbpafiamejdnhcphjbkeiagm"
```

A direct `.crx` or `.zip` URL works the same way:

```
viaduct "https://example.com/my-extension.crx"
```

Analyze an extension and report the issues without converting it:

```
viaduct ./my-extension.zip --analyze
```

Issues are tagged so you can tell what needs your attention from what the
converter already dealt with. `[auto-fixed]` means the manifest rewrite resolves
it and there is nothing for you to do. `[shimmed]` means Safari rejects the API
or permission but the injected shim emulates it, so the feature still works, and
you only need a real migration if the shim's documented limitation matters to
you. The summary line and the `--analyze --json` payload both carry `autoFixed`
and `shimmed` counts, which are disjoint, so CI can see how much the converter
absorbed.

Stage for Safari 18's "Add Temporary Extension", which skips Xcode entirely and
is the fastest way to iterate:

```
viaduct ./my-extension.zip --temp-load
```

Then, in Safari: under Settings, Advanced, turn on "Show features for web
developers"; under Settings, Developer, turn on "Allow Unsigned Extensions",
then click "Add Temporary Extension…" on the same tab and pick the staged
folder. Temporary extensions have to be re-added every time Safari restarts.

Generate an Xcode project without building it:

```
viaduct ./my-extension.zip --no-build
```

Full conversion with an ad-hoc build, using a clean copy that is safe for CI and
TestFlight:

```
viaduct ./my-extension.zip --ci
```

Without `--ci`, the Xcode project references the staged files in place. Xcode
still copies them into the app when it builds, so an edit shows up only after a
rebuild; `--watch` restages and rebuilds for you. Use `--ci` to clean-copy the
files into the project.

Convert several extensions in one go:

```
viaduct ./one.zip ./two.crx ./unpacked-dir
```

Batch runs give each extension its own default `./<App>_Safari` output, so
`--output`, `--report`, `--app-name`, `--bundle-id`, and `--json` are
single-extension flags and are rejected here.

## Options

```
-o, --output <dir>        Output directory (default: ./<AppName>_Safari)
    --bundle-id <id>      Reverse-DNS bundle id (default: com.viaduct.<app>)
    --app-name <name>     Host app name (default: extension name)
    --min-safari <ver>    Safari strict_min_version (default: 15.4; use 18.4 for world:MAIN)
    --platforms <p>       all | macos | ios            (default: macos)
    --browser safari      Accepted so viaduct 2 command lines keep working. Firefox
                          conversion moved to lavaduct (npm install -g @wodiom/lavaduct).
    --ci                  Clean-copy resources into the project (CI/TestFlight-safe).
                          Default references the staged files in place; the app still
                          needs a rebuild to pick up an edit (--watch does both).
    --temp-load           Stage only, for Safari 18 "Add Temporary Extension…" (no Xcode)
    --watch               With an extension directory: convert, then keep watching it and
                          re-run on every change (restage only with --temp-load or for a
                          content edit under --no-build; rebuild/reinstall for a build).
                          Ctrl-C to stop
    --zip                 Also emit a distributable .zip of the staged extension
    --clean               Wipe the output directory before staging (drop stale leftovers).
                          Your files in the Xcode project are kept, as on any re-run
    --no-build            Generate the Xcode project but do not run xcodebuild
    --open-xcode          Open the generated .xcodeproj in Xcode when done
    --install             Install the built app to ~/Applications + register it with Safari
                          With --platforms ios: build for a device, team-sign it and install
                          it on a connected iPhone or iPad instead (see --device)
    --verify              After --install, check Safari registered/enabled the extension
                          (with --platforms ios: check the app is on the device)
    --device <name|UDID>  With --platforms ios: the iPhone or iPad to install on. Default:
                          the one paired device that is connected and unlocked; none or
                          several fails and lists them (--doctor lists them too)
    --ipa <file.ipa>      With --platforms ios: write a team-signed .ipa instead of
                          installing. --device also registers that device with the team.
    --unsigned            With --ipa: build without signing, for an .ipa you sign yourself.
                          No iPhone or iPad installs it as is.
    --archive             Build a release archive for each --platforms target instead of
                          the dev build: <output>/<AppName>-macOS.xcarchive (and -iOS).
                          Needs a team (detected when --team is omitted). Carries the
                          manifest's version, and copies resources as --ci does.
                          Open it in Xcode → Window → Organizer to distribute it.
    --export <method>     Archive, then export it for distribution: app-store |
                          testflight | developer-id | development. Writes
                          <output>/<AppName>-<platform>-<method>/ (.pkg, .ipa or .app).
                          testflight: internal testers only. developer-id: macOS only,
                          and still needs notarizing before you share it.
    --upload              With --export app-store or testflight: upload the build to App
                          Store Connect with the Apple account signed in to Xcode
    --build-number <n>    With --archive: the build number, 1 to 3 dotted numbers. App
                          Store Connect needs it higher for every upload of a version.
                          Default: the current Unix time
    --app-category <c>    With --archive: the Mac app's category, e.g. utilities or
                          public.app-category.developer-tools (default: productivity)
    --install-dir <dir>   Install target directory (default: ~/Applications)
    --no-safari-restart   With --install, don't quit/relaunch Safari or set the unsigned toggle
    --background-launch   With --install, launch the host app hidden: the extension still
                          registers, but no window opens over whatever is on screen
    --team <id>           Sign with an Apple Developer Team ID. Real signing keeps the
                          extension enabled across Safari quits, with no unsigned toggle.
                          Use --team auto (or plain --install) to auto-detect the team
                          from Xcode's accounts or your signing certificates (the
                          provisioning profiles on disk pick between them); when
                          nothing usable is found the run warns and falls back to
                          ad-hoc. The signature is checked against the built app, so a
                          team that did reach xcodebuild but came out ad-hoc fails.
                          The one exception: an auto-detected team that cannot sign is
                          rebuilt ad-hoc rather than failing the run. Omit for ad-hoc
                          signing. Free personal teams expire after about 7 days.
                          With --platforms ios a team is required (an iPhone or iPad won't
                          install an ad-hoc app), so nothing falls back to ad-hoc.
    --no-shim             Do not generate/inject the compatibility shim
    --no-oauth-bridge     Do not wire the Safari OAuth/externally_connectable bridge
    --keep-module         Keep background.type:"module" (default strips it)
    --panel-query <q>     Override the query the side-panel page gets when Safari opens
                          it as a popover. By default viaduct derives it from the
                          bundle: the query the extension itself uses to open that page
                          as a standalone window (mode=window), since a popover is one.
                          Pass "" to open the page bare. A page the extension opened
                          with a query of its own is left untouched.
    --page-script <file>  Load <file> in every HTML page the extension ships (popup,
                          side panel, options), after the shim and before the page's
                          own scripts. For a fix only one extension needs, kept out of
                          viaduct itself. Without the flag, a file named after the
                          extension's Chrome id in ~/.viaduct/page-scripts/ is loaded
                          (e.g. fcoeoabgfenejglbffodgkkbkcdhcgfn.js for Claude).
    --icloud-sync         Sync chrome.storage.sync across the user's Macs, iPhones and
                          iPads through iCloud key-value storage, instead of keeping it
                          on this device. Needs a team-signed build from a paid Apple
                          Developer Program team (--team <id|auto>, or --install); free
                          personal teams can't use iCloud. Changes made on another
                          device arrive when the extension's background next checks
                          (on start, then every minute), not instantly.
    --debug               Emit the shim with debug tracing enabled. Traces persist to a
                          bounded ring buffer (last 2000 entries, batched writes) in
                          storage.local under __viaduct_debug_log__ — read it live from
                          any extension console or afterwards with --logs. Dev builds
                          only; never ship a --debug conversion.
    --test                After the build, run the extension in a hidden Safari Technology
                          Preview: open each --test-url in a background tab and report
                          whether the background started, which content scripts injected
                          on each page, and the uncaught errors and console.error calls
                          from extension contexts. Exits 1 when anything failed. Builds
                          with --debug under bundle id com.viaduct.test.<app> (unless
                          --bundle-id), team-signed, and unregisters it afterwards.
                          Never quits or focuses Safari, but Safari sees the test build
                          register: close Safari's Settings → Extensions first (Safari 27.3
                          can crash there). STP must not be running.
    --test-url <url>      With --test, a page to open (repeatable; default https://example.com/)
    --force               Convert despite blocking errors
    --strict              Treat warnings as blocking too (CI gate). With --analyze,
                          exit 1 if any warning or error that isn't auto-fixed remains.
    --analyze             Analyze and report only (also previews the manifest rewrites)
    --json                With --analyze, print a machine-readable JSON report.
                          With --devices, print the device list as JSON.
                          With --test, print the test result as JSON (stdout holds only it)
    --report <file>       With --analyze, also write the report to <file> (.json if --json, else Markdown)
    --baseline <file>     With --analyze, compare against an earlier --analyze --json report and
                          gate only on issues it doesn't list (matched by category, message
                          and file, so moved lines still match). Issues are marked new/baseline.
    --config <file>       Load defaults from <file> (default: ./viaduct.config.json if present).
                          JSON keyed by long-flag name; CLI flags override it.
    --doctor              Verify xcrun/packager/xcodebuild availability; list paired
                          iPhones and iPads for --platforms ios --install
    --devices             List paired iPhones and iPads: connection, lock state and
                          Developer Mode. Add --json for a machine-readable list
    --result <file>       With --platforms ios --install, write how the install went
                          to <file> as JSON: version, team, profile expiry, or the
                          kind of failure
    --list                List Safari Web Extensions registered with pluginkit
    --uninstall <name>    Remove the installed <name>.app + unregister it (use with --install-dir)
    --logs <name>         Dump the persisted debug log of an installed --debug build.
                          <name> matches the app name or bundle id; reads Safari's
                          on-disk extension storage, so Safari can stay open.
-q, --quiet               Suppress progress messages (warnings/errors still print)
-v, --verbose             Verbose output
-h, --help                Show this help
    --version             Print the viaduct version and exit

```

## Installing a built app

Easiest is to let the tool do it. It moves the built app into `~/Applications`,
leaving no duplicate behind, registers it with LaunchServices, and launches it
once so Safari picks up the extension:

```
viaduct ./my-extension.zip --install
```

Then enable the extension in Safari, under Settings, Extensions.

To remove an app you installed earlier, which unregisters it from LaunchServices
and deletes it from the install directory:

```
viaduct --uninstall <AppName>                       # ~/Applications
viaduct --uninstall <AppName> --install-dir <dir>   # custom directory
```

### Persisting across Safari restarts (team signing)

How long the extension sticks around depends on how it was signed.

Ad-hoc, with no `--team`, means Safari only loads it while "Allow Unsigned
Extensions" is on in the Develop menu, and that setting resets every time Safari
restarts. With `--install` the tool flips the toggle and bounces Safari for you;
pass `--no-safari-restart` if you would rather it did not.

Team-signed, with `--team`, uses a real Apple Developer certificate. Safari loads
the extension without the unsigned toggle and it survives quitting Safari.

`--team auto`, which is also what plain `--install` does, finds your Team ID in
Xcode so you never have to know or type it:

```
viaduct ./my-extension.zip --install            # auto-detects the team
viaduct ./my-extension.zip --install --team auto # same, explicit
viaduct ./my-extension.zip --install --team V8K8L3ZSD5  # exact id
```

Auto-detection reads the team Xcode cached (`IDEProvisioningTeamByIdentifier` or
`IDEProvisioningTeams`, in both the `com.apple.dt.Xcode` and
`com.apple.dt.xcodebuild` domains) plus the codesigning identities in your
keychain, then uses the provisioning profiles on disk to choose between them,
newest first, so when there are several the team you provisioned for most
recently wins. Each source covers a few layouts, because which preference key
gets written, where profiles live, and what your certificate is called all vary
with the Xcode version. A team id that appears *only* in a profile is ignored:
profiles outlive the account that installed them, and handing xcodebuild a team
you have no account for fails every build. The team id is all the build needs,
since xcodebuild runs with `-allowProvisioningUpdates` and Xcode mints the
development certificate itself. If nothing usable turns up, the run tells you and
falls back to ad-hoc signing.

Signing is not taken on trust. When a team does reach xcodebuild, the signature
is read back off the built app and checked, so a build that quietly came out
ad-hoc fails instead of handing you an extension that vanishes the next time
Safari quits. An ad-hoc fallback that was announced up front is a warning rather
than a failure, since you asked for "a team if there is one" and there wasn't
one. If an auto-detected team turns out not to be able to sign, an expired
certificate for instance, the build is retried ad-hoc so the conversion still
finishes. A team you named yourself with `--team <id>` fails instead, because
that was a deliberate request.

A free personal Apple team works, but its provisioning profile expires roughly
every 7 days, so re-run the command to re-sign. A paid Developer Program account
lasts about a year.

If you would rather install by hand, copy the app path the run prints:

```
cp -R "<AppName>_Safari/<AppName>.app" ~/Applications/
open "~/Applications/<AppName>.app"
```

## Installing on an iPhone or iPad

With `--platforms ios`, `--install` builds the iOS app for a real device, signs
it with your Apple team, and installs it with `devicectl` on a paired iPhone or
iPad, over USB or Wi-Fi:

```
viaduct ./my-extension.zip --platforms ios --install
viaduct ./my-extension.zip --platforms ios --install --device "My iPhone"
```

Without `--device`, the run uses the one paired device that is connected and
unlocked. When there is none, or more than one, it stops before building and
lists the devices it found with what is wrong with each. `--device` takes the
device's name or its UDID, and `viaduct --doctor` lists both. The device has to
be paired with this Mac (connect it by USB once and trust the Mac), have
Developer Mode on (Settings, Privacy & Security), and be unlocked when the run
starts.

An iPhone only installs an app signed by a team whose provisioning profile lists
it, so the iOS build never falls back to ad-hoc. The team comes from `--team`, or
is detected the same way as for macOS. If no team on this Mac can sign, the run
stops before building: sign in to Xcode under Settings, Accounts, and run it
again. A free personal team works, but its profile expires after about 7 days and
the app stops opening; re-run the command to re-sign it.

Once it is installed, turn the extension on in Settings, Apps, Safari,
Extensions on the device. `--verify` asks the device whether the app is really
there before printing that step.

`--platforms all --install` still builds and installs the macOS app. The device
install needs `--platforms ios`.

`viaduct --devices` lists the paired devices and whether each is connected, locked
and has Developer Mode on. With `--json` it prints them as JSON, for scripts:

```
viaduct --devices --json
```

For a script that installs and then needs to know how it went, `--result
<file>` writes one JSON object when the run ends. On success it holds the
extension version, the team, whether the team is free or paid, and when the
profile expires (`profileExpires`), so the script knows when to re-sign. On
failure it holds an `errorKind` (`locked`, `unreachable`, `developerModeOff`,
`appLimit`, `signing`, `build` or `other`) and a one-line `error`.

To get an `.ipa` file instead of installing:

```
viaduct ./my-extension.zip --platforms ios --ipa ~/Desktop/MyExtension.ipa
viaduct ./my-extension.zip --platforms ios --ipa MyExtension.ipa --unsigned
```

The first is development-signed and installs on the devices in your team's
profile, from Finder or Apple Configurator. `--unsigned` skips signing, for an
`.ipa` you sign with your own tooling; no device installs it as it is.

## Limitations

- **Ad and content blockers built on blocking `webRequest`, full uBlock Origin
  among them, cannot block network requests in Safari.** WebKit decides each
  request before extension JavaScript runs and ignores the blocking return
  value. No shim can change that, because the decision happens below JS. The
  extension still installs and its cosmetic and element-hiding features still
  run, and viaduct reports this class of extension as an `error`. For real ad and
  tracker blocking on Safari, convert the extension's `declarativeNetRequest`
  build instead, for example **uBlock Origin Lite** (uBOL). Safari honors DNR
  rulesets, so uBOL blocks for real once converted.
- APIs with no Safari equivalent are stubbed so the extension loads, but the
  feature behind them does not work. The analyzer reports each one with a
  suggested remediation.
- Extensions that authenticate with `chrome.identity` or a hardcoded
  `chrome-extension://` OAuth redirect cannot complete login. The OAuth client is
  registered on the provider's server against the original Chrome extension
  identity and scheme, which Safari cannot reproduce. Fixing it needs the
  provider to register a Safari redirect or a hosted HTTPS callback flow, and it
  is not something conversion alone can do.
- `storage.sync` is mapped to `storage.local`. Data persists, but it does not
  sync across devices unless you convert with `--icloud-sync`, which needs a
  team-signed build from a paid Apple Developer Program team.
- Native messaging (`connectNative` and `sendNativeMessage`) has no Chrome-style
  host manifest or host binary in Safari; messages route to the containing macOS
  app instead. The analyzer flags it. Write the native side in
  `ViaductNativeHooks.swift`, next to the generated `SafariWebExtensionHandler.swift`.
  viaduct creates the hooks file once and never overwrites it. The handler is
  regenerated on every run, so code written in it is lost on the next
  conversion.
- `declarativeNetRequest` `modifyHeaders` rules are dropped, from static rulesets
  and from dynamic `updateSessionRules`/`updateDynamicRules` calls alike. Safari
  accepts such a rule and then never applies it (verified against a live server,
  with a `block` rule in the same call blocking correctly), and one header name off
  WebKit's allowlist makes the whole update throw and takes the working rules with
  it. The shim still applies request-header rules to the extension's own
  `fetch` and XHR calls, whether they come from a static ruleset or a runtime
  update. Rules aimed at web pages do nothing: spoofing `user-agent`/`referer`
  for a site, stripping its `Cookie`, a CORS bypass or a response-header rewrite
  all need a native-messaging proxy instead.
  The tool also warns when static rulesets use `regexFilter`, since Safari
  supports only a limited regex subset and silently drops rules it cannot
  compile, and when the number of enabled rules exceeds what Safari honors, since
  the overflow is ignored.

## Releasing

Viaduct.app installs the npm `latest` tag and never downgrades, so a bad
`latest` can only be fixed by publishing a newer version. Every release goes to
`next` first and is promoted to `latest` once it has converted in the app.

1. Bump `version` in `package.json`: patch for a fix, minor for a new option,
   major for anything that changes the output Viaduct.app reads.
2. Run `npm run typecheck` and `npm test`, commit and push the bump, then tag
   `v<version>` and create the GitHub release as a pre-release. The publish
   workflow sends a pre-release to the `next` dist-tag.

   ```sh
   npm run typecheck && npm test
   git commit -am "<version>" && git push
   git tag v<version> && git push origin v<version>
   gh release create v<version> --title v<version> --notes-file notes.md --prerelease
   ```

3. Install `next` into Viaduct.app and convert one extension in the app.
4. Promote it:

   ```sh
   npm dist-tag add @wodiom/viaduct@<version> latest
   gh release edit v<version> --prerelease=false --latest
   git tag -f v3 v<version> && git push -f origin v3
   ```

   The last line moves the major-version tag that the GitHub Action is pinned
   to (`uses: Wodiom/Viaduct-CLI@v3`), so workflows pick up the release. Move it
   only on promotion, never for a pre-release. After a major bump, create the
   new `v<major>` tag the same way.

