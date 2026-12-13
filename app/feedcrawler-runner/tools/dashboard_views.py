"""HTML and CSS view renderers for the local FeedControl Control Center dashboard."""

from __future__ import annotations

import html
import urllib.parse
from typing import Any

_ALLOWED_BADGE_TONES = frozenset({"neutral", "good", "warn", "bad", "info", "accent"})


def esc(value: object) -> str:
    return html.escape(str(value if value is not None else ""), quote=True)


def safe_http_url(value: object, fallback: str = "") -> str:
    raw = str(value or "").strip()
    if not raw:
        return fallback
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme.lower() in {"http", "https"} and parsed.netloc:
        return raw
    return fallback


def render_badge(text: str, tone: str = "neutral") -> str:
    safe_tone = tone if tone in _ALLOWED_BADGE_TONES else "neutral"
    return f'<span class="badge {safe_tone}">{esc(text)}</span>'


def _fmt_score(value: object, signed: bool = True) -> str:
    try:
        num = float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return "0.00"
    if signed and num > 0:
        return f"+{num:.2f}"
    return f"{num:.2f}"


def _render_affinity_bars(items: list[dict[str, Any]], empty_text: str = "Chưa có tín hiệu") -> str:
    if not items:
        return f'<p class="muted small">{esc(empty_text)}</p>'
    rows = []
    for item in items[:8]:
        val = str(item.get("value") or "")
        score = float(item.get("score") or 0)
        pct = min(100, int(abs(score) / 1.2 * 100))
        tone = "pos" if score >= 0 else "neg"
        meta = ""
        if "exposures" in item:
            pos_n = esc(item.get("positives", 0))
            neg_n = esc(item.get("negatives", 0))
            meta = f' <span class="muted">({pos_n}+ / {neg_n}-)</span>'
        rows.append(
            f"""
            <div class="bar-row">
              <div class="bar-head">
                <span class="bar-label" title="{esc(val)}">{esc(val)}{meta}</span>
                <span class="mono {tone}">{esc(_fmt_score(score))}</span>
              </div>
              <div class="bar-track"><div class="bar-fill {tone}" style="width:{pct}%"></div></div>
            </div>
            """
        )
    return "\n".join(rows)


def _render_viewer_tab(state: dict[str, Any], csrf_token: str) -> str:
    viewer = state.get("viewer") or {}
    profiles = viewer.get("profiles") or []
    active_uid = str(viewer.get("activeUserId") or "owner")
    selected_uid = str(viewer.get("selectedUserId") or active_uid)
    inspect = viewer.get("inspect") or {}
    session_mood = inspect.get("sessionMood") or {}
    long_aff = inspect.get("longTermAffinities") or {}
    top_next = inspect.get("topNext") or []
    recent_events = inspect.get("recentEvents") or []
    weights = inspect.get("weights") or {
        "session": 0.35,
        "longTerm": 0.3,
        "prior": 0.18,
        "freshness": 0.09,
        "explore": 0.08,
    }

    status_notice = ""
    if viewer.get("error"):
        status_notice = f'<div class="callout warn">{esc(viewer["error"])}</div>'

    profile_cards = []
    for p in profiles:
        uid = str(p.get("userId") or "")
        is_active = bool(p.get("isActiveDefault"))
        is_selected = uid == selected_uid
        watch_mins = round(float(p.get("totalWatchSec") or 0) / 60.0, 1)
        sel_cls = "primary" if is_selected else ""
        uid_q = urllib.parse.quote(uid)
        actions = [
            f'<a class="button small {sel_cls}" href="/?tab=viewer&user={uid_q}">Soi hồ sơ</a>'
        ]
        if not is_active:
            actions.append(
                f"""<form method="post" action="/api/viewer/profiles/activate" class="inline-form">
                  <input type="hidden" name="csrf_token" value="{esc(csrf_token)}">
                  <input type="hidden" name="user_id" value="{esc(uid)}">
                  <button type="submit" class="small">Gắn cho rub-web</button>
                </form>"""
            )
        reset_msg = f"Xóa toàn bộ lịch sử xem và điểm gu của hồ sơ {uid}?"
        actions.append(
            f"""<form method="post" action="/api/viewer/profiles/reset" class="inline-form"
                  data-confirm="{esc(reset_msg)}">
              <input type="hidden" name="csrf_token" value="{esc(csrf_token)}">
              <input type="hidden" name="user_id" value="{esc(uid)}">
              <button type="submit" class="small">Reset gu</button>
            </form>"""
        )
        if uid != "owner":
            del_msg = f"Xóa hẳn hồ sơ test {uid}?"
            actions.append(
                f"""<form method="post" action="/api/viewer/profiles/delete" class="inline-form"
                      data-confirm="{esc(del_msg)}">
                  <input type="hidden" name="csrf_token" value="{esc(csrf_token)}">
                  <input type="hidden" name="user_id" value="{esc(uid)}">
                  <button type="submit" class="small danger">Xóa</button>
                </form>"""
            )

        prof_badge = (
            render_badge("Đang chạy rub-web", "good") if is_active else render_badge("Profile test")
        )
        prof_desc = p.get("description") or "Hồ sơ gợi ý video riêng biệt theo user_id"
        profile_cards.append(
            f"""
            <div class="profile-card {"selected" if is_selected else ""}">
              <div class="row">
                <div>
                  <strong>{esc(p.get("displayName") or uid)}</strong>
                  <span class="mono muted">@{esc(uid)}</span>
                </div>
                <div>{prof_badge}</div>
              </div>
              <p class="muted small">{esc(prof_desc)}</p>
              <div class="mini-stats">
                <span><strong>{esc(p.get("watchedVideos", 0))}</strong> đã xem</span>
                <span><strong>{esc(p.get("likedCount", 0))}</strong> ❤️ thích</span>
                <span><strong>{esc(p.get("savedCount", 0))}</strong> 🔖 lưu</span>
                <span><strong>{watch_mins}p</strong> thời lượng</span>
                <span><strong>{esc(p.get("eventCount", 0))}</strong> sự kiện</span>
              </div>
              <div class="btn-row">{"".join(actions)}</div>
            </div>
            """
        )

    cooled_bits = []
    for c in session_mood.get("cooledCreators") or []:
        cooled_bits.append(render_badge(f"Hạ nhiệt kênh: {c}", "bad"))
    for t in session_mood.get("cooledTopics") or []:
        cooled_bits.append(render_badge(f"Hạ nhiệt chủ đề: {t}", "bad"))

    slot_badge_map = {
        "exploit": ("Bám gu", "accent"),
        "relief": ("Đổi vị", "good"),
        "explore": ("Khám phá", "good"),
        "fresh": ("Mới nạp", "warn"),
    }
    top_rows = []
    for item in top_next:
        bd = item.get("breakdown") or {}
        slot_label, slot_tone = slot_badge_map.get(
            str(bd.get("slot") or "exploit"), ("Bám gu", "accent")
        )
        meta_line = (
            f"@{esc(item.get('creator'))} · {esc(item.get('platform'))} · "
            f"{esc(item.get('primaryTopicLabel') or 'Chưa phân loại')} · "
            f"{esc(item.get('qualityGrade') or '-')}"
        )
        top_rows.append(
            f"""
            <tr>
              <td class="mono">{esc(item.get("rank"))}</td>
              <td>
                <div class="cell-title">{esc(item.get("title"))}</div>
                <div class="muted small">{meta_line}</div>
              </td>
              <td>{render_badge(slot_label, slot_tone)}</td>
              <td class="mono strong">{esc(_fmt_score(bd.get("total")))}</td>
              <td class="mono">{esc(_fmt_score(bd.get("session")))}</td>
              <td class="mono">{esc(_fmt_score(bd.get("longTerm")))}</td>
              <td class="mono">{esc(_fmt_score(bd.get("prior"), signed=False))}</td>
              <td class="mono">{esc(_fmt_score(bd.get("freshness"), signed=False))}</td>
              <td class="mono">{esc(_fmt_score(bd.get("explore"), signed=False))}</td>
              <td class="mono neg">{esc(_fmt_score(-(float(bd.get("seenPenalty") or 0))))}</td>
              <td class="small">{esc(bd.get("reason"))}</td>
            </tr>
            """
        )

    event_labels = {
        "watch": ("Xem", "neutral"),
        "like": ("❤️ Thích", "good"),
        "unlike": ("Bỏ thích", "warn"),
        "save": ("🔖 Lưu", "accent"),
        "unsave": ("Bỏ lưu", "warn"),
        "details": ("Chi tiết", "neutral"),
        "creator_visit": ("👤 Vào kênh", "good"),
        "external_open": ("↗ Nguồn", "accent"),
    }
    event_rows = []
    for ev in recent_events:
        elabel, etone = event_labels.get(
            str(ev.get("eventType") or ""), (str(ev.get("eventType")), "neutral")
        )
        reward = float(ev.get("reward") or 0)
        rtone = "pos" if reward > 0 else ("neg" if reward < 0 else "")
        watch_text = "-"
        if ev.get("eventType") == "watch":
            pct = int(round(float(ev.get("watchRatio") or 0) * 100))
            dur = ev.get("durationSec")
            dur_str = f"/{float(dur):.0f}s" if dur else ""
            watch_text = f"{float(ev.get('watchSec') or 0):.1f}s{dur_str} ({pct}%)"
            if int(ev.get("replays") or 0) > 0:
                watch_text += f" · ↻{ev['replays']}"
            sig = ev.get("signals") or {}
            if isinstance(sig, dict):
                if sig.get("returnedFromNext"):
                    watch_text += " · ↩"
                if int(sig.get("pauseCount") or 0) > 0:
                    watch_text += f" · ⏸{int(sig['pauseCount'])}"
                if int(sig.get("seekBackCount") or 0) > 0:
                    watch_text += f" · ⏪{int(sig['seekBackCount'])}"
                if int(sig.get("volumeUpCount") or 0) > 0 or int(sig.get("unmuteCount") or 0) > 0:
                    watch_text += " · 🔊+"
                if int(sig.get("volumeDownCount") or 0) > 0 or int(sig.get("muteCount") or 0) > 0:
                    watch_text += " · 🔉-"
        ev_sub = (
            f"@{esc(ev.get('creator') or '-')} · "
            f"{esc(ev.get('primaryTopicLabel') or ev.get('videoKey'))}"
        )
        event_rows.append(
            f"""
            <tr>
              <td class="mono small muted">{esc(str(ev.get("createdAt") or "")[11:19])}</td>
              <td>{render_badge(elabel, etone)}</td>
              <td>
                <div class="cell-title">{esc(ev.get("title") or ev.get("videoKey"))}</div>
                <div class="muted small">{ev_sub}</div>
              </td>
              <td class="mono small">{esc(watch_text)}</td>
              <td class="mono strong {rtone}">{esc(_fmt_score(reward))}</td>
            </tr>
            """
        )

    psych = inspect.get("psychology") or {}
    fatigue_pct = int(round(float(psych.get("cognitiveFatigue") or 0) * 100))
    phase_suffix = (
        f" · Pha: {esc(psych.get('phaseLabel'))} (Tải não {fatigue_pct}%)"
        if psych.get("phaseLabel")
        else ""
    )
    formula_line = (
        f"Công thức {esc(inspect.get('formulaVersion') or 'rub-reco-v2')}: "
        f"{esc(weights.get('session'))}·Session + {esc(weights.get('longTerm'))}·Long + "
        f"{esc(weights.get('circadian', 0))}·Time + {esc(weights.get('pacing', 0))}·Pace + "
        f"{esc(weights.get('prior'))}·Prior + {esc(weights.get('freshness'))}·Fresh + "
        f"{esc(weights.get('explore'))}·Explore − Seen − Satiation{phase_suffix}"
    )
    sess_creators = _render_affinity_bars(
        session_mood.get("topCreators") or [], "Chưa có tương tác trong 2 giờ qua"
    )
    sess_topics = _render_affinity_bars(
        session_mood.get("topTopics") or [], "Chưa có chủ đề trong phiên"
    )
    cooled_html = (
        f'<div class="tag-wrap" style="margin-top:10px;">{"".join(cooled_bits)}</div>'
        if cooled_bits
        else ""
    )
    dur_lang_items = (long_aff.get("duration_bucket") or [])[:4] + (long_aff.get("language") or [])[
        :4
    ]
    dur_lang_bars = _render_affinity_bars(dur_lang_items, "Chưa đủ dữ liệu")
    top_empty = (
        '<tr><td colspan="11" class="muted">'
        "Bật rub-web (127.0.0.1:3220) để soi bảng xếp hạng realtime.</td></tr>"
    )
    ev_empty = (
        '<tr><td colspan="5" class="muted">'
        "Chưa có sự kiện nào — hãy lướt vài video trên rub-web rồi tải lại trang!</td></tr>"
    )

    return f"""
    <div class="callout info">
      <strong>Loại Profile 1 — Viewer Profile (Gợi ý feed rub-web):</strong>
      Lưu độc lập trong <code>rub_reco.sqlite3</code> theo <code>user_id</code>
      (sẵn sàng cắm vào hệ thống auth đa người dùng). Hành vi xem/tim/lưu trên
      <code>rub-web</code> chỉ cập nhật hồ sơ này, <strong>không làm nhiễu Discovery</strong>.
    </div>
    {status_notice}

    <section class="grid-2">
      <div class="panel">
        <div class="row">
          <h2>Danh sách Viewer Profiles ({len(profiles)})</h2>
          <span class="muted small">Đang soi: <strong>@{esc(selected_uid)}</strong></span>
        </div>
        <div class="stack">
          {"".join(profile_cards) or '<p class="muted">Chưa có hồ sơ nào.</p>'}
        </div>
      </div>

      <div class="panel">
        <h2>Tạo Profile Test mới</h2>
        <p class="muted small">
          Tạo nhiều <code>user_id</code> khác nhau (VD: <code>test-ai</code>,
          <code>test-music</code>) để test gu riêng mà không ảnh hưởng lịch sử chính.
        </p>
        <form method="post" action="/api/viewer/profiles/create" class="stack">
          <input type="hidden" name="csrf_token" value="{esc(csrf_token)}">
          <label class="field">
            <span>Mã user_id (chữ thường, số, gạch ngang)</span>
            <input name="user_id" required
                   pattern="[a-z0-9][a-z0-9_-]{{0,47}}"
                   placeholder="vd: test-ai-coding">
          </label>
          <label class="field">
            <span>Tên hiển thị</span>
            <input name="display_name" required maxlength="80" placeholder="vd: Test gu AI & Tech">
          </label>
          <label class="field">
            <span>Ghi chú</span>
            <input name="description" maxlength="200" placeholder="Thử nghiệm phản ứng thuật toán">
          </label>
          <label class="check-row">
            <input type="checkbox" name="activate" value="1" checked>
            <span>Chuyển <code>rub-web</code> sang dùng luôn hồ sơ này</span>
          </label>
          <div><button type="submit" class="primary">Tạo hồ sơ test</button></div>
        </form>
      </div>
    </section>

    <section class="panel" style="margin-top:14px;">
      <div class="row">
        <h2>Bộ nhớ gu 2 tốc độ — @{esc(selected_uid)}</h2>
        <span class="mono small muted">{formula_line}</span>
      </div>
      <div class="grid-3" style="margin-top:12px;">
        <div class="subpanel">
          <h3>⚡ Session Mood ({esc(session_mood.get("eventCount", 0))} sự kiện gần nhất)</h3>
          <div class="subhead">Tác giả trong phiên</div>
          {sess_creators}
          <div class="subhead" style="margin-top:10px;">Chủ đề trong phiên</div>
          {sess_topics}
          {cooled_html}
        </div>
        <div class="subpanel">
          <h3>🧠 Long-term: Chủ đề & Tác giả</h3>
          <div class="subhead">Chủ đề (primary_topic)</div>
          {_render_affinity_bars(long_aff.get("primary_topic") or [], "Chưa có tín hiệu chủ đề")}
          <div class="subhead" style="margin-top:10px;">Tác giả (creator)</div>
          {_render_affinity_bars(long_aff.get("creator") or [], "Chưa có tín hiệu tác giả")}
        </div>
        <div class="subpanel">
          <h3>🏷 Long-term: Từ khóa, Thời lượng & Audio</h3>
          <div class="subhead">Từ khóa / Hashtag</div>
          {_render_affinity_bars(long_aff.get("keyword") or [], "Chưa có tín hiệu từ khóa")}
          <div class="subhead" style="margin-top:10px;">Nhóm thời lượng & Ngôn ngữ</div>
          {dur_lang_bars}
        </div>
      </div>
    </section>

    <section class="panel" style="margin-top:14px;">
      <div class="row">
        <h2>🔍 Soi Công Thức — Top {len(top_next)} video sắp gợi ý cho @{esc(selected_uid)}</h2>
        <span class="muted small">
          Trộn 70% Bám gu · 20% Khám phá · 10% Mới nạp · Giãn cách tác giả ≥ 4
        </span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Video</th>
              <th>Nhịp</th>
              <th>Tổng</th>
              <th>Session</th>
              <th>Long</th>
              <th>Prior</th>
              <th>Fresh</th>
              <th>Explore</th>
              <th>Seen</th>
              <th>Lý do chọn</th>
            </tr>
          </thead>
          <tbody>
            {"".join(top_rows) or top_empty}
          </tbody>
        </table>
      </div>
    </section>

    <section class="panel" style="margin-top:14px;">
      <h2>📜 Nhật ký tương tác gần đây ({len(recent_events)})</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Giờ</th>
              <th>Loại</th>
              <th>Video</th>
              <th>Xem / Lặp</th>
              <th>Thưởng R</th>
            </tr>
          </thead>
          <tbody>
            {"".join(event_rows) or ev_empty}
          </tbody>
        </table>
      </div>
    </section>
    """


def _render_warehouse_tab(state: dict[str, Any], csrf_token: str) -> str:
    wh = state.get("warehouse") or {}
    disc = state.get("discovery") or {}
    supply_demand = state.get("supply_demand") or []

    cov_rows = []
    for c in wh.get("coverage") or []:
        pct = float(c.get("pct") or 0)
        tone = "pos" if pct >= 85 else ("warn" if pct >= 40 else "neg")
        bar_w = min(100, int(pct))
        cov_rows.append(
            f"""
            <div class="bar-row">
              <div class="bar-head">
                <span class="bar-label">{esc(c.get("label"))}</span>
                <span class="mono">{esc(c.get("count"))}/{esc(c.get("total"))} ({pct:.1f}%)</span>
              </div>
              <div class="bar-track">
                <div class="bar-fill {tone}" style="width:{bar_w}%"></div>
              </div>
            </div>
            """
        )

    topic_rows = "".join(
        f"""
        <tr>
          <td>
            <strong>{esc(t["label"])}</strong>
            <span class="muted small">{esc(t["big_label"])}</span>
          </td>
          <td class="mono">{esc(t["count"])}</td>
          <td class="mono">{esc(t["pct"])}%</td>
        </tr>
        """
        for t in (wh.get("top_topics") or [])
    )

    creator_rows = "".join(
        f'<tr><td class="mono">{esc(c["name"])}</td><td class="mono">{esc(c["count"])}</td></tr>'
        for c in (wh.get("top_creators") or [])
    )

    def _fmt_compact(val: object) -> str:
        if val is None or isinstance(val, bool):
            return "-"
        try:
            num = float(val)
        except (TypeError, ValueError):
            return "-"
        if num >= 1_000_000:
            return f"{num / 1_000_000:.1f}M"
        if num >= 1_000:
            return f"{num / 1_000:.1f}K"
        return str(int(round(num)))

    def _fmt_pct(val: object, digits: int = 1) -> str:
        if val is None or isinstance(val, bool):
            return "-"
        try:
            return f"{float(val) * 100:.{digits}f}%"
        except (TypeError, ValueError):
            return "-"

    ch_scoring = wh.get("channel_scoring") or {}
    tier_counts = ch_scoring.get("tier_counts") or {}
    tier_order = [
        ("S", "good"),
        ("A", "good"),
        ("B", "neutral"),
        ("C", "warn"),
        ("D", "bad"),
        ("P", "neutral"),
    ]
    tier_badges = " ".join(
        render_badge(f"Tier {t}: {tier_counts.get(t, 0)}", tone)
        for t, tone in tier_order
        if tier_counts.get(t, 0) > 0
    )
    flag_counts = ch_scoring.get("flag_counts") or {}
    flag_badges = " ".join(
        render_badge(
            f"{fl}: {cnt}",
            "warn"
            if fl not in {"zombie_follower", "suspected_paid_boost", "dead_comments"}
            else "bad",
        )
        for fl, cnt in sorted(flag_counts.items(), key=lambda kv: (-kv[1], kv[0]))
        if cnt > 0
    )

    def _render_channel_rows(items: list[dict[str, Any]], *, show_flags: bool) -> str:
        out_rows = []
        for ch in items:
            tier = str(ch.get("tier") or "P")
            t_tone = (
                "good"
                if tier in {"S", "A"}
                else ("warn" if tier == "C" else ("bad" if tier == "D" else "neutral"))
            )
            p = ch.get("pillars") or {}
            m = ch.get("metrics") or {}
            pillars_str = (
                f"{p.get('scale_vitality', 0):.0f}·{p.get('consistency_stability', 0):.0f}·"
                f"{p.get('correlation_depth', 0):.0f}·{p.get('content_coherence', 0):.0f}·"
                f"{p.get('content_value_integrity', 0):.0f}"
            )
            p25 = f"{float(m['like_p25_p50']):.2f}" if m.get("like_p25_p50") is not None else "-"
            extra_col = (
                " ".join(
                    render_badge(
                        fl,
                        "bad"
                        if fl in {"zombie_follower", "suspected_paid_boost", "dead_comments"}
                        else "warn",
                    )
                    for fl in (ch.get("flags") or [])
                )
                if show_flags
                else esc(m.get("top_topic") or m.get("top_macro_cluster") or "-")
            )
            score_badge = render_badge(
                f"{tier} · {float(ch.get('account_quality_score') or 0):.1f}", t_tone
            )
            ch_label = str(ch.get("display_name") or ch.get("handle") or "-")[:28]
            out_rows.append(
                f"""
                <tr>
                  <td>{score_badge}</td>
                  <td class="mono">{esc(ch.get("platform") or "-")}</td>
                  <td><strong>{esc(ch_label)}</strong></td>
                  <td class="mono">{esc(ch.get("warehouse_videos", 0))}</td>
                  <td class="mono">{esc(_fmt_compact(m.get("followers")))}</td>
                  <td class="mono">{esc(_fmt_compact(m.get("med_likes")))}</td>
                  <td class="mono">{esc(p25)}</td>
                  <td class="mono">{esc(_fmt_pct(m.get("med_comment_to_like"), 1))}</td>
                  <td class="mono">{esc(_fmt_pct(m.get("med_save_to_like"), 0))}</td>
                  <td class="mono small">{esc(pillars_str)}</td>
                  <td class="small">{extra_col}</td>
                </tr>
                """
            )
        return "".join(out_rows)

    flag_badges_html = (
        '<div class="tag-wrap" style="margin-bottom:10px;">'
        f'<span class="muted small">Cờ cảnh báo:</span> {flag_badges}</div>'
        if flag_badges
        else ""
    )
    empty_flagged_row = (
        '<tr><td colspan="11" class="muted">'
        "Không có kênh nào bị cờ cảnh báo nghiêm trọng.</td></tr>"
    )
    top_ch_rows = _render_channel_rows(
        (ch_scoring.get("top_channels") or [])[:15], show_flags=False
    )
    flagged_ch_rows = _render_channel_rows(
        (ch_scoring.get("flagged_channels") or [])[:12], show_flags=True
    )

    def _kv_badges(items: list[dict[str, Any]]) -> str:
        if not items:
            return '<span class="muted small">Chưa có dữ liệu</span>'
        return " ".join(
            render_badge(f"{item['name']}: {item['count']}", "neutral") for item in items
        )

    limits_html = ""
    if wh.get("platform_limits"):
        li = "".join(f"<li>{esc(item)}</li>" for item in wh["platform_limits"])
        limits_html = (
            '<div class="callout warn" style="margin-top:12px;">'
            "<strong>Các trường không thể phủ 100% do giới hạn nền tảng gốc:</strong>"
            f'<ul style="margin:6px 0 0 18px;padding:0;">{li}</ul></div>'
        )

    disc_stats = disc.get("stats") or {}
    disc_topics = (disc_stats.get("top_topics") or [])[:8] if isinstance(disc_stats, dict) else []
    disc_langs = (disc_stats.get("languages") or [])[:6] if isinstance(disc_stats, dict) else []
    disc_sources_list = []
    for src in (disc.get("sources") or [])[:15]:
        src_name = src.get("handle") or src.get("display_name") or src.get("canonical_id")
        src_tone = "good" if src.get("source_type") == "approved" else "neutral"
        src_badge = render_badge(str(src.get("source_type") or ""), src_tone)
        src_style = ((src.get("latest_assessment") or {}).get("style_summary") or "")[:90]
        disc_sources_list.append(
            f"""
        <tr>
          <td class="mono">{esc(src.get("platform") or "-")}</td>
          <td><strong>@{esc(src_name)}</strong></td>
          <td>{src_badge}</td>
          <td class="small muted">{esc(src_style)}</td>
        </tr>
        """
        )
    disc_sources_rows = "".join(disc_sources_list)

    disc_topic_badges = " ".join(
        render_badge(
            f"{t.get('topic') or t.get('label')}: {t.get('weight', t.get('count', ''))}",
            "accent",
        )
        for t in disc_topics
    )
    disc_lang_badges = " ".join(
        render_badge(f"lang:{lang.get('language') or lang.get('code')}", "neutral")
        for lang in disc_langs
    )
    if not disc.get("ok"):
        disc_body_html = (
            '<div class="callout warn" style="margin-top:10px;">'
            f"Không kết nối được Cloud Discovery API: {esc(disc.get('error'))}</div>"
        )
    else:
        disc_rev_text = (
            f"Revision: built {esc(disc.get('built_revision'))} / "
            f"source {esc(disc.get('source_revision'))} · "
            f"Cập nhật: {esc(disc.get('updated_at') or '-')}"
        )
        disc_empty = (
            '<tr><td colspan="4" class="muted">'
            "Chưa có nguồn kênh trong User_Taste_Sources.</td></tr>"
        )
        disc_body_html = f"""
      <p class="muted small">{disc_rev_text}</p>
      <div class="tag-wrap" style="margin-bottom:10px;">
        {disc_topic_badges} {disc_lang_badges}
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th>Nền tảng</th><th>Kênh nguồn</th><th>Trạng thái</th><th>Phong cách</th></tr>
          </thead>
          <tbody>{disc_sources_rows or disc_empty}</tbody>
        </table>
      </div>
      """

    sd_row_list = []
    for row in supply_demand:
        d_cls = "pos" if row["demand_score"] > 0 else ("neg" if row["demand_score"] < 0 else "")
        sig_str = str(row["signal"])
        sig_tone = (
            "warn" if "săn thêm" in sig_str else ("good" if "Gu mạnh" in sig_str else "neutral")
        )
        pos_neg = f"{esc(row['demand_positives'])}+ / {esc(row['demand_negatives'])}-"
        sd_row_list.append(
            f"""
        <tr>
          <td><strong>{esc(row["label"])}</strong></td>
          <td class="mono">{esc(row["supply_count"])} ({esc(row["supply_pct"])}%)</td>
          <td class="mono {d_cls}">{esc(_fmt_score(row["demand_score"]))}</td>
          <td class="mono small">{pos_neg}</td>
          <td>{render_badge(sig_str, sig_tone)}</td>
        </tr>
        """
        )
    sd_rows = "".join(sd_row_list)

    return f"""
    <div class="callout info">
      <strong>Loại Profile 2 — Warehouse &amp; Discovery Profile (Quản trị nguồn cung kho):</strong>
      Đại diện cho kho video đang sở hữu (<code>warehouse.sqlite3</code>) và hồ sơ săn kênh mới
      (<code>User_Taste_Sources</code> trên D1). Hoàn toàn tách biệt với hành vi lướt của từng
      Viewer trên <code>rub-web</code>.
    </div>

    <section class="grid">
      <div class="panel">
        <div class="muted">Tổng video trong kho</div>
        <div class="metric">{esc(wh.get("total_videos", 0))}</div>
        <div class="muted small">{esc(wh.get("distinct_creators", 0))} kênh nguồn khác nhau</div>
      </div>
      <div class="panel">
        <div class="muted">Đã phân loại AI</div>
        <div class="metric">{esc(wh.get("classified_count", 0))}</div>
        <div class="muted small">auto_v3: {esc(wh.get("auto_v3_count", 0))} · auto_v2: {
        esc(wh.get("auto_v2_count", 0))
    }</div>
      </div>
      <div class="panel">
        <div class="muted">Chưa phân loại / Chờ ASR</div>
        <div class="metric">{esc(wh.get("unclassified_count", 0))}</div>
        <div class="muted small">Đang chờ transcript: {esc(wh.get("pending_audio_count", 0))}</div>
      </div>
      <div class="panel">
        <div class="muted">Discovery Taste Profile</div>
        <div class="metric">{esc(disc.get("source_account_count", 0))} kênh</div>
        <div class="muted small">
          {
        render_badge("Cần rebuild", "warn")
        if disc.get("needs_rebuild")
        else (
            render_badge("Đã đồng bộ", "good")
            if disc.get("ok")
            else render_badge("Cloud offline", "bad")
        )
    }
          · 👎 Bỏ: {esc(disc.get("dismissed_count", 0))}
        </div>
      </div>
    </section>

    <section class="grid-2" style="margin-top:14px;">
      <div class="panel">
        <h2>Độ phủ siêu dữ liệu kho (Warehouse Coverage)</h2>
        <div class="stack">{"".join(cov_rows)}</div>
        {limits_html}
      </div>

      <div class="panel">
        <h2>Phân bổ kho theo Nền tảng, Hạng &amp; Định dạng</h2>
        <div class="subhead">Nền tảng</div>
        <div class="tag-wrap">{_kv_badges(wh.get("by_platform") or [])}</div>
        <div class="subhead" style="margin-top:12px;">Hạng chất lượng (Quality Grade)</div>
        <div class="tag-wrap">{_kv_badges(wh.get("by_grade") or [])}</div>
        <div class="subhead" style="margin-top:12px;">Loại âm thanh (Audio Type)</div>
        <div class="tag-wrap">{_kv_badges(wh.get("by_audio_type") or [])}</div>
        <div class="subhead" style="margin-top:12px;">
          Định dạng nội dung (Content Format · auto_v3)
        </div>
        <div class="tag-wrap">{_kv_badges(wh.get("by_format") or [])}</div>
      </div>
    </section>

    <section class="grid-2" style="margin-top:14px;">
      <div class="panel">
        <h2>Top Chủ đề trong kho</h2>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Chủ đề</th><th>Số video</th><th>Tỷ trọng</th></tr></thead>
            <tbody>{
        topic_rows or '<tr><td colspan="3" class="muted">Chưa có video phân loại.</td></tr>'
    }</tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <h2>Top Kênh trong kho</h2>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Kênh</th><th>Số video</th></tr></thead>
            <tbody>{
        creator_rows or '<tr><td colspan="2" class="muted">Chưa có dữ liệu.</td></tr>'
    }</tbody>
          </table>
        </div>
      </div>
    </section>

    <section class="panel" style="margin-top:14px;">
      <div class="row">
        <h2>🏆 Đánh giá Kênh 5 Trụ cột (Account Quality Score v2)</h2>
        <span class="muted small">
          {esc(ch_scoring.get("evaluated_channels", 0))}/{
        esc(ch_scoring.get("total_channels", 0))
    } kênh đủ mẫu ·
          P1 Quy mô/Fan · P2 Đồng đều · P3 Tương quan L-C-S · P4 Đồng nhất · P5 Giá trị
        </span>
      </div>
      <div class="tag-wrap" style="margin:8px 0;">{
        tier_badges or '<span class="muted small">Chưa đủ mẫu kênh</span>'
    }</div>
      {flag_badges_html}
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Hạng · Điểm</th>
              <th>Nền tảng</th>
              <th>Kênh</th>
              <th>Video</th>
              <th>Followers</th>
              <th>Med Likes</th>
              <th>P25/P50</th>
              <th>C/L</th>
              <th>S/L</th>
              <th>5 Trụ cột (P1·P2·P3·P4·P5)</th>
              <th>Chủ đề chính</th>
            </tr>
          </thead>
          <tbody>
            {
        top_ch_rows or '<tr><td colspan="11" class="muted">Chưa có kênh đủ mẫu đánh giá.</td></tr>'
    }
          </tbody>
        </table>
      </div>
      <div class="subhead" style="margin-top:14px;">⚠️ Kênh Cần Rà Soát (Red-Flag Audit)</div>
      <div class="table-wrap" style="margin-top:6px;">
        <table>
          <thead>
            <tr>
              <th>Hạng · Điểm</th>
              <th>Nền tảng</th>
              <th>Kênh</th>
              <th>Video</th>
              <th>Followers</th>
              <th>Med Likes</th>
              <th>P25/P50</th>
              <th>C/L</th>
              <th>S/L</th>
              <th>5 Trụ cột (P1·P2·P3·P4·P5)</th>
              <th>Cờ cảnh báo</th>
            </tr>
          </thead>
          <tbody>
            {flagged_ch_rows or empty_flagged_row}
          </tbody>
        </table>
      </div>
    </section>

    <section class="panel" style="margin-top:14px;">
      <div class="row">
        <h2>⚖️ Đối chiếu Supply (Kho) vs Demand (Viewer rub-web)</h2>
        <span class="muted small">Góc nhìn quản trị — không tự động trộn 2 hồ sơ</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Chủ đề</th>
              <th>Nguồn cung trong kho</th>
              <th>Điểm gu Viewer</th>
              <th>Tín hiệu (+/-)</th>
              <th>Gợi ý quản trị</th>
            </tr>
          </thead>
          <tbody>
            {sd_rows or '<tr><td colspan="5" class="muted">Chưa có dữ liệu đối chiếu.</td></tr>'}
          </tbody>
        </table>
      </div>
    </section>

    <section class="panel" style="margin-top:14px;">
      <div class="row">
        <h2>🧭 Discovery Taste Profile (Quản trị săn kênh mới)</h2>
        <form method="post" action="/api/discovery/rebuild" class="inline-form">
          <input type="hidden" name="csrf_token" value="{esc(csrf_token)}">
          <button type="submit" class="small">Sync / Rebuild Discovery Profile</button>
        </form>
      </div>
      {disc_body_html}
    </section>
    """


def _render_ops_tab(
    state: dict[str, Any], csrf_token: str, rub_web_url: str = "http://127.0.0.1:3220"
) -> str:
    totals = state["local"]["totals"]
    cloud = state["cloud"]
    profile = state["profile"]
    viewer = state.get("viewer") or {}
    runs = state["local"]["runs"][:12]
    sent_items = state["local"]["sent_items"][:30]
    failed_items = state["local"]["failed_items"][:20]
    profile_badge = (
        render_badge("Profile open", "good")
        if profile["running"]
        else render_badge("Profile closed")
    )
    platform_text = (
        ", ".join(f"{key}: {value}" for key, value in sorted(cloud["by_platform"].items()))
        or "none"
    )
    html_runs = "\n".join(
        f"""
        <tr>
          <td>{esc(run["run_id"])}</td>
          <td>{esc(run["crawl_items"])}</td>
          <td>{esc(run["sent"])}</td>
          <td>{esc(run["failed"])}</td>
          <td>{esc(run["timeouts"])}</td>
          <td>{esc(run["history"])}</td>
        </tr>
        """
        for run in runs
    )
    sent_rows: list[str] = []
    for item in sent_items:
        safe_url = safe_http_url(item.get("post_url"))
        post_link = (
            f'<a href="{esc(safe_url)}" target="_blank" rel="noreferrer">post</a>'
            if safe_url
            else '<span class="muted">-</span>'
        )
        mids = ", ".join(str(mid) for mid in item.get("telegram_message_ids", []))
        sent_rows.append(
            f"""
        <tr>
          <td>{esc(item.get("video_id"))}</td>
          <td>{esc(item.get("topic_name"))}</td>
          <td>{esc(item.get("thread_id"))}</td>
          <td>{esc(mids)}</td>
          <td>{post_link}</td>
        </tr>
        """
        )
    html_sent = "\n".join(sent_rows)
    html_failed = "\n".join(
        f"""
        <tr>
          <td>{esc(item.get("video_id"))}</td>
          <td>{esc(item.get("topic_name"))}</td>
          <td>{esc(item.get("error"))}</td>
        </tr>
        """
        for item in failed_items
    )

    return f"""
    <section class="grid">
      <div class="panel">
        <div class="muted">Sent videos (local runs)</div>
        <div class="metric">{esc(totals["sent_unique"])}</div>
        <div class="muted small">Unique IDs across {esc(len(state["local"]["runs"]))} runs</div>
      </div>
      <div class="panel">
        <div class="muted">Cloud targets</div>
        <div class="metric">{esc(cloud["targets"])}</div>
        <div class="muted small">{esc(platform_text)}</div>
      </div>
      <div class="panel">
        <div class="muted">Cloud sent history</div>
        <div class="metric">{esc(cloud["history"])}</div>
        <div class="muted small">{esc(cloud["error"] or "D1 Sent_History")}</div>
      </div>
      <div class="panel">
        <div class="muted">rub-web local server</div>
        <div class="metric">
          {
        render_badge("Online", "good") if viewer.get("online") else render_badge("Offline", "bad")
    }
        </div>
        <div class="muted small">
          {esc(rub_web_url)} · profile: {esc(viewer.get("activeUserId", "owner"))}
        </div>
      </div>

      <div class="panel span-2 stack">
        <div class="row">
          <h2>FeedControl Chrome Profile</h2>
          {profile_badge}
        </div>
        <div class="muted small">Path: <code>{esc(profile["path"])}</code></div>
        <div class="muted small">
          Cookies: {esc("yes" if profile["cookies"] else "no")} ·
          Login Data: {esc("yes" if profile["login_data"] else "no")}
        </div>
        <div class="btn-row">
          <form method="post" action="/api/profile/open" class="inline-form">
            <input type="hidden" name="csrf_token" value="{esc(csrf_token)}">
            <button type="submit" class="primary">Open Profile</button>
          </form>
          <form method="post" action="/api/profile/close" class="inline-form">
            <input type="hidden" name="csrf_token" value="{esc(csrf_token)}">
            <button type="submit">Close Profile</button>
          </form>
        </div>
      </div>

      <div class="panel span-2 stack">
        <h2>Recent Runs</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr><th>Run</th><th>Crawled</th><th>Sent</th><th>Failed</th><th>Timeout</th><th>History</th></tr>
            </thead>
            <tbody>{html_runs or '<tr><td colspan="6" class="muted">No runs yet</td></tr>'}</tbody>
          </table>
        </div>
      </div>

      <div class="panel span-4">
        <h2>Sent Videos (Latest 30)</h2>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Video ID</th><th>Topic</th><th>Thread</th>
                <th>Telegram Msg IDs</th><th>Link</th>
              </tr>
            </thead>
            <tbody>{
        html_sent or '<tr><td colspan="5" class="muted">No sent records in local runs</td></tr>'
    }</tbody>
          </table>
        </div>
      </div>

      <div class="panel span-4">
        <h2>Failed Delivery Records ({esc(totals["failed_unique"])})</h2>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Video ID</th><th>Topic</th><th>Error</th></tr></thead>
            <tbody>{
        html_failed or '<tr><td colspan="3" class="muted">No failed delivery records</td></tr>'
    }</tbody>
          </table>
        </div>
      </div>
    </section>
    """


def render_dashboard(
    state: dict,
    *,
    csrf_token: str = "",
    rub_web_url: str = "http://127.0.0.1:3220",
    csp_nonce: str = "",
) -> str:
    cloud = state["cloud"]
    profile = state["profile"]
    viewer = state.get("viewer") or {}
    active_tab = state.get("active_tab") or "viewer"
    selected_uid = str(viewer.get("selectedUserId") or viewer.get("activeUserId") or "owner")
    flash = str(state.get("flash") or "").strip()

    cloud_badge = (
        render_badge("Cloud OK", "good") if cloud["ok"] else render_badge("Cloud offline", "bad")
    )
    rub_badge = (
        render_badge("rub-web OK", "good")
        if viewer.get("online")
        else render_badge("rub-web offline", "warn")
    )
    chrome_badge = (
        render_badge("Chrome open", "good") if profile["running"] else render_badge("Chrome closed")
    )

    if active_tab == "warehouse":
        body_html = _render_warehouse_tab(state, csrf_token)
    elif active_tab == "ops":
        body_html = _render_ops_tab(state, csrf_token, rub_web_url)
    else:
        body_html = _render_viewer_tab(state, csrf_token)

    user_q = f"&user={urllib.parse.quote(selected_uid)}" if selected_uid else ""

    return f"""<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>FeedControl Control Center</title>
  <style>
    :root {{
      color-scheme: light;
      --bg: #f4f6f9;
      --panel: #ffffff;
      --subpanel: #f8fafc;
      --text: #111827;
      --muted: #64748b;
      --line: #e2e8f0;
      --good: #0f7a4f;
      --bad: #c62828;
      --warn: #b45309;
      --accent: #1d4ed8;
    }}
    * {{ box-sizing: border-box; }}
    body {{
      margin: 0;
      font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--bg);
      color: var(--text);
    }}
    header {{
      background: var(--panel);
      border-bottom: 1px solid var(--line);
      position: sticky;
      top: 0;
      z-index: 10;
    }}
    .header-inner {{
      max-width: 1280px;
      margin: 0 auto;
      padding: 14px 20px 0;
    }}
    .header-top {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
      padding-bottom: 12px;
    }}
    .tabs {{
      display: flex;
      gap: 6px;
      overflow-x: auto;
    }}
    .tab {{
      text-decoration: none;
      color: var(--muted);
      font-weight: 600;
      padding: 9px 14px;
      border-bottom: 2px solid transparent;
      white-space: nowrap;
    }}
    .tab:hover {{ color: var(--text); }}
    .tab.active {{
      color: var(--accent);
      border-bottom-color: var(--accent);
    }}
    h1 {{ margin: 0; font-size: 19px; letter-spacing: -0.01em; }}
    h2 {{ margin: 0 0 10px; font-size: 15px; }}
    h3 {{ margin: 0 0 8px; font-size: 13.5px; }}
    main {{ max-width: 1280px; margin: 0 auto; padding: 18px 20px 36px; }}
    .grid {{ display: grid; gap: 14px; grid-template-columns: repeat(4, minmax(0, 1fr)); }}
    .grid-2 {{ display: grid; gap: 14px; grid-template-columns: repeat(2, minmax(0, 1fr)); }}
    .grid-3 {{ display: grid; gap: 14px; grid-template-columns: repeat(3, minmax(0, 1fr)); }}
    .panel {{
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 10px;
      padding: 15px;
    }}
    .subpanel {{
      background: var(--subpanel);
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 12px;
    }}
    .profile-card {{
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 11px 12px;
      background: var(--subpanel);
      display: grid;
      gap: 6px;
    }}
    .profile-card.selected {{
      border-color: var(--accent);
      background: #eff6ff;
    }}
    .metric {{ font-size: 26px; font-weight: 700; margin: 4px 0; }}
    .muted {{ color: var(--muted); }}
    .small {{ font-size: 12.5px; }}
    .mono {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }}
    .strong {{ font-weight: 700; }}
    .pos {{ color: var(--good); }}
    .neg {{ color: var(--bad); }}
    .row {{
      display: flex; align-items: center; justify-content: space-between;
      gap: 10px; flex-wrap: wrap;
    }}
    .stack {{ display: grid; gap: 10px; }}
    .span-2 {{ grid-column: span 2; }}
    .span-4 {{ grid-column: span 4; }}
    .mini-stats {{ display: flex; gap: 12px; flex-wrap: wrap; font-size: 12.5px; }}
    .btn-row {{ display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }}
    .inline-form {{ display: inline; margin: 0; }}
    .tag-wrap {{ display: flex; gap: 6px; flex-wrap: wrap; }}
    .subhead {{
      font-size: 11.5px; font-weight: 700; text-transform: uppercase;
      letter-spacing: 0.04em; color: var(--muted); margin-bottom: 6px;
    }}
    .callout {{
      padding: 10px 13px;
      border-radius: 8px;
      font-size: 13px;
      margin-bottom: 14px;
      border: 1px solid var(--line);
    }}
    .callout.info {{ background: #eff6ff; border-color: #bfdbfe; color: #1e3a8a; }}
    .callout.warn {{ background: #fffbeb; border-color: #fde68a; color: #92400e; }}
    .callout.flash {{ background: #ecfdf5; border-color: #a7f3d0; color: #065f46; }}
    .badge {{
      display: inline-flex;
      align-items: center;
      min-height: 22px;
      padding: 2px 8px;
      border-radius: 999px;
      background: #e2e8f0;
      color: #334155;
      font-size: 11.5px;
      font-weight: 600;
      white-space: nowrap;
    }}
    .badge.good {{ background: #dcfce7; color: var(--good); }}
    .badge.bad {{ background: #fee2e2; color: var(--bad); }}
    .badge.warn {{ background: #fef3c7; color: var(--warn); }}
    .badge.accent {{ background: #dbeafe; color: var(--accent); }}
    button, .button {{
      appearance: none;
      border: 1px solid var(--line);
      background: #fff;
      color: var(--text);
      border-radius: 7px;
      padding: 7px 12px;
      font: 600 13px/1 inherit;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }}
    button.small, .button.small {{ padding: 5px 9px; font-size: 12px; }}
    button.primary, .button.primary {{
      background: var(--accent); border-color: var(--accent); color: #fff;
    }}
    button.danger {{ color: var(--bad); border-color: #fecaca; }}
    .field {{ display: grid; gap: 4px; font-size: 12.5px; font-weight: 600; }}
    .field input {{
      border: 1px solid var(--line);
      border-radius: 7px;
      padding: 7px 10px;
      font: 13.5px/1.3 inherit;
    }}
    .check-row {{ display: flex; align-items: center; gap: 8px; font-size: 13px; }}
    .bar-row {{ display: grid; gap: 3px; }}
    .bar-head {{ display: flex; justify-content: space-between; gap: 8px; font-size: 12.5px; }}
    .bar-label {{ overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 75%; }}
    .bar-track {{ height: 6px; background: #e2e8f0; border-radius: 999px; overflow: hidden; }}
    .bar-fill {{ height: 100%; border-radius: 999px; background: var(--accent); }}
    .bar-fill.pos {{ background: var(--good); }}
    .bar-fill.neg {{ background: var(--bad); }}
    .bar-fill.warn {{ background: #d97706; }}
    .table-wrap {{ overflow-x: auto; }}
    table {{ width: 100%; border-collapse: collapse; font-size: 13px; }}
    th, td {{
      text-align: left; padding: 8px 6px;
      border-bottom: 1px solid var(--line); vertical-align: top;
    }}
    th {{
      color: var(--muted); font-size: 11.5px; text-transform: uppercase;
      letter-spacing: 0.03em; white-space: nowrap;
    }}
    .cell-title {{ font-weight: 600; max-width: 340px; }}
    code {{ background: #eef2f7; padding: 1px 5px; border-radius: 4px; font-size: 12px; }}
    a {{ color: var(--accent); }}
    @media (max-width: 960px) {{
      .grid, .grid-2, .grid-3 {{ grid-template-columns: 1fr; }}
      .span-2, .span-4 {{ grid-column: span 1; }}
    }}
  </style>
</head>
<body>
  <header>
    <div class="header-inner">
      <div class="header-top">
        <div>
          <h1>FeedControl Control Center</h1>
          <div class="muted small">Local-only · Cập nhật {esc(state["generated_at"])}</div>
        </div>
        <div class="btn-row">
          {rub_badge}
          {cloud_badge}
          {chrome_badge}
          <a class="button small" href="{esc(safe_http_url(rub_web_url, "https://rub.mexxai.com"))}"
             target="_blank" rel="noreferrer">Mở rub-web ↗</a>
          <a class="button small" href="/?tab={esc(active_tab)}{user_q}&refresh=1">Làm mới</a>
        </div>
      </div>
      <nav class="tabs" aria-label="Phân khu quản trị">
        <a class="tab {"active" if active_tab == "viewer" else ""}"
           href="/?tab=viewer{user_q}">👤 Viewer Profiles (rub-web)</a>
        <a class="tab {"active" if active_tab == "warehouse" else ""}"
           href="/?tab=warehouse{user_q}">🗂 Warehouse &amp; Discovery</a>
        <a class="tab {"active" if active_tab == "ops" else ""}"
           href="/?tab=ops{user_q}">⚙️ Vận hành Runner</a>
      </nav>
    </div>
  </header>

  <main>
    {f'<div class="callout flash">{esc(flash)}</div>' if flash else ""}
    {body_html}
  </main>
  <script nonce="{esc(csp_nonce)}">
    document.addEventListener("submit", function (ev) {{
      var form = ev.target;
      if (form && form.dataset && form.dataset.confirm) {{
        if (!window.confirm(form.dataset.confirm)) {{
          ev.preventDefault();
        }}
      }}
    }});
  </script>
</body>
</html>
"""
