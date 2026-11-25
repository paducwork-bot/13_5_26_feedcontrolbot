"""Bounded metadata intake, conservative classification, discovery and lifecycle checks."""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import subprocess
import sys
import uuid
from collections import Counter
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote, urlsplit

from feedcrawler.config import REPO_ROOT, runner_chrome_profile_dir, runner_data_dir
from feedcrawler.sync_cloud import api_request
from feedcrawler.urls import classify_social_url

TAXONOMY = REPO_ROOT / "app/feedcontrol-cloud/src/taxonomy.json"
RULES = [
    ("education-english-learning", r"learn\s*english|học tiếng anh|hoctienganh|ielts|english (lesson|vocabulary|speaking|shadowing)|tienganh"),
    ("education-chinese-learning", r"learn\s*chinese|mandarin (lesson|learning)|học tiếng trung|hoctiengtrung|luyennghetiengtrung|comprehensible.*chinese|中文课|汉语教学"),
    ("technology-ai-tutorials", r"(chatgpt|gemini|claude|ai).*(hướng dẫn|tutorial|cách |prompt)|hướng dẫn.*(ai|chatgpt)"),
    ("technology-ai-news", r"(ai|chatgpt|gemini|claude).*(news|release|ra mắt|cập nhật)|tin tức ai"),
    ("culture-history", r"\bhistory\b|\bgeschichte\b|\bhistorisch\w*|lịch sử|历史|歷史"),
    ("entertainment-comedy", r"搞笑|comedy|tiểu phẩm|hài hước"),
    ("lifestyle-motivation", r"động lực|dongluc|motivation|cogangtungngay|励志"),
]


class AccessFailure(RuntimeError):
    def __init__(self, code: str, evidence: str = ""):
        self.code, self.evidence = code, evidence
        super().__init__(code)


def now():
    return datetime.now(UTC).isoformat()


def detect_language(caption: str):
    # Captions describe written content only. Never claim verified spoken language.
    if len(caption.strip()) < 40:
        return None
    try:
        from langdetect import DetectorFactory, detect_langs
        DetectorFactory.seed = 0
        candidates = detect_langs(re.sub(r"#[^\s]+|https?://\S+", " ", caption))
        if candidates and candidates[0].prob >= 0.95:
            code = candidates[0].lang
            return "zh" if code in {"zh-cn", "zh-tw"} else code if len(code) == 2 else None
    except Exception:
        pass
    return None


def classify(snapshot: dict, request_id: str):
    posts = sorted(snapshot["posts"], key=lambda p: p.get("published_at") or "", reverse=True)[:20]
    topic_counts, languages = Counter(), Counter()
    for p in posts:
        caption = p.get("caption") or ""
        content_text = re.sub(r"#[^\s]+|https?://\S+", " ", caption)
        matched = [topic for topic, pattern in RULES if re.search(pattern, content_text, re.I)]
        p["topic_id"] = matched[0] if len(matched) == 1 else None
        p["language"] = detect_language(caption)
        if p["topic_id"]:
            topic_counts[p["topic_id"]] += 1
        if p["language"]:
            languages[p["language"]] += 1
    tags = [key for key, n in topic_counts.most_common(3) if n >= 3]
    lang = [key for key, n in languages.most_common(2) if n >= 3]
    # Unknown captions stay in the denominator; low evidence causes abstention.
    score = round(100 * topic_counts.most_common(1)[0][1] / len(posts)) if posts and sum(topic_counts.values()) >= 5 else None
    return {
        "request_id": request_id, "platform": snapshot["platform"],
        "account_id": snapshot["account_id"], "profile_url": snapshot["profile_url"],
        "handle": snapshot.get("handle", ""), "display_name": snapshot.get("display_name", ""),
        "language": lang, "topics": tags, "consistency_score": score,
        "observed_at": snapshot["observed_at"], "latest_post_at": max((p["published_at"] for p in posts if p.get("published_at")), default=None),
        "followers": snapshot.get("followers"), "total_likes": snapshot.get("total_likes"),
        "evidence_summary": f"Caption-only rule assessment of {len(posts)} observed posts; {sum(topic_counts.values())} classifiable. Written language only; spoken language, accuracy and originality are unverified. Empty labels require manual evaluation.",
        "method_version": "conservative-rules.v1", "coverage": snapshot.get("coverage", "one_page_not_complete"),
        "posts": posts,
    }


def args_for(url):
    return SimpleNamespace(output_dir=str(runner_data_dir() / "_catalog"), profile_dir=str(runner_chrome_profile_dir()), debug_port=9490, timeout_seconds=120, dry_run=True)


async def shortvideo_snapshot(url: str, platform: str):
    from feedcrawler.platforms.direct_api import DirectClient, evaluate, post_id_from_url
    client = DirectClient(platform, url, args_for(url))
    try:
        await client.open()
        visible = evaluate(client.browser.cdp, "document.body.innerText") or ""
        if platform == "tiktok" and ("Couldn’t find this account" in visible or "Couldn't find this account" in visible):
            raise AccessFailure("not_found", "TikTok displayed its account-not-found page")
        resolved = client.browser.resolved_url
        post_id = post_id_from_url(resolved) or post_id_from_url(url)
        if post_id:
            author = (await client.content(post_id)).author
        else:
            key = "unique_id" if platform == "tiktok" else "sec_user_id"
            match = re.search(r"/@([^/]+)" if platform == "tiktok" else r"/user/([^/]+)", resolved)
            if not match:
                raise AccessFailure("unresolved_account")
            payload = await client.request(client.endpoints.AUTHOR_PROFILE, browser_fallback=True, **{key: match.group(1)})
            author = client.parser.parse_author(payload)
        native_id = author.uid if platform == "tiktok" else author.sec_uid
        if not native_id or not author.sec_uid:
            raise AccessFailure("unresolved_account")
        profile = f"https://www.tiktok.com/@{author.unique_id}" if platform == "tiktok" else f"https://www.douyin.com/user/{author.sec_uid}"
        key = "sec_uid" if platform == "tiktok" else "sec_user_id"
        payload = await client.request(client.endpoints.AUTHOR_POSTS, browser_fallback=True, **{key: author.sec_uid, "count": 20})
        page = client.parser.parse_author_posts(payload, fetched_at=datetime.now(UTC))
        posts = []
        for content in page.items:
            if content.author.sec_uid != author.sec_uid:
                continue
            stats = content.stats
            posts.append({"post_id": content.content_id, "post_url": content.web_url or f"{profile}/video/{content.content_id}", "published_at": content.created_at.isoformat() if content.created_at else None, "caption": content.title[:6000], "views": stats.play_count if stats else None, "likes": stats.digg_count if stats else None, "shares": stats.share_count if stats else None, "comments": stats.comment_count if stats else None})
        if not posts:
            raise AccessFailure("no_visible_posts")
        return {"platform": platform, "account_id": str(native_id), "profile_url": profile, "handle": author.unique_id or "", "display_name": author.nickname or "", "followers": author.stats.follower_count if author.stats else None, "total_likes": author.stats.total_digg if author.stats else None, "posts": posts, "observed_at": now(), "coverage": "complete_visible_profile" if ((payload.get("hasMore") is False or payload.get("has_more") == 0) and all(p.get("published_at") for p in posts)) else "one_profile_page_not_complete"}
    finally:
        await client.close()


class QuietLogger:
    def debug(self, msg): pass
    def warning(self, msg): pass
    def error(self, msg): pass


def extract(url: str, flat=True, limit=10):
    import yt_dlp
    options = {"skip_download": True, "extract_flat": "in_playlist" if flat else False, "playlistend": limit, "quiet": True, "logger": QuietLogger(), "socket_timeout": 12, "retries": 1, "extractor_retries": 1, "cachedir": False, "ignore_no_formats_error": True, "js_runtimes": {"node": {}}}
    try:
        with yt_dlp.YoutubeDL(options) as ydl:
            return ydl.extract_info(url, download=False)
    except Exception:
        raise AccessFailure("extractor_access_error") from None


def longvideo_snapshot(url: str, platform: str):
    info = extract(url, flat=True)
    first = next(iter(info.get("entries") or [info]), None)
    if not first:
        raise AccessFailure("no_visible_posts")
    if not info.get("channel_id") and not info.get("uploader_id"):
        info = extract(first.get("url") or first.get("webpage_url") or url, flat=False)
    native_id = info.get("channel_id") if platform == "youtube" else info.get("uploader_id")
    if not native_id:
        raise AccessFailure("unresolved_account")
    profile = f"https://www.youtube.com/channel/{native_id}" if platform == "youtube" else f"https://space.bilibili.com/{native_id}"
    entries = []
    for suffix in (["/videos", "/shorts"] if platform == "youtube" else ["/video"]):
        try:
            page = extract(profile + suffix, limit=10)
            entries.extend(page.get("entries") or [])
        except AccessFailure:
            continue
    posts = []
    seen = set()
    for entry in entries[:20]:
        if not entry or entry.get("id") in seen:
            continue
        ref = entry.get("url") or entry.get("webpage_url")
        if not ref or classify_social_url(ref) != platform:
            continue
        seen.add(entry.get("id"))
        # Resolve dates before ordering; a pinned item is not assumed newest.
        try:
            detail = extract(ref, flat=False)
        except AccessFailure:
            detail = entry
        creator = detail.get("channel_id") if platform == "youtube" else detail.get("uploader_id")
        if creator and str(creator) != str(native_id):
            continue
        date = detail.get("timestamp")
        published = datetime.fromtimestamp(date, UTC).isoformat() if date else (datetime.strptime(detail["upload_date"], "%Y%m%d").replace(tzinfo=UTC).isoformat() if detail.get("upload_date") else None)
        posts.append({"post_id": str(detail.get("id") or entry["id"]), "post_url": ref, "published_at": published, "caption": ((detail.get("title") or "") + "\n" + (detail.get("description") or ""))[:6000], "views": detail.get("view_count"), "likes": detail.get("like_count"), "shares": None, "comments": detail.get("comment_count")})
    if not posts:
        raise AccessFailure("no_visible_posts")
    return {"platform": platform, "account_id": str(native_id), "profile_url": profile, "handle": info.get("uploader_id") or "", "display_name": info.get("channel") or info.get("uploader") or "", "followers": info.get("channel_follower_count"), "total_likes": None, "posts": posts, "observed_at": now(), "coverage": "bounded_profile_pages_not_complete"}


def collect(url: str):
    platform = classify_social_url(url)
    if platform in {"tiktok", "douyin"}:
        return asyncio.run(shortvideo_snapshot(url, platform))
    if platform in {"youtube", "bilibili"}:
        return longvideo_snapshot(url, platform)
    raise AccessFailure("unsupported_platform")


async def search_shortvideo(platform, keyword):
    from feedcrawler.platforms.direct_api import DirectClient
    origin = f"https://www.{platform}.com/"
    client = DirectClient(platform, origin, args_for(origin))
    try:
        await client.open()
        if platform == "tiktok":
            payload = await client.request(client.endpoints.SEARCH_POSTS, browser_fallback=True, keyword=keyword, count=20)
            page = client.parser.parse_search_posts(payload, fetched_at=datetime.now(UTC))
            return list(dict.fromkeys(f"https://www.tiktok.com/@{p.author.unique_id}" for p in page.items if p.author.unique_id))[:20]
        params = client.params.base_params(client.params.profile_for(client.identity.fingerprint))
        params.update(keyword=keyword, search_channel="aweme_video_web", offset="0", count="20", search_source="normal_search")
        data = client.browser.fetch_profile_api({"url": origin + "aweme/v1/web/search/item/", "params": params})
        if not isinstance(data, dict) or not isinstance(data.get("data"), list):
            raise AccessFailure("search_access_error")
        urls = []
        for item in data["data"]:
            author = (item.get("aweme_info") or {}).get("author") or {}
            if author.get("sec_uid"):
                urls.append(f"https://www.douyin.com/user/{author['sec_uid']}")
        return list(dict.fromkeys(urls))[:20]
    finally:
        await client.close()


def search(platform, keywords):
    if platform in {"tiktok", "douyin"}:
        return asyncio.run(search_shortvideo(platform, keywords))
    data = extract(("ytsearch20:" if platform == "youtube" else "bilisearch20:") + keywords, flat=True, limit=20)
    urls = []
    for entry in data.get("entries") or []:
        if not entry:
            continue
        url = entry.get("channel_url") or entry.get("uploader_url") or entry.get("url")
        if url and classify_social_url(url) == platform:
            urls.append(url)
    return list(dict.fromkeys(urls))[:20]


def bounded(operation, value):
    folder = runner_data_dir() / "_catalog"
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"task-{uuid.uuid4()}.json"
    try:
        result = subprocess.run([sys.executable, "-m", "feedcrawler.account_pools", operation, json.dumps(value), str(path)], capture_output=True, timeout=600, check=False)
        if result.returncode != 0 or not path.exists():
            raise AccessFailure("collector_process_failed")
        payload = json.loads(path.read_text())
        if payload.get("error"):
            raise AccessFailure(payload["error"], payload.get("evidence", ""))
        return payload["result"]
    except subprocess.TimeoutExpired:
        raise AccessFailure("collector_timeout") from None
    finally:
        path.unlink(missing_ok=True)


def run_cycle(max_jobs=3, maintenance=False):
    report = {"jobs": [], "checks": [], "discovery": []}
    folder = runner_data_dir() / "_catalog/jobs"
    folder.mkdir(parents=True, exist_ok=True)
    if maintenance:
        for policy in api_request("GET", "/api/catalog/discovery"):
            if policy.get("last_run_at") and (datetime.now(UTC) - datetime.fromisoformat(policy["last_run_at"])).total_seconds() < 86400:
                continue
            error = None
            try:
                urls = bounded("search", [policy["platform"], policy["keywords"]])
            except AccessFailure as exc:
                urls, error = [], exc.code
            api_request("POST", f"/api/catalog/discovery/{quote(policy['policy_id'], safe='')}", {"urls": urls, "error_code": error})
            report["discovery"].append({"policy_id": policy["policy_id"], "found": len(urls), "error": error})
        for target in api_request("GET", "/api/catalog/checks/due")[:5]:
            url = target["profile_url"]
            record = {"check_id": str(uuid.uuid4()), "profile_url": url, "observed_at": now(), "latest_post_at": None, "complete": False}
            try:
                snapshot = bounded("collect", url)
                record.update(complete=snapshot.get("coverage")=="complete_visible_profile", access_status="accessible", evidence="Profile resolved and creator post metadata observed", latest_post_at=max((p["published_at"] for p in snapshot["posts"] if p.get("published_at")), default=None))
            except AccessFailure as exc:
                record.update(access_status="not_found" if exc.code == "not_found" else "access_error", evidence=exc.evidence or exc.code)
            report["checks"].append(api_request("POST", "/api/catalog/checks", record))
    for _ in range(max_jobs):
        job = api_request("POST", "/api/catalog/jobs/claim", {})
        if not job:
            break
        finish = {"claim_token": job["claim_token"], "status": "failed", "error_code": None}
        key = hashlib.sha256(job["job_id"].encode()).hexdigest()
        artifact = folder / f"{key}.json"
        try:
            if artifact.exists():
                assessment = json.loads(artifact.read_text())
            else:
                snapshot = bounded("collect", job["source_url"])
                assessment = classify(snapshot, str(uuid.uuid5(uuid.NAMESPACE_URL, job["job_id"])))
                artifact.write_text(json.dumps(assessment, ensure_ascii=False, indent=2) + "\n")
            result = api_request("POST", "/api/catalog/assessments", assessment)
            finish.update(status="completed", review_id=result["review_id"])
            if job["source"] == "discovery" and job.get("policy_id"):
                api_request("POST", f"/api/catalog/discovery/{quote(job['policy_id'], safe='')}/auto-approve", {"review_id": result["review_id"]})
        except AccessFailure as exc:
            finish["error_code"] = exc.code
        except Exception as exc:
            finish["error_code"] = type(exc).__name__
        api_request("POST", f"/api/catalog/jobs/{quote(job['job_id'], safe='')}/finish", finish)
        report["jobs"].append({"job_id": job["job_id"], "status": finish["status"], "error_code": finish["error_code"]})
    api_request("POST", "/api/catalog/notify", {})
    return report


if __name__ == "__main__":
    operation, value, output = sys.argv[1:4]
    try:
        result = collect(json.loads(value)) if operation == "collect" else search(*json.loads(value))
        payload = {"result": result}
    except AccessFailure as error:
        payload = {"error": error.code, "evidence": error.evidence}
    except Exception as error:
        payload = {"error": type(error).__name__}
    Path(output).write_text(json.dumps(payload, ensure_ascii=False) + "\n")
