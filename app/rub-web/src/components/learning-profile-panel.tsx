import {
  BookOpen,
  Check,
  Edit3,
  ExternalLink,
  Link2,
  Plus,
  RefreshCw,
  Star,
  Trash2,
  Unlink,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  DEFAULT_LANGUAGE_SKILLS,
  type LearningLanguageCode,
  type OnlyDictSyncSummary,
  type PersonalProfileResponse,
  type SkillFocusState,
  type UserLearningLanguageProfile,
} from "../../shared/contracts";
import { ApiError, api } from "../lib/api";

interface LearningProfilePanelProps {
  profiles: readonly UserLearningLanguageProfile[];
  onlydictSync?: OnlyDictSyncSummary | null;
  onSaved: (updated: PersonalProfileResponse) => void;
  onRefreshProfile?: () => Promise<void>;
}

interface LangCatalogEntry {
  code: LearningLanguageCode;
  label: string;
  defaultCert: string;
  certs: readonly string[];
  levelPresets: readonly string[];
}

const LANG_CATALOG: readonly LangCatalogEntry[] = [
  {
    code: "en",
    label: "Tiếng Anh",
    defaultCert: "IELTS",
    certs: ["IELTS", "CEFR", "TOEIC"],
    levelPresets: ["5.0", "5.5", "6.0", "6.5", "7.0", "7.5", "B1", "B2", "C1"],
  },
  {
    code: "zh",
    label: "Tiếng Trung",
    defaultCert: "HSK",
    certs: ["HSK", "HSK 3.0"],
    levelPresets: ["1", "2", "3", "4", "5", "6"],
  },
  {
    code: "ja",
    label: "Tiếng Nhật",
    defaultCert: "JLPT",
    certs: ["JLPT"],
    levelPresets: ["N5", "N4", "N3", "N2", "N1"],
  },
  {
    code: "ko",
    label: "Tiếng Hàn",
    defaultCert: "TOPIK",
    certs: ["TOPIK"],
    levelPresets: ["1", "2", "3", "4", "5", "6"],
  },
  {
    code: "de",
    label: "Tiếng Đức",
    defaultCert: "Goethe",
    certs: ["Goethe", "CEFR"],
    levelPresets: ["A1", "A2", "B1", "B2", "C1"],
  },
  {
    code: "fr",
    label: "Tiếng Pháp",
    defaultCert: "DELF",
    certs: ["DELF", "CEFR"],
    levelPresets: ["A1", "A2", "B1", "B2", "C1"],
  },
  {
    code: "es",
    label: "Tiếng Tây Ban Nha",
    defaultCert: "DELE",
    certs: ["DELE", "CEFR"],
    levelPresets: ["A1", "A2", "B1", "B2", "C1"],
  },
];

const SKILL_META: ReadonlyArray<{
  key: keyof UserLearningLanguageProfile["skills"];
  label: string;
}> = [
  { key: "listening", label: "Nghe" },
  { key: "speaking", label: "Nói" },
  { key: "reading", label: "Đọc" },
  { key: "writing", label: "Viết" },
];

const SKILL_STATES: ReadonlyArray<{
  value: SkillFocusState;
  label: string;
  shortLabel: string;
}> = [
  { value: "weak", label: "Yếu (cần bù)", shortLabel: "Yếu" },
  { value: "average", label: "Trung bình", shortLabel: "TB" },
  { value: "strong", label: "Mạnh", shortLabel: "Mạnh" },
  { value: "skip", label: "Không học", shortLabel: "Bỏ qua" },
];

function catalogFor(code: LearningLanguageCode): LangCatalogEntry {
  return LANG_CATALOG.find((c) => c.code === code) ?? LANG_CATALOG[0]!;
}

function skillToneClass(state: SkillFocusState): string {
  if (state === "weak") return "is-weak";
  if (state === "strong") return "is-strong";
  if (state === "skip") return "is-skip";
  return "is-average";
}

function skillStateLabel(state: SkillFocusState): string {
  return SKILL_STATES.find((s) => s.value === state)?.shortLabel ?? state;
}

export function LearningProfilePanel({
  profiles,
  onlydictSync,
  onSaved,
  onRefreshProfile,
}: LearningProfilePanelProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<UserLearningLanguageProfile[]>(() =>
    profiles.map((p) => ({ ...p, skills: { ...p.skills } })),
  );
  const [busy, setBusy] = useState(false);
  const [syncBusy, setSyncBusy] = useState<"sync" | "unlink" | null>(null);
  const [syncMsg, setSyncMsg] = useState("");
  const [syncErr, setSyncErr] = useState("");
  const [error, setError] = useState("");
  const [okMsg, setOkMsg] = useState("");

  const handleOnlyDictRefresh = async () => {
    setSyncBusy("sync");
    setSyncErr("");
    setSyncMsg("");
    try {
      const res = await api.syncOnlyDict("pull");
      if (res.pushError) {
        setSyncErr(res.pushError);
      } else {
        setSyncMsg("Đã làm mới dữ liệu mới nhất từ OnlyDict!");
      }
      if (onRefreshProfile) {
        await onRefreshProfile();
      }
      window.setTimeout(() => setSyncMsg(""), 3500);
    } catch (err) {
      setSyncErr(
        err instanceof ApiError
          ? err.message
          : "Không thể đồng bộ ngay lúc này. Hệ thống sẽ tự thử lại ngầm.",
      );
    } finally {
      setSyncBusy(null);
    }
  };

  const handleUnlinkOnlyDict = async () => {
    setSyncBusy("unlink");
    setSyncErr("");
    setSyncMsg("");
    try {
      await api.unlinkOnlyDict();
      setSyncMsg("Đã hủy liên kết tài khoản OnlyDict.");
      if (onRefreshProfile) {
        await onRefreshProfile();
      }
    } catch (err) {
      setSyncErr(err instanceof ApiError ? err.message : "Không thể hủy liên kết lúc này.");
    } finally {
      setSyncBusy(null);
    }
  };

  useEffect(() => {
    if (!editing) {
      setDraft(profiles.map((p) => ({ ...p, skills: { ...p.skills } })));
    }
  }, [profiles, editing]);

  const addLanguage = (code: LearningLanguageCode) => {
    if (draft.some((p) => p.code === code)) return;
    const meta = catalogFor(code);
    const defaultLevel = code === "en" ? "6.5" : code === "zh" ? "4" : meta.levelPresets[0] ?? "B1";
    setDraft((prev) => [
      ...prev,
      {
        code,
        cert: meta.defaultCert,
        level: defaultLevel,
        isPreferred: prev.length === 0,
        skills: { ...DEFAULT_LANGUAGE_SKILLS },
        notes: "",
      },
    ]);
  };

  const removeLanguage = (code: LearningLanguageCode) => {
    setDraft((prev) => {
      const next = prev.filter((p) => p.code !== code);
      if (next.length > 0 && !next.some((p) => p.isPreferred)) {
        next[0] = { ...next[0]!, isPreferred: true };
      }
      return next;
    });
  };

  const updateItem = (
    code: LearningLanguageCode,
    updater: (item: UserLearningLanguageProfile) => UserLearningLanguageProfile,
  ) => {
    setDraft((prev) => prev.map((item) => (item.code === code ? updater(item) : item)));
  };

  const setPreferred = (code: LearningLanguageCode) => {
    setDraft((prev) => prev.map((item) => ({ ...item, isPreferred: item.code === code })));
  };

  const handleSave = async () => {
    setBusy(true);
    setError("");
    setOkMsg("");
    try {
      const cleaned = draft.map((p) => ({
        ...p,
        cert: p.cert.trim() || catalogFor(p.code).defaultCert,
        level: p.level.trim() || catalogFor(p.code).levelPresets[0] || "B1",
        notes: p.notes.trim(),
      }));
      const updated = await api.updatePersonalProfile({ learningProfiles: cleaned });
      onSaved(updated);
      setEditing(false);
      setOkMsg("Đã lưu hồ sơ trình độ & 4 kỹ năng!");
      window.setTimeout(() => setOkMsg(""), 3200);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Không lưu được hồ sơ học ngôn ngữ. Vui lòng thử lại.",
      );
    } finally {
      setBusy(false);
    }
  };

  const availableToAdd = LANG_CATALOG.filter((c) => !draft.some((d) => d.code === c.code));
  const onlydictHost =
    (onlydictSync?.onlydictPublicUrl ?? "https://onlydict.com")
      .replace(/^https?:\/\//i, "")
      .replace(/\/.*$/, "") || "onlydict.com";

  return (
    <section className="profile-panel learning-profile-panel">
      <div className="profile-panel-head">
        <h2>
          <BookOpen size={17} /> Trình độ & 4 Kỹ năng Ngôn ngữ
        </h2>
        <button
          type="button"
          className="secondary-button learning-edit-toggle"
          onClick={() => {
            if (editing) {
              setDraft(profiles.map((p) => ({ ...p, skills: { ...p.skills } })));
              setError("");
            }
            setEditing((prev) => !prev);
          }}
        >
          {editing ? (
            <>
              <X size={14} /> Đóng
            </>
          ) : (
            <>
              <Edit3 size={14} /> {profiles.length > 0 ? "Chỉnh sửa" : "Thiết lập trình độ"}
            </>
          )}
        </button>
      </div>

      <p className="learning-panel-sub">
        Khai báo trình độ hiện tại (vd. IELTS 6.5, HSK 4) và thế mạnh / điểm yếu / kỹ năng không cần
        học. Hệ thống đồng bộ chứng chỉ & từ vựng SRS với{" "}
        <strong>OnlyDict ({onlydictHost})</strong> và luôn giữ nguyên cấu hình 4 kỹ năng cục
        bộ trên Rub-Web.
      </p>

      {onlydictSync && onlydictSync.ssoMode !== "off" ? (
        <div className={`onlydict-sync-card ${onlydictSync.linked || onlydictSync.isTemporarySsoProfile ? "is-connected" : ""}`}>
          <div className="onlydict-sync-head">
            <div className="onlydict-sync-title">
              <Link2 size={15} />
              <strong>Đồng bộ OnlyDict</strong>
              {onlydictSync.linked ? (
                <span className="onlydict-status-pill is-linked">Tự động 2 chiều</span>
              ) : onlydictSync.isTemporarySsoProfile ? (
                <span className="onlydict-status-pill is-linked">Tự động SSO</span>
              ) : (
                <span className="onlydict-status-pill">Chưa liên kết</span>
              )}
              {onlydictSync.tierLabel ? (
                <span className="onlydict-tier-pill">{onlydictSync.tierLabel}</span>
              ) : null}
            </div>
            <div className="onlydict-sync-head-right">
              {onlydictSync.linked || onlydictSync.isTemporarySsoProfile ? (
                <button
                  type="button"
                  className="onlydict-icon-btn"
                  disabled={syncBusy !== null}
                  onClick={() => void handleOnlyDictRefresh()}
                  title="Làm mới ngay từ OnlyDict (bình thường tự động mỗi 90 giây)"
                >
                  <RefreshCw size={13} className={syncBusy === "sync" ? "is-spinning" : ""} />
                  {syncBusy === "sync" ? "Đang đồng bộ…" : "Làm mới"}
                </button>
              ) : null}
              <a
                className="onlydict-ext-link"
                href={onlydictSync.onlydictPublicUrl}
                target="_blank"
                rel="noreferrer"
              >
                {onlydictHost} <ExternalLink size={12} />
              </a>
            </div>
          </div>

          {onlydictSync.linked || onlydictSync.isTemporarySsoProfile ? (
            <>
              <div className="onlydict-sync-meta">
                {onlydictSync.externalEmail ? (
                  <span>
                    Tài khoản: <strong>{onlydictSync.externalEmail}</strong>
                  </span>
                ) : null}
                <span>
                  Từ vựng SRS: <strong>{onlydictSync.vocabTotal}</strong> (cần ôn:{" "}
                  <strong>{onlydictSync.vocabDueCount}</strong>)
                </span>
                <span>
                  Tra từ: <strong>{onlydictSync.lookupTotal}</strong>
                </span>
                <span>
                  Streak: <strong>{onlydictSync.streakDays} ngày</strong>
                </span>
                {onlydictSync.syncedAt ? (
                  <span>
                    Tự cập nhật:{" "}
                    <strong>
                      {new Date(onlydictSync.syncedAt).toLocaleString("vi-VN", {
                        hour: "2-digit",
                        minute: "2-digit",
                        day: "2-digit",
                        month: "2-digit",
                      })}
                    </strong>
                  </span>
                ) : null}
              </div>

              <p className="onlydict-auto-note">
                Rub-Web đồng bộ trình độ và từ vựng khi OnlyDict khả dụng. Kỹ năng và ghi chú
                được lưu tại đây. Nếu xóa ngôn ngữ cuối cùng, Rub-Web sẽ ẩn ngôn ngữ đó cho đến
                khi bạn thêm lại. Hồ sơ cuối cùng trên OnlyDict vẫn được giữ.
                {onlydictSync.tier === "normal" && profiles.length > 1
                  ? " (Gói Basic trên OnlyDict hỗ trợ 1 ngôn ngữ chính nên Rub-Web tự đẩy ngôn ngữ chính sang OnlyDict và giữ đủ mọi ngôn ngữ + 4 kỹ năng tại đây.)"
                  : ""}
              </p>

              {onlydictSync.topReviewVocab.length > 0 ? (
                <div className="onlydict-vocab-chips">
                  <span className="onlydict-vocab-label">Từ ưu tiên ôn:</span>
                  {onlydictSync.topReviewVocab.slice(0, 10).map((item) => (
                    <span
                      key={item.id}
                      className={`onlydict-word-chip status-${item.status}`}
                      title={item.meaning || item.word}
                    >
                      {item.word}
                    </span>
                  ))}
                </div>
              ) : null}

              {onlydictSync.linked ? (
                <div className="onlydict-sync-actions">
                  <button
                    type="button"
                    className="secondary-button onlydict-unlink-btn"
                    disabled={syncBusy !== null}
                    onClick={() => void handleUnlinkOnlyDict()}
                  >
                    <Unlink size={13} /> {syncBusy === "unlink" ? "Đang hủy…" : "Hủy liên kết"}
                  </button>
                </div>
              ) : null}
            </>
          ) : (
            <p className="onlydict-sync-hint">
              Hãy đăng nhập tài khoản của bạn tại{" "}
              <a href={onlydictSync.onlydictPublicUrl} target="_blank" rel="noreferrer">
                {onlydictSync.onlydictPublicUrl}
              </a>{" "}
              trên cùng trình duyệt rồi tải lại Rub-Web — hệ thống sẽ hiện nút{" "}
              <strong>Liên kết 1 chạm</strong> để giữ toàn bộ lịch sử xem hiện tại và đồng bộ hồ sơ
              IELTS/HSK cùng kho từ vựng SRS.
            </p>
          )}

          {syncErr ? (
            <p className="learning-err-msg" role="alert">
              {syncErr}
            </p>
          ) : null}
          {syncMsg ? <p className="learning-ok-msg">{syncMsg}</p> : null}
        </div>
      ) : null}

      {!editing ? (
        profiles.length === 0 ? (
          <div className="learning-empty-box">
            <p className="profile-muted-empty">
              Chưa thiết lập trình độ ngoại ngữ — bấm &ldquo;Thiết lập trình độ&rdquo; để thêm Tiếng
              Anh, Tiếng Trung… cùng 4 kỹ năng Nghe / Nói / Đọc / Viết.
            </p>
          </div>
        ) : (
          <div className="learning-cards-grid">
            {profiles.map((lp) => {
              const meta = catalogFor(lp.code);
              return (
                <div key={lp.code} className={`learning-lang-card ${lp.isPreferred ? "is-primary" : ""}`}>
                  <div className="learning-lang-head">
                    <div>
                      <strong>{meta.label}</strong>
                      <span className="learning-cert-pill">
                        {lp.cert} {lp.level}
                      </span>
                    </div>
                    {lp.isPreferred && (
                      <span className="learning-pref-badge">
                        <Star size={11} /> Chính
                      </span>
                    )}
                  </div>
                  <div className="learning-skills-summary">
                    {SKILL_META.map((sk) => {
                      const st = lp.skills[sk.key];
                      return (
                        <span key={sk.key} className={`skill-chip ${skillToneClass(st)}`}>
                          <em>{sk.label}:</em> {skillStateLabel(st)}
                        </span>
                      );
                    })}
                  </div>
                  {lp.notes && <p className="learning-notes-text">{lp.notes}</p>}
                </div>
              );
            })}
          </div>
        )
      ) : (
        <div className="learning-editor">
          {draft.map((lp) => {
            const meta = catalogFor(lp.code);
            return (
              <div key={lp.code} className="learning-editor-card">
                <div className="learning-editor-top">
                  <div className="learning-editor-title">
                    <strong>{meta.label}</strong>
                    <button
                      type="button"
                      className={`learning-star-btn ${lp.isPreferred ? "is-active" : ""}`}
                      onClick={() => setPreferred(lp.code)}
                      disabled={busy}
                      title="Đặt làm ngôn ngữ học chính"
                    >
                      <Star size={13} /> {lp.isPreferred ? "Ngôn ngữ chính" : "Đặt làm chính"}
                    </button>
                  </div>
                  <button
                    type="button"
                    className="learning-remove-btn"
                    onClick={() => removeLanguage(lp.code)}
                    disabled={busy}
                    aria-label={`Xóa ${meta.label}`}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>

                <div className="learning-cert-row">
                  <label className="profile-field">
                    <span>Chứng chỉ / Thang</span>
                    <select
                      className="profile-input"
                      value={lp.cert}
                      onChange={(e) =>
                        updateItem(lp.code, (it) => ({ ...it, cert: e.target.value }))
                      }
                      disabled={busy}
                    >
                      {!meta.certs.includes(lp.cert) && <option value={lp.cert}>{lp.cert}</option>}
                      {meta.certs.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="profile-field">
                    <span>Trình độ hiện tại</span>
                    <input
                      type="text"
                      className="profile-input"
                      value={lp.level}
                      onChange={(e) =>
                        updateItem(lp.code, (it) => ({ ...it, level: e.target.value }))
                      }
                      placeholder={meta.levelPresets[0] ?? "B1"}
                      disabled={busy}
                    />
                  </label>
                </div>

                <div className="learning-level-presets">
                  {meta.levelPresets.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`level-preset-chip ${lp.level.toUpperCase() === preset.toUpperCase() ? "is-active" : ""}`}
                      onClick={() => updateItem(lp.code, (it) => ({ ...it, level: preset }))}
                      disabled={busy}
                    >
                      {preset}
                    </button>
                  ))}
                </div>

                <div className="learning-skill-matrix">
                  {SKILL_META.map((sk) => {
                    const current = lp.skills[sk.key];
                    return (
                      <div key={sk.key} className="learning-skill-row">
                        <span className="learning-skill-name">{sk.label}</span>
                        <div className="learning-skill-options">
                          {SKILL_STATES.map((opt) => (
                            <button
                              key={opt.value}
                              type="button"
                              className={`skill-opt-btn ${skillToneClass(opt.value)} ${current === opt.value ? "is-selected" : ""}`}
                              onClick={() =>
                                updateItem(lp.code, (it) => ({
                                  ...it,
                                  skills: { ...it.skills, [sk.key]: opt.value },
                                }))
                              }
                              disabled={busy}
                            >
                              {opt.shortLabel}
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <label className="profile-field">
                  <span>Ghi chú mục tiêu riêng (tùy chọn)</span>
                  <input
                    type="text"
                    className="profile-input"
                    value={lp.notes}
                    maxLength={300}
                    onChange={(e) =>
                      updateItem(lp.code, (it) => ({ ...it, notes: e.target.value }))
                    }
                    placeholder={
                      lp.code === "zh"
                        ? "Vd: Mạnh nghe nói, cần đọc nhanh chữ Hán, không cần học viết…"
                        : "Vd: Mạnh đọc hiểu, cần học cụm từ nối để cải thiện Writing…"
                    }
                    disabled={busy}
                  />
                </label>
              </div>
            );
          })}

          {availableToAdd.length > 0 && (
            <div className="learning-add-row">
              <span className="learning-add-label">Thêm ngôn ngữ:</span>
              <div className="learning-add-chips">
                {availableToAdd.map((lang) => (
                  <button
                    key={lang.code}
                    type="button"
                    className="secondary-button learning-add-btn"
                    onClick={() => addLanguage(lang.code)}
                    disabled={busy}
                  >
                    <Plus size={13} /> {lang.label} ({lang.defaultCert})
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="learning-editor-actions">
            <button
              type="button"
              className="primary-button"
              onClick={() => void handleSave()}
              disabled={busy}
            >
              <Check size={14} /> {busy ? "Đang lưu…" : "Lưu trình độ ngôn ngữ"}
            </button>
          </div>
        </div>
      )}

      {error && (
        <p className="auth-error" role="alert">
          {error}
        </p>
      )}
      {okMsg && (
        <p className="profile-save-ok" role="status">
          {okMsg}
        </p>
      )}
    </section>
  );
}
