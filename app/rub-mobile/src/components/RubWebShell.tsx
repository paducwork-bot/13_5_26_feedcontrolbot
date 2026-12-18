import { requireOptionalNativeModule } from "expo";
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
import {
  DEFAULT_RUB_BASE_URL,
  RUB_BASE_URL,
  isInternalRubWebViewUrl,
  type RubWebViewSource,
  USE_APP_BOUND_DOMAINS,
} from "../config";

import { handleMediaMessage, trustedMediaPage, type NativeMediaCache } from "../media-cache";

const cache = RUB_BASE_URL === DEFAULT_RUB_BASE_URL
  ? requireOptionalNativeModule<NativeMediaCache>("RubMediaCache")
  : null;
const restoredSource = { uri: RUB_BASE_URL + "/" };

interface RubWebShellProps {
  initialSource: RubWebViewSource;
  onSignedOut: () => void;
}

const INJECTED_BOOTSTRAP_JS = `
  window.__RUB_MOBILE_APP__ = true;
  if (window.top === window && location.origin === ${JSON.stringify(RUB_BASE_URL)}) {
    window.__RUB_NATIVE_CACHE__ = ${Boolean(cache)};
  }
  true;
`;

export function RubWebShell({ initialSource, onSignedOut }: RubWebShellProps) {
  const webViewRef = useRef<WebView | null>(null);
  // A terminated WebKit process must return to the feed, never replay a
  // one-use login ticket or PKCE redemption request.
  const [generation, setGeneration] = useState(0);
  const originGeneration = useRef(0);
  const signOut = () => {
    originGeneration.current++;
    void cache?.clear().catch(() => {});
    onSignedOut();
  };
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
      const { url, data } = event.nativeEvent;
      if (data.length > 9000) return;
      const msg = JSON.parse(data) as {
        type?: string;
        style?: string;
        url?: string;
        title?: string;
      };
      if (cache && msg.type?.startsWith("rub:cache:")) {
        const epoch = originGeneration.current;
        void handleMediaMessage(cache, url, data, (script) => {
          if (epoch === originGeneration.current) webViewRef.current?.injectJavaScript(script);
        }).catch(() => {});
        return;
      }
      if (msg.type === "rub:logout") {
        if (!cache || trustedMediaPage(url)) signOut();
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
          <Pressable style={styles.signOutBtn} onPress={signOut}>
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
        key={generation}
        source={generation ? restoredSource : initialSource}
        cacheEnabled
        onContentProcessDidTerminate={() => {
          originGeneration.current++;
          setLoading(true);
          setGeneration((n) => n + 1);
        }}
        style={styles.webView}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction={false}
        allowsPictureInPictureMediaPlayback
        allowsBackForwardNavigationGestures
        limitsNavigationsToAppBoundDomains={USE_APP_BOUND_DOMAINS}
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
