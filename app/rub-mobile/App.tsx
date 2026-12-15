import * as Haptics from "expo-haptics";
import * as Linking from "expo-linking";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import {
  clearMobileSession,
  loadSavedSession,
  saveMobileSession,
} from "./src/auth-storage";
import { LoginScreen, type LoginSuccessPayload } from "./src/components/LoginScreen";
import { RubWebShell } from "./src/components/RubWebShell";
import {
  buildMobilePkceRedeemSource,
  buildMobileRedeemUrl,
  parseRubAuthCallbackUrl,
  RUB_BASE_URL,
  type RubWebViewSource,
} from "./src/config";
import { completeOnlyDictSsoCallback } from "./src/onlydict-sso";

type AppScreenState =
  | { phase: "booting" }
  | { phase: "login" }
  | { phase: "app"; webSource: RubWebViewSource; sessionKey: number };

export default function App() {
  const [screen, setScreen] = useState<AppScreenState>({ phase: "booting" });
  const [ssoCompleting, setSsoCompleting] = useState(false);
  const [ssoError, setSsoError] = useState<string | null>(null);
  const lastRedeemedKeyRef = useRef<string | null>(null);

  const handleLoginSuccess = useCallback((payload: LoginSuccessPayload) => {
    const dedupeKey = payload.kind === "ticket" ? `t:${payload.mobileTicket}` : `c:${payload.code}`;
    if (lastRedeemedKeyRef.current === dedupeKey) return;
    lastRedeemedKeyRef.current = dedupeKey;
    setSsoError(null);
    setSsoCompleting(false);
    void saveMobileSession({
      userId: payload.userId,
      displayName: payload.displayName,
      authMethod: payload.authMethod,
      signedInAt: new Date().toISOString(),
    });
    const webSource: RubWebViewSource =
      payload.kind === "ticket"
        ? { uri: buildMobileRedeemUrl(payload.mobileTicket) }
        : buildMobilePkceRedeemSource(payload.code, payload.verifier);
    setScreen({
      phase: "app",
      webSource,
      sessionKey: Date.now(),
    });
  }, []);

  const handleAuthCallbackUrl = useCallback(
    async (rawUrl: string): Promise<boolean> => {
      const parsed = parseRubAuthCallbackUrl(rawUrl);
      if (!parsed) return false;
      if (parsed.kind === "cancelled") {
        await completeOnlyDictSsoCallback(rawUrl).catch(() => null);
        setSsoCompleting(false);
        setScreen((prev) => (prev.phase === "booting" ? { phase: "login" } : prev));
        return true;
      }
      setSsoCompleting(true);
      setSsoError(null);
      try {
        const payload = await completeOnlyDictSsoCallback(rawUrl);
        if (payload) {
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          handleLoginSuccess(payload);
        } else {
          setSsoCompleting(false);
          setScreen((prev) => (prev.phase === "booting" ? { phase: "login" } : prev));
        }
      } catch (err) {
        setSsoCompleting(false);
        setSsoError(
          err instanceof Error
            ? err.message
            : "Không thể hoàn tất đăng nhập từ OnlyDict. Vui lòng thử lại.",
        );
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        setScreen({ phase: "login" });
      }
      return true;
    },
    [handleLoginSuccess],
  );

  useEffect(() => {
    let active = true;

    void (async () => {
      const initialUrl = await Linking.getInitialURL().catch(() => null);
      if (!active) return;
      if (initialUrl && parseRubAuthCallbackUrl(initialUrl)) {
        await handleAuthCallbackUrl(initialUrl);
        return;
      }
      const saved = await loadSavedSession();
      if (!active) return;
      if (saved) {
        setScreen({ phase: "app", webSource: { uri: `${RUB_BASE_URL}/` }, sessionKey: 1 });
      } else {
        setScreen({ phase: "login" });
      }
    })();

    const sub = Linking.addEventListener("url", (event) => {
      if (!active || !event.url) return;
      void handleAuthCallbackUrl(event.url);
    });

    return () => {
      active = false;
      sub.remove();
    };
  }, [handleAuthCallbackUrl]);

  const handleSignedOut = () => {
    void clearMobileSession();
    setSsoCompleting(false);
    setScreen({ phase: "login" });
  };

  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      {screen.phase === "booting" ? (
        <View style={styles.bootScreen}>
          <ActivityIndicator size="large" color="#FE2C55" />
        </View>
      ) : screen.phase === "login" ? (
        <LoginScreen
          onLoginSuccess={handleLoginSuccess}
          externalBusy={ssoCompleting}
          externalError={ssoError}
          onClearExternalError={() => setSsoError(null)}
        />
      ) : (
        <RubWebShell
          key={screen.sessionKey}
          initialSource={screen.webSource}
          onSignedOut={handleSignedOut}
        />
      )}
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  bootScreen: {
    flex: 1,
    backgroundColor: "#0F1012",
    alignItems: "center",
    justifyContent: "center",
  },
});
