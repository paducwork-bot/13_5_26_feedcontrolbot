import * as Haptics from "expo-haptics";
import * as WebBrowser from "expo-web-browser";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  RUB_PRIVACY_URL,
  RUB_SUPPORT_URL,
  RUB_TERMS_URL,
} from "../config";
import {
  clearPendingOnlyDictSso,
  startOnlyDictSso,
  type LoginSuccessPayload,
} from "../onlydict-sso";

export type { LoginSuccessPayload };

interface LoginScreenProps {
  onLoginSuccess: (payload: LoginSuccessPayload) => void;
  externalBusy?: boolean;
  externalError?: string | null;
  onClearExternalError?: () => void;
}

export function LoginScreen({
  onLoginSuccess,
  externalBusy = false,
  externalError = null,
  onClearExternalError,
}: LoginScreenProps) {
  const [waitingForOnlyDict, setWaitingForOnlyDict] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const busy = waitingForOnlyDict || externalBusy;
  const error = externalError || localError;

  useEffect(() => {
    if (!waitingForOnlyDict) return;
    const sub = AppState.addEventListener("change", (nextState) => {
      if (nextState !== "active") return;
      if (resumeTimerRef.current) clearTimeout(resumeTimerRef.current);
      // Give the rub://auth/callback deep-link handler a short grace window to fire first;
      // if the user manually switched back without finishing in OnlyDict, unlock the button cleanly.
      resumeTimerRef.current = setTimeout(() => {
        setWaitingForOnlyDict(false);
      }, 1400);
    });
    return () => {
      sub.remove();
      if (resumeTimerRef.current) {
        clearTimeout(resumeTimerRef.current);
        resumeTimerRef.current = null;
      }
    };
  }, [waitingForOnlyDict]);

  const openExternal = async (url: string) => {
    try {
      await WebBrowser.openBrowserAsync(url, {
        presentationStyle: WebBrowser.WebBrowserPresentationStyle.AUTOMATIC,
        controlsColor: "#FE2C55",
      });
    } catch {
      setLocalError("Không thể mở trình duyệt lúc này.");
    }
  };

  const handleContinueWithOnlyDict = async () => {
    if (busy) return;
    setLocalError(null);
    onClearExternalError?.();
    setWaitingForOnlyDict(true);
    try {
      const outcome = await startOnlyDictSso();
      if (outcome.mode === "web") {
        setWaitingForOnlyDict(false);
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        onLoginSuccess(outcome.payload);
        return;
      }
      if (outcome.mode === "cancelled") {
        setWaitingForOnlyDict(false);
        return;
      }
      // outcome.mode === "app": OnlyDict app is now in foreground verifying;
      // App.tsx's Linking listener will receive rub://auth/callback and sign in automatically.
    } catch (err) {
      setWaitingForOnlyDict(false);
      setLocalError(
        err instanceof Error
          ? err.message
          : "Không thể kết nối với OnlyDict lúc này. Vui lòng thử lại.",
      );
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    }
  };

  const handleCancelWaiting = () => {
    if (resumeTimerRef.current) {
      clearTimeout(resumeTimerRef.current);
      resumeTimerRef.current = null;
    }
    setWaitingForOnlyDict(false);
    void clearPendingOnlyDictSso();
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.content}>
        <View style={styles.brandBlock}>
          <View style={styles.logoTile}>
            <Text style={styles.logoGlyph}>R</Text>
            <View style={styles.logoDot} />
          </View>
          <Text style={styles.title}>Rub by OnlyDict</Text>
          <Text style={styles.subtitle}>
            Lướt video ngoại ngữ có phụ đề 3 lớp, tra từ ngữ cảnh &amp; bài tập Cloze đồng bộ trực
            tiếp với tài khoản OnlyDict của bạn.
          </Text>
        </View>

        <View style={styles.actionBlock}>
          {error ? <Text style={styles.errorText}>{error}</Text> : null}

          <Pressable
            accessibilityRole="button"
            style={({ pressed }) => [
              styles.primaryBtn,
              pressed && styles.btnPressed,
              busy && styles.btnDisabled,
            ]}
            onPress={() => void handleContinueWithOnlyDict()}
            disabled={busy}
          >
            {busy ? (
              <View style={styles.busyRow}>
                <ActivityIndicator color="#FFFFFF" size="small" />
                <Text style={styles.primaryBtnText}>
                  {externalBusy ? "Đang đăng nhập vào Rub…" : "Đang mở OnlyDict để xác thực…"}
                </Text>
              </View>
            ) : (
              <Text style={styles.primaryBtnText}>Tiếp tục với OnlyDict</Text>
            )}
          </Pressable>

          {waitingForOnlyDict && !externalBusy ? (
            <Pressable
              accessibilityRole="button"
              style={styles.cancelBtn}
              onPress={handleCancelWaiting}
            >
              <Text style={styles.cancelBtnText}>Hủy</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={styles.legalRow}>
          <Pressable onPress={() => void openExternal(RUB_PRIVACY_URL)}>
            <Text style={styles.legalLink}>Quyền riêng tư</Text>
          </Pressable>
          <Text style={styles.legalDot}>·</Text>
          <Pressable onPress={() => void openExternal(RUB_TERMS_URL)}>
            <Text style={styles.legalLink}>Điều khoản</Text>
          </Pressable>
          <Text style={styles.legalDot}>·</Text>
          <Pressable onPress={() => void openExternal(RUB_SUPPORT_URL)}>
            <Text style={styles.legalLink}>Hỗ trợ</Text>
          </Pressable>
        </View>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: "#0F1012",
  },
  content: {
    flex: 1,
    justifyContent: "space-between",
    paddingHorizontal: 28,
    paddingTop: 72,
    paddingBottom: 28,
  },
  brandBlock: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  logoTile: {
    width: 78,
    height: 78,
    borderRadius: 22,
    backgroundColor: "#1B1D24",
    borderWidth: 1,
    borderColor: "rgba(254, 44, 85, 0.45)",
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 20,
  },
  logoGlyph: {
    fontSize: 38,
    fontWeight: "800",
    color: "#FFFFFF",
    letterSpacing: -1,
  },
  logoDot: {
    position: "absolute",
    right: 13,
    bottom: 13,
    width: 12,
    height: 12,
    borderRadius: 6,
    backgroundColor: "#FE2C55",
  },
  title: {
    fontSize: 28,
    fontWeight: "800",
    color: "#FFFFFF",
    marginBottom: 10,
    letterSpacing: -0.4,
  },
  subtitle: {
    fontSize: 14.5,
    lineHeight: 22,
    color: "#A1A7B3",
    textAlign: "center",
    maxWidth: 320,
  },
  actionBlock: {
    width: "100%",
    gap: 12,
    marginBottom: 18,
  },
  errorText: {
    color: "#FDA4AF",
    fontSize: 13.5,
    lineHeight: 20,
    textAlign: "center",
    paddingHorizontal: 6,
  },
  primaryBtn: {
    backgroundColor: "#FE2C55",
    borderRadius: 14,
    paddingVertical: 16,
    paddingHorizontal: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  busyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  primaryBtnText: {
    color: "#FFFFFF",
    fontSize: 16,
    fontWeight: "700",
  },
  btnPressed: {
    opacity: 0.86,
  },
  btnDisabled: {
    opacity: 0.72,
  },
  cancelBtn: {
    alignItems: "center",
    paddingVertical: 6,
  },
  cancelBtnText: {
    color: "#94A3B8",
    fontSize: 13.5,
    fontWeight: "600",
  },
  legalRow: {
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
    gap: 10,
  },
  legalLink: {
    color: "#94A3B8",
    fontSize: 12.5,
  },
  legalDot: {
    color: "#475569",
    fontSize: 12.5,
  },
});
