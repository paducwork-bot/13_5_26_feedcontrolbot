# Rub Mobile (`com.onlydict.rub`)

Expo / React Native iOS companion app for `https://rub.onlydict.com` in the OnlyDict (`https://onlydict.com`) ecosystem, built following SoftwareFactory's `standards/ios-app-store-release.md`.

## Auth Flow (1-Button OnlyDict App-to-App PKCE SSO)

- Uses `expo-crypto` + `expo-secure-store` + `expo-linking` + `expo-web-browser` to run PKCE S256 handoff:
  - When `com.onlydict.mobile` (`onlydict://`) is installed (`LSApplicationQueriesSchemes: ["onlydict"]`), tapping **"Tiếp tục với OnlyDict"** opens `onlydict://auth/rub?state=...&challenge=...`, verifies the active OnlyDict session automatically, and redirects back to `rub://auth/callback?code=...&state=...`.
  - When OnlyDict is not installed, falls back automatically to `ASWebAuthenticationSession` at `https://onlydict.com/mobile/connect?client=rub&state=...&challenge=...` (Sign in with Apple / Google / Email).
  - Exchanges `{ code, verifier }` via `POST https://rub.onlydict.com/api/auth/onlydict-exchange` for a one-time `mobileTicket` redeemed inside `WKWebView` (`/api/auth/mobile-redeem`).

## Video cache and switching apps

The local Expo module in `modules/rub-media-cache` requires a native iOS build. Release the updated Rub server and web bundle before enabling the new app. Older shells and custom API hosts keep web playback. The bridge only operates on the app-bound `https://rub.onlydict.com/` feed.

- While visible, Rub prepares a list of missing media for the current clip and up to five short previews. On backgrounding, iOS can finish up to 12 active segments or ranges plus one per preview through a background `URLSession`. The session allows two connections per host and avoids Low Data Mode networks. iOS controls scheduling. Force quitting cancels background work.
- Native code reads the secure HttpOnly credentials from WebKit. Background media requests carry `X-Rub-Background: 1` so only the foreground can refresh the OnlyDict session. Swift validates versioned requests, limits each HLS segment to 4 MiB and each MP4 range to 1 MiB, and stages up to 32 MiB in Caches. On return, validated media enters the same service worker cache used for playback.
- The disk LRU targets at most 960 MiB, subject to browser quota and Save-Data. It favors the current clip, the next preview and up to ten recent clips. WebKit can evict cached data. The app saves the current position every two seconds and on hide. Restoring after a page reload needs authentication and catalog access. Signing out clears queued work, temporary files, playback history and the media cache.

Run the standalone request and response checks from `app/rub-mobile` on macOS.

```bash
swiftc modules/rub-media-cache/ios/MediaTransfer.swift tests/MediaTransferTests.swift -o "$TMPDIR/rub-transfer-tests"
"$TMPDIR/rub-transfer-tests"
```

## Commands (WD_BLACK environment required)

Default TestFlight releases run locally on the Mac mini via `eas build --local` (using EAS remote signing credentials, consuming zero EAS Cloud build quota) followed by `eas submit`, keeping build working directories on `WD_BLACK` and removing the temporary `.ipa` after a successful upload. One-time Mac prerequisites: Xcode, `cocoapods`, `fastlane`, and Apple WWDR G3/G6 intermediate certificates in `login.keychain-db`.

```bash
source /Volumes/WD_BLACK/System/Scripts/wd_black_env.sh
cd app/rub-mobile
npm install
npm run typecheck
npm test
npm run build
npm run eas:ios            # default: local EAS build + TestFlight submit (auto-deletes .ipa on success)
# Optional fallback (consumes monthly EAS Cloud iOS build quota):
# npm run eas:ios:cloud
```
