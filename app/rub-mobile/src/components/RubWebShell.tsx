import * as Haptics from "expo-haptics";
import * as WebBrowser from "expo-web-browser";
import { useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  Share,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  WebView,
  type WebViewMessageEvent,
  type WebViewNavigation,
} from "react-native-webview";
import { isInternalRubWebViewUrl, type RubWebViewSource } from "../config";

interface RubWebShellProps {
  initialSource: RubWebViewSource;
  onSignedOut: () => void;
}

const INJECTED_BOOTSTRAP_JS = `
  window.__RUB_MOBILE_APP__ = true;
  true;
`;

export function RubWebShell({ initialSource, onSignedOut }: RubWebShellProps) {
  const webViewRef = useRef<WebView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const handleShouldStartLoad = (request: WebViewNavigation): boolean => {
    const url = request.url ?? "";
    if (isInternalRubWebViewUrl(url)) {
      return true;
    }
    if (url.startsWith("http://") || url.startsWith("https://")) {
      void WebBrowser.openBrowserAsync(url, {
        presentationStyle: WebBrowser.WebBrowserPresentationStyle.AUTOMATIC,
        controlsColor: "#FE2C55",
      });
    }
    return false;
  };

  const handleMessage = (event: WebViewMessageEvent) => {
    try {
      const msg = JSON.parse(event.nativeEvent.data) as {
        type?: string;
        style?: string;
        url?: string;
        title?: string;
      };
      if (msg.type === "rub:logout") {
        onSignedOut();
        return;
      }
      if (msg.type === "rub:haptic") {
        if (msg.style === "success") {
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        } else if (msg.style === "medium") {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        } else {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        }
        return;
      }
      if (msg.type === "rub:share" && (msg.url || msg.title)) {
        void Share.share({
          message: msg.title ? `${msg.title}${msg.url ? `\n${msg.url}` : ""}` : msg.url ?? "",
          url: msg.url,
        });
      }
    } catch {
      // Ignore malformed bridge messages
    }
  };

  if (loadError) {
    return (
      <SafeAreaView style={styles.errorContainer}>
        <View style={styles.errorCard}>
          <Text style={styles.errorTitle}>Không thể tải Rub</Text>
          <Text style={styles.errorDesc}>{loadError}</Text>
          <Pressable
            style={styles.retryBtn}
            onPress={() => {
              setLoadError(null);
              setLoading(true);
              webViewRef.current?.reload();
            }}
          >
            <Text style={styles.retryBtnText}>Thử kết nối lại</Text>
          </Pressable>
          <Pressable style={styles.signOutBtn} onPress={onSignedOut}>
            <Text style={styles.signOutBtnText}>Quay lại màn hình đăng nhập</Text>
          </Pressable>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <View style={styles.root}>
      <WebView
        ref={webViewRef}
        source={initialSource}
        style={styles.webView}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction={false}
        allowsPictureInPictureMediaPlayback
        allowsBackForwardNavigationGestures
        sharedCookiesEnabled
        bounces={false}
        contentInsetAdjustmentBehavior="never"
        injectedJavaScriptBeforeContentLoaded={INJECTED_BOOTSTRAP_JS}
        onShouldStartLoadWithRequest={handleShouldStartLoad}
        onMessage={handleMessage}
        onLoadEnd={() => setLoading(false)}
        onError={(syntheticEvent) => {
          setLoading(false);
          setLoadError(
            syntheticEvent.nativeEvent.description ||
              "Không thể kết nối tới https://rub.onlydict.com. Vui lòng kiểm tra mạng.",
          );
        }}
        onHttpError={(syntheticEvent) => {
          if (syntheticEvent.nativeEvent.statusCode >= 500) {
            setLoading(false);
            setLoadError(
              `Máy chủ Rub tạm thời phản hồi lỗi HTTP ${syntheticEvent.nativeEvent.statusCode}.`,
            );
          }
        }}
      />
      {loading ? (
        <View style={styles.loadingOverlay} pointerEvents="none">
          <ActivityIndicator size="large" color="#FE2C55" />
          <Text style={styles.loadingText}>Đang tải kho video Rub…</Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#0F1012",
  },
  webView: {
    flex: 1,
    backgroundColor: "#0F1012",
  },
  loadingOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "#0F1012",
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
  },
  loadingText: {
    color: "#A1A7B3",
    fontSize: 14,
  },
  errorContainer: {
    flex: 1,
    backgroundColor: "#0F1012",
    justifyContent: "center",
    paddingHorizontal: 24,
  },
  errorCard: {
    backgroundColor: "#17191E",
    borderRadius: 20,
    borderWidth: 1,
    borderColor: "rgba(255, 255, 255, 0.1)",
    padding: 22,
    gap: 12,
  },
  errorTitle: {
    fontSize: 20,
    fontWeight: "700",
    color: "#FFFFFF",
  },
  errorDesc: {
    fontSize: 14,
    lineHeight: 20,
    color: "#A1A7B3",
  },
  retryBtn: {
    backgroundColor: "#FE2C55",
    borderRadius: 12,
    paddingVertical: 13,
    alignItems: "center",
    marginTop: 4,
  },
  retryBtnText: {
    color: "#FFFFFF",
    fontSize: 15,
    fontWeight: "700",
  },
  signOutBtn: {
    backgroundColor: "rgba(255, 255, 255, 0.06)",
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: "center",
  },
  signOutBtnText: {
    color: "#CBD5E1",
    fontSize: 14,
    fontWeight: "600",
  },
});
