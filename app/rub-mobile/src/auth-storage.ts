import * as SecureStore from "expo-secure-store";

const SESSION_META_KEY = "rub_mobile_session_meta_v1";

export interface SavedMobileSession {
  userId: string;
  displayName: string;
  authMethod: "onlydict" | "passkey";
  signedInAt: string;
}

export async function loadSavedSession(): Promise<SavedMobileSession | null> {
  try {
    const raw = await SecureStore.getItemAsync(SESSION_META_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedMobileSession> | null;
    if (
      !parsed ||
      typeof parsed.userId !== "string" ||
      !parsed.userId.trim() ||
      typeof parsed.displayName !== "string"
    ) {
      return null;
    }
    return {
      userId: parsed.userId,
      displayName: parsed.displayName,
      authMethod: parsed.authMethod === "passkey" ? "passkey" : "onlydict",
      signedInAt: typeof parsed.signedInAt === "string" ? parsed.signedInAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export async function saveMobileSession(session: SavedMobileSession): Promise<void> {
  try {
    await SecureStore.setItemAsync(SESSION_META_KEY, JSON.stringify(session));
  } catch {
    // Non-fatal if Keychain write is temporarily unavailable
  }
}

export async function clearMobileSession(): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(SESSION_META_KEY);
  } catch {
    // Non-fatal cleanup
  }
}
