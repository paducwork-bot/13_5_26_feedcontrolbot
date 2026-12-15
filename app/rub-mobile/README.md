# Rub Mobile (`com.onlydict.rub`)

Expo / React Native iOS companion app for `https://rub.onlydict.com` in the OnlyDict (`https://onlydict.com`) ecosystem, built following SoftwareFactory's `standards/ios-app-store-release.md`.

## Auth Flow (1-Button OnlyDict App-to-App PKCE SSO)

- Uses `expo-crypto` + `expo-secure-store` + `expo-linking` + `expo-web-browser` to run PKCE S256 handoff:
  - When `com.onlydict.mobile` (`onlydict://`) is installed (`LSApplicationQueriesSchemes: ["onlydict"]`), tapping **"Tiếp tục với OnlyDict"** opens `onlydict://auth/rub?state=...&challenge=...`, verifies the active OnlyDict session automatically, and redirects back to `rub://auth/callback?code=...&state=...`.
  - When OnlyDict is not installed, falls back automatically to `ASWebAuthenticationSession` at `https://onlydict.com/mobile/connect?client=rub&state=...&challenge=...` (Sign in with Apple / Google / Email).
  - Exchanges `{ code, verifier }` via `POST https://rub.onlydict.com/api/auth/onlydict-exchange` for a one-time `mobileTicket` redeemed inside `WKWebView` (`/api/auth/mobile-redeem`).

## Commands (WD_BLACK environment required)

```bash
source /Volumes/WD_BLACK/System/Scripts/wd_black_env.sh
cd app/rub-mobile
npm install
npm run typecheck
npm test
npm run build
eas build --platform ios --profile production --auto-submit
```
