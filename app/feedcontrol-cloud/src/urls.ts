export type SocialPlatform =
  | "facebook"
  | "youtube"
  | "tiktok"
  | "instagram"
  | "threads"
  | "douyin"
  | "bilibili";

export type ParsedLink = {
  profileUrl: string;
  platform: SocialPlatform;
};

export const SUPPORTED_SOCIAL_LABEL = "TikTok, Douyin, YouTube, Bilibili";

export const ACTIVE_SOCIAL_PLATFORMS = new Set<SocialPlatform>([
  "tiktok",
  "douyin",
  "youtube",
  "bilibili",
]);

const TRACKING_QUERY_KEYS = new Set([
  "_r",
  "_t",
  "__cft__",
  "__tn__",
  "fbclid",
  "feature",
  "gclid",
  "igsh",
  "igshid",
  "is_from_webapp",
  "locale",
  "mibextid",
  "refer",
  "referer",
  "s",
  "sender_device",
  "share_app_id",
  "share_iid",
  "share_link_id",
  "si",
  "source",
  "timestamp",
  "utm_campaign",
  "utm_content",
  "utm_medium",
  "utm_source",
  "utm_term",
  "web_id",
]);

export function hostMatches(host: string, domains: string[]): boolean {
  const normalized = host.toLowerCase().replace(/^\.+/, "");
  return domains.some((domain) => normalized === domain || normalized.endsWith(`.${domain}`));
}

function stripSocialUrlNoise(url: URL) {
  for (const key of Array.from(url.searchParams.keys())) {
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith("utm_") || TRACKING_QUERY_KEYS.has(lowerKey)) {
      url.searchParams.delete(key);
    }
  }

  const host = url.hostname;
  if (hostMatches(host, ["youtube.com", "youtu.be"])) {
    for (const key of Array.from(url.searchParams.keys()))
      if (key !== "v") url.searchParams.delete(key);
    return;
  }
  if (
    hostMatches(host, [
      "instagram.com",
      "threads.com",
      "threads.net",
      "douyin.com",
      "iesdouyin.com",
      "tiktok.com",
      "youtube-nocookie.com",
    ])
  ) {
    url.search = "";
    return;
  }

  if (hostMatches(host, ["facebook.com", "fb.com", "fb.watch"])) {
    const path = url.pathname.toLowerCase();
    const profileId = path === "/profile.php" ? url.searchParams.get("id") || "" : "";
    url.search = "";
    if (profileId) url.searchParams.set("id", profileId);
  }
}

export function normalizeUrl(value: string): string {
  const raw = value.trim();
  if (!raw) return "";
  const url = new URL(raw.match(/^https?:\/\//i) ? raw : `https://${raw}`);
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+/g, "/").replace(/\/$/, "");
  url.hostname = url.hostname.toLowerCase();
  stripSocialUrlNoise(url);
  return url.toString();
}

export function detectSocialPlatform(value: string): SocialPlatform | "" {
  try {
    const url = new URL(normalizeUrl(value));
    const host = url.hostname;
    if (hostMatches(host, ["facebook.com", "fb.com", "fb.watch"])) return "facebook";
    if (hostMatches(host, ["youtube.com", "youtu.be", "youtube-nocookie.com"])) return "youtube";
    if (hostMatches(host, ["tiktok.com"])) return "tiktok";
    if (hostMatches(host, ["instagram.com"])) return "instagram";
    if (hostMatches(host, ["threads.com", "threads.net"])) return "threads";
    if (hostMatches(host, ["bilibili.com", "b23.tv"])) return "bilibili";
    if (hostMatches(host, ["douyin.com", "iesdouyin.com"])) return "douyin";
    return "";
  } catch (_error) {
    return "";
  }
}

export function isActiveSocialPlatform(platform: string): platform is SocialPlatform {
  return ACTIVE_SOCIAL_PLATFORMS.has(platform as SocialPlatform);
}

export function normalizeSupportedSocialUrl(value: string): ParsedLink {
  let profileUrl = "";
  try {
    profileUrl = normalizeUrl(value);
  } catch (_error) {
    throw new Error("Invalid link.");
  }
  const platform = detectSocialPlatform(profileUrl);
  if (!platform) {
    throw new Error(`Unsupported link. Supported platforms: ${SUPPORTED_SOCIAL_LABEL}.`);
  }
  if (!isActiveSocialPlatform(platform)) {
    throw new Error(
      `This source is temporarily disabled. Active source: ${SUPPORTED_SOCIAL_LABEL}.`,
    );
  }
  return { profileUrl, platform };
}
