export const DEFAULT_APPLE_TEAM_ID = "4UPAH85MDG";
export const DEFAULT_APPLE_BUNDLE_ID = "com.onlydict.rub";
export const DEFAULT_RUB_PUBLIC_URL = "https://rub.onlydict.com";

export type CompliancePageKind = "privacy" | "terms" | "support";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeOrigin(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return fallback;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.origin;
    }
  } catch {
    // Fall back to canonical default
  }
  return fallback;
}

export function buildAppleAppSiteAssociation(options: {
  teamId?: string;
  bundleId?: string;
} = {}): {
  applinks: {
    details: Array<{
      appIDs: string[];
      components: Array<{ "/": string }>;
    }>;
  };
  webcredentials: {
    apps: string[];
  };
} {
  const teamId = (options.teamId ?? "").trim() || DEFAULT_APPLE_TEAM_ID;
  const bundleId = (options.bundleId ?? "").trim() || DEFAULT_APPLE_BUNDLE_ID;
  const appId = `${teamId}.${bundleId}`;

  return {
    applinks: {
      details: [
        {
          appIDs: [appId],
          components: [{ "/": "/*" }],
        },
      ],
    },
    webcredentials: {
      apps: [appId],
    },
  };
}

export function renderComplianceHtmlPage(
  kind: CompliancePageKind,
  options: {
    publicAppUrl?: string;
    onlydictPublicUrl?: string;
  } = {},
): string {
  const rubOrigin = normalizeOrigin(options.publicAppUrl, DEFAULT_RUB_PUBLIC_URL);
  const onlydictOrigin = normalizeOrigin(options.onlydictPublicUrl, "https://onlydict.com");
  const rubHost = new URL(rubOrigin).host;
  const onlydictHost = new URL(onlydictOrigin).host;

  const pageMeta: Record<
    CompliancePageKind,
    { title: string; badge: string; heading: string; intro: string; bodyHtml: string }
  > = {
    privacy: {
      title: "Chính sách quyền riêng tư — Rub by OnlyDict",
      badge: "Privacy Policy · Guideline 5.1.1",
      heading: "Chính sách Quyền riêng tư (Rub × OnlyDict)",
      intro: `Rub (${escapeHtml(rubHost)}) là ứng dụng học ngoại ngữ qua video ngắn thuộc hệ sinh thái OnlyDict (${escapeHtml(onlydictHost)}). Chúng tôi cam kết minh bạch dữ liệu và không theo dõi quảng cáo bên thứ ba.`,
      bodyHtml: `
        <section>
          <h2>1. Dữ liệu chúng tôi thu thập / Data We Collect</h2>
          <ul>
            <li><strong>Thông tin tài khoản (Account Info):</strong> Mã định danh tài khoản OnlyDict (subject ID), email và tên hiển thị khi bạn đăng nhập hoặc liên kết tài khoản OnlyDict để đồng bộ đa thiết bị.</li>
            <li><strong>Hồ sơ học tập &amp; tương tác (Learning &amp; Activity):</strong> Lịch sử xem video, video đã thích/lưu, cài đặt phụ đề, hồ sơ trình độ ngôn ngữ &amp; 4 kỹ năng, và kết quả bài tập Cloze nhằm cá nhân hóa luồng học tập.</li>
            <li><strong>Không theo dõi quảng cáo (No Tracking):</strong> Rub không chia sẻ dữ liệu người dùng với mạng quảng cáo, không sử dụng IDFA (<code>NSPrivacyTracking = false</code>).</li>
          </ul>
        </section>
        <section>
          <h2>2. Đồng bộ trong hệ sinh thái OnlyDict</h2>
          <p>Khi bạn đăng nhập bằng tài khoản OnlyDict, Rub chỉ đồng bộ hai chiều trình độ ngoại ngữ, từ vựng SRS và tín hiệu ôn tập với máy chủ OnlyDict tại <a href="${escapeHtml(onlydictOrigin)}">${escapeHtml(onlydictHost)}</a> để phục vụ tính năng học tập của chính bạn.</p>
        </section>
        <section>
          <h2>3. Quyền xóa dữ liệu &amp; Xóa tài khoản / Account &amp; Data Deletion</h2>
          <p>Bạn có thể xóa toàn bộ dữ liệu cá nhân trên Rub ngay trong ứng dụng bất kỳ lúc nào:</p>
          <ol>
            <li>Mở <strong>Hồ sơ cá nhân (Profile)</strong> trong ứng dụng Rub.</li>
            <li>Kéo xuống mục <strong>Quyền riêng tư &amp; Xóa dữ liệu tài khoản</strong>.</li>
            <li>Chọn <strong>Xóa dữ liệu &amp; Tài khoản Rub</strong>, nhập <code>DELETE</code> để xác nhận. Hệ thống sẽ xóa ngay lịch sử xem, video đã lưu/thích, bài tập, hồ sơ học tập và hủy liên kết OnlyDict trên Rub (<code>DELETE /api/account</code>).</li>
          </ol>
          <p>Để xóa vĩnh viễn tài khoản gốc dùng chung trên toàn hệ sinh thái OnlyDict, vui lòng truy cập <a href="${escapeHtml(onlydictOrigin)}/settings">${escapeHtml(onlydictHost)}/settings</a> (Cài đặt → Tài khoản → Xóa tài khoản).</p>
        </section>
      `,
    },
    terms: {
      title: "Điều khoản sử dụng — Rub by OnlyDict",
      badge: "Terms of Use (EULA)",
      heading: "Điều khoản sử dụng (Rub × OnlyDict)",
      intro: `Khi truy cập và sử dụng Rub (${escapeHtml(rubHost)}) trên web hoặc ứng dụng iOS/mobile, bạn đồng ý tuân thủ các điều khoản sử dụng này cùng Điều khoản của hệ sinh thái OnlyDict (${escapeHtml(onlydictHost)}).`,
      bodyHtml: `
        <section>
          <h2>1. Phạm vi dịch vụ / Scope of Service</h2>
          <p>Rub cung cấp trải nghiệm học ngoại ngữ qua video có phụ đề đa lớp, tra từ ngữ cảnh và bài tập Cloze thích ứng, đồng bộ hồ sơ học tập với tài khoản OnlyDict của bạn.</p>
        </section>
        <section>
          <h2>2. Tài khoản &amp; Bảo mật / Accounts &amp; Security</h2>
          <p>Rub sử dụng hệ thống tài khoản nội bộ OnlyDict (first-party ecosystem login) để đồng bộ lịch sử học và từ vựng. Bạn có trách nhiệm giữ bảo mật thông tin đăng nhập của mình và không lạm dụng API hoặc tải hàng loạt trái phép.</p>
        </section>
        <section>
          <h2>3. Quyền chấm dứt &amp; Xóa dữ liệu / Termination &amp; Deletion</h2>
          <p>Bạn có thể ngừng sử dụng và xóa toàn bộ dữ liệu Rub ngay trong ứng dụng tại mục <strong>Hồ sơ cá nhân → Xóa dữ liệu &amp; Tài khoản Rub</strong>. Mọi dữ liệu hồ sơ học tập và tương tác trên Rub sẽ bị xóa ngay lập tức.</p>
        </section>
        <section>
          <h2>4. Miễn trừ trách nhiệm / Disclaimer</h2>
          <p>Bản dịch phụ đề và gợi ý học tập được tạo hỗ trợ tự động nhằm mục đích luyện ngôn ngữ và có thể chứa sai lệch ngữ cảnh. Vui lòng đối chiếu khi dùng cho mục đích học thuật hoặc pháp lý.</p>
        </section>
      `,
    },
    support: {
      title: "Hỗ trợ người dùng — Rub by OnlyDict",
      badge: "Support & Help Center",
      heading: "Trung tâm Hỗ trợ Rub × OnlyDict",
      intro: `Cần hỗ trợ đăng nhập OnlyDict, đồng bộ từ vựng, xóa dữ liệu tài khoản hoặc báo lỗi trên ứng dụng Rub (${escapeHtml(rubHost)})? Dưới đây là hướng dẫn nhanh và kênh liên hệ chính thức.`,
      bodyHtml: `
        <section>
          <h2>1. Đăng nhập &amp; Đồng bộ OnlyDict</h2>
          <ul>
            <li>Rub dùng chung tài khoản hệ sinh thái <strong>OnlyDict</strong> (<a href="${escapeHtml(onlydictOrigin)}">${escapeHtml(onlydictHost)}</a>).</li>
            <li>Nếu gặp lỗi phiên đăng nhập, hãy đăng xuất trên Rub rồi bấm <strong>Tiếp tục với OnlyDict</strong> để cấp lại phiên mới.</li>
          </ul>
        </section>
        <section>
          <h2>2. Xóa dữ liệu &amp; Tài khoản</h2>
          <p>Mở <strong>Hồ sơ cá nhân → Quyền riêng tư &amp; Xóa dữ liệu tài khoản → Xóa dữ liệu &amp; Tài khoản Rub</strong> và nhập <code>DELETE</code>. Để xóa tài khoản gốc OnlyDict, truy cập <a href="${escapeHtml(onlydictOrigin)}/settings">${escapeHtml(onlydictHost)}/settings</a>.</p>
        </section>
        <section>
          <h2>3. Liên hệ hỗ trợ / Contact Support</h2>
          <ul>
            <li>Trang hỗ trợ hệ sinh thái OnlyDict: <a href="${escapeHtml(onlydictOrigin)}/support">${escapeHtml(onlydictHost)}/support</a></li>
            <li>Chính sách quyền riêng tư: <a href="${escapeHtml(rubOrigin)}/privacy">${escapeHtml(rubHost)}/privacy</a></li>
            <li>Điều khoản sử dụng: <a href="${escapeHtml(rubOrigin)}/terms">${escapeHtml(rubHost)}/terms</a></li>
          </ul>
        </section>
      `,
    },
  };

  const meta = pageMeta[kind];
  return `<!doctype html>
<html lang="vi">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
    <meta name="theme-color" content="#0f1012" />
    <title>${escapeHtml(meta.title)}</title>
    <style>
      :root {
        color-scheme: dark;
        --bg: #0f1012;
        --card: #17191d;
        --border: rgba(255, 255, 255, 0.1);
        --text: #f3f4f6;
        --muted: #a1a7b3;
        --accent: #fe2c55;
        --link: #7dd3fc;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        background: var(--bg);
        color: var(--text);
        line-height: 1.65;
        padding: 28px 16px 64px;
      }
      main {
        max-width: 760px;
        margin: 0 auto;
        background: var(--card);
        border: 1px solid var(--border);
        border-radius: 18px;
        padding: 28px 24px;
      }
      .badge {
        display: inline-block;
        font-size: 12px;
        font-weight: 600;
        color: #ff8aa0;
        background: rgba(254, 44, 85, 0.14);
        border: 1px solid rgba(254, 44, 85, 0.35);
        border-radius: 999px;
        padding: 4px 12px;
        margin-bottom: 12px;
      }
      h1 { margin: 0 0 10px; font-size: 24px; line-height: 1.3; }
      h2 { margin: 24px 0 8px; font-size: 17px; color: #ffffff; }
      p, li { color: var(--muted); font-size: 15px; }
      strong { color: var(--text); }
      a { color: var(--link); text-decoration: none; }
      a:hover { text-decoration: underline; }
      code {
        background: rgba(255, 255, 255, 0.08);
        padding: 2px 6px;
        border-radius: 6px;
        color: var(--text);
        font-size: 13px;
      }
      ul, ol { padding-left: 20px; }
      nav {
        display: flex;
        flex-wrap: wrap;
        gap: 14px;
        margin-top: 28px;
        padding-top: 18px;
        border-top: 1px solid var(--border);
        font-size: 14px;
      }
      .updated {
        margin-top: 10px;
        font-size: 12px;
        color: #7c8290;
      }
    </style>
  </head>
  <body>
    <main>
      <div class="badge">${escapeHtml(meta.badge)}</div>
      <h1>${escapeHtml(meta.heading)}</h1>
      <p>${meta.intro}</p>
      ${meta.bodyHtml}
      <nav aria-label="Liên kết pháp lý Rub">
        <a href="${escapeHtml(rubOrigin)}/">← Quay lại Rub</a>
        <a href="/privacy">Quyền riêng tư</a>
        <a href="/terms">Điều khoản</a>
        <a href="/support">Hỗ trợ</a>
        <a href="${escapeHtml(onlydictOrigin)}">OnlyDict (${escapeHtml(onlydictHost)})</a>
      </nav>
      <p class="updated">Cập nhật lần cuối: 2026-12-14 · Hệ sinh thái OnlyDict &amp; Rub</p>
    </main>
  </body>
</html>`;
}
