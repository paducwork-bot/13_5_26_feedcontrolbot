#!/usr/bin/env python3

from __future__ import annotations

import argparse
import base64
import datetime
import json
import math
import time
import urllib.request
from dataclasses import dataclass
from pathlib import Path


CAPTCHA_STATE_SCRIPT = r"""
(() => {
  const clean = value => String(value || '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
  const markerPattern = [
    'captcha',
    'verify',
    'verification',
    '安全验证',
    '请完成验证',
    '请完成下列验证',
    '拖动滑块',
    '拖动完成上方拼图',
    '按住左边按钮拖动',
    '向右滑动',
    'secsdk',
    '滑块'
  ].join('|');
  const markerRegex = new RegExp(markerPattern, 'i');
  const visible = element => {
    if (!element || !element.getBoundingClientRect) return false;
    const rect = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    return (
      rect.width > 8 &&
      rect.height > 8 &&
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < window.innerHeight * 2 &&
      rect.left < window.innerWidth * 2 &&
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      Number(style.opacity || 1) > 0
    );
  };
  const rectInfo = element => {
    const rect = element.getBoundingClientRect();
    return {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height)
    };
  };
  const elementText = element => clean([
    element.tagName,
    element.id,
    element.getAttribute?.('class'),
    element.getAttribute?.('aria-label'),
    element.getAttribute?.('title'),
    element.getAttribute?.('alt'),
    element.getAttribute?.('role'),
    element.innerText
  ].filter(Boolean).join(' '));
  const all = Array.from(document.querySelectorAll('body *')).slice(0, 5000);
  const marked = all
    .filter(element => visible(element) && markerRegex.test(elementText(element)))
    .slice(0, 40);
  const images = Array.from(document.images)
    .filter(visible)
    .map((element, index) => ({
      index,
      src: element.currentSrc || element.src || '',
      text: elementText(element).slice(0, 300),
      rect: rectInfo(element)
    }))
    .filter(item => (
      markerRegex.test(`${item.src} ${item.text}`) ||
      (item.rect.width >= 120 && item.rect.height >= 50)
    ))
    .slice(0, 30);
  const sliders = all
    .filter(visible)
    .filter(element => {
      const rect = element.getBoundingClientRect();
      const text = elementText(element);
      return (
        markerRegex.test(text) ||
        /slider|drag|slide|range/i.test(text) ||
        (
          rect.width >= 20 &&
          rect.width <= 120 &&
          rect.height >= 20 &&
          rect.height <= 120 &&
          element.matches?.('button,[role="button"],[aria-valuenow],input[type="range"]')
        )
      );
    })
    .map((element, index) => ({
      index,
      text: elementText(element).slice(0, 300),
      rect: rectInfo(element)
    }))
    .slice(0, 30);
  const bodyText = clean(document.body?.innerText || '').slice(0, 2000);
  const title = document.title || '';
  const hasTitleMarker = title.includes('验证码中间页');
  const hasTextMarker = markerRegex.test(`${title}\n${bodyText}`);
  return {
    present: Boolean(
      hasTitleMarker ||
      hasTextMarker ||
      marked.length ||
      images.some(item => markerRegex.test(`${item.src} ${item.text}`)) ||
      sliders.some(item => markerRegex.test(item.text))
    ),
    url: location.href,
    title,
    textPreview: bodyText,
    captchaElements: marked.map((element, index) => ({
      index,
      text: elementText(element).slice(0, 300),
      rect: rectInfo(element)
    })),
    images,
    sliders
  };
})()
"""


SLIDER_SOLVE_SCRIPT = r"""
(async () => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const waitImage = async img => {
    for (let index = 0; index < 50; index++) {
      if (img && img.complete && img.naturalWidth > 0) return;
      await sleep(100);
    }
  };
  const rect = element => {
    const value = element.getBoundingClientRect();
    return {
      x: value.x,
      y: value.y,
      width: value.width,
      height: value.height
    };
  };
  const images = Array.from(document.images);
  const bg = images.find(img => img.naturalWidth >= 300 && img.naturalHeight >= 150);
  const piece = images.find(
    img => img !== bg && img.naturalWidth <= 180 && img.naturalHeight <= 180
  );
  const dragElement = document.querySelector(
    '.captcha-slider-btn, .captcha-slider .dragger-item, [class*="slider-btn"], ' +
    '.captcha-verify-image-slide, .captcha-verify_img_slide, .actionImg'
  );
  if (!bg || !piece || !dragElement) {
    return {
      ok: false,
      error: 'missing bg/piece/drag element',
      imageCount: images.length
    };
  }

  await waitImage(bg);
  await waitImage(piece);
  const bgRect = rect(bg);
  const pieceRect = rect(piece);
  const dragRect = rect(dragElement);
  const scaleX = bg.naturalWidth / bgRect.width;
  const scaleY = bg.naturalHeight / bgRect.height;
  const pieceW = Math.max(1, Math.round(pieceRect.width * scaleX));
  const pieceH = Math.max(1, Math.round(pieceRect.height * scaleY));
  const y = Math.max(
    0,
    Math.min(bg.naturalHeight - pieceH, Math.round((pieceRect.y - bgRect.y) * scaleY))
  );

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', {willReadFrequently: true});
  const draw = (img, width, height) => {
    canvas.width = width;
    canvas.height = height;
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    return ctx.getImageData(0, 0, width, height).data;
  };
  const bgData = draw(bg, bg.naturalWidth, bg.naturalHeight);
  const pieceData = draw(piece, pieceW, pieceH);
  const gray = (data, offset) => (
    0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2]
  );
  const bgW = bg.naturalWidth;
  const bgH = bg.naturalHeight;
  const bgEdge = new Float32Array(bgW * bgH);

  for (let yy = 1; yy < bgH - 1; yy++) {
    for (let xx = 1; xx < bgW - 1; xx++) {
      const gx =
        -gray(bgData, ((yy - 1) * bgW + xx - 1) * 4) +
        gray(bgData, ((yy - 1) * bgW + xx + 1) * 4) -
        2 * gray(bgData, (yy * bgW + xx - 1) * 4) +
        2 * gray(bgData, (yy * bgW + xx + 1) * 4) -
        gray(bgData, ((yy + 1) * bgW + xx - 1) * 4) +
        gray(bgData, ((yy + 1) * bgW + xx + 1) * 4);
      const gy =
        -gray(bgData, ((yy - 1) * bgW + xx - 1) * 4) -
        2 * gray(bgData, ((yy - 1) * bgW + xx) * 4) -
        gray(bgData, ((yy - 1) * bgW + xx + 1) * 4) +
        gray(bgData, ((yy + 1) * bgW + xx - 1) * 4) +
        2 * gray(bgData, ((yy + 1) * bgW + xx) * 4) +
        gray(bgData, ((yy + 1) * bgW + xx + 1) * 4);
      bgEdge[yy * bgW + xx] = Math.sqrt(gx * gx + gy * gy);
    }
  }

  const boundary = [];
  const mask = new Uint8Array(pieceW * pieceH);
  for (let yy = 0; yy < pieceH; yy++) {
    for (let xx = 0; xx < pieceW; xx++) {
      const offset = (yy * pieceW + xx) * 4;
      const alpha = pieceData[offset + 3];
      const rgb = pieceData[offset] + pieceData[offset + 1] + pieceData[offset + 2];
      mask[yy * pieceW + xx] = alpha > 20 && rgb > 20 ? 1 : 0;
    }
  }
  for (let yy = 1; yy < pieceH - 1; yy++) {
    for (let xx = 1; xx < pieceW - 1; xx++) {
      if (!mask[yy * pieceW + xx]) continue;
      if (
        !mask[yy * pieceW + xx - 1] ||
        !mask[yy * pieceW + xx + 1] ||
        !mask[(yy - 1) * pieceW + xx] ||
        !mask[(yy + 1) * pieceW + xx]
      ) {
        boundary.push([xx, yy]);
      }
    }
  }

  const scores = [];
  const minX = Math.round(20 * scaleX);
  const maxX = bgW - pieceW - 2;
  for (let x = minX; x <= maxX; x++) {
    let sum = 0;
    let count = 0;
    for (const [px, py] of boundary) {
      const bx = x + px;
      const by = y + py;
      if (bx <= 0 || bx >= bgW - 1 || by <= 0 || by >= bgH - 1) continue;
      sum += bgEdge[by * bgW + bx];
      count++;
    }
    scores.push({x, score: count ? sum / count : 0});
  }
  scores.sort((left, right) => right.score - left.score);
  const best = scores[0] || {x: 0, score: 0};
  return {
    ok: true,
    bestX: best.x,
    score: best.score,
    cssDistance: Math.max(0, best.x / scaleX),
    y,
    scaleX,
    scaleY,
    bgNatural: {width: bg.naturalWidth, height: bg.naturalHeight},
    bgRect,
    pieceRect,
    dragRect,
    pieceSize: {width: pieceW, height: pieceH},
    boundaryPoints: boundary.length,
    topScores: scores.slice(0, 8)
  };
})()
"""


@dataclass(frozen=True)
class PuzzleMatch:
    x: int
    y: int
    score: float
    output_image_path: str = ""


@dataclass(frozen=True)
class CaptchaHandlingResult:
    present: bool
    resolved: bool
    timed_out: bool
    artifact_paths: dict[str, str]


class PuzzleCaptchaSolver:
    """Solve a local slider puzzle pair by matching the cutout against the background."""

    def __init__(
        self,
        gap_image_path,
        bg_image_path,
        output_image_path=None,
        canny_threshold_1=100,
        canny_threshold_2=200,
        white_threshold=245,
    ):
        self.gap_image_path = str(gap_image_path)
        self.bg_image_path = str(bg_image_path)
        self.output_image_path = str(output_image_path or "")
        self.canny_threshold_1 = int(canny_threshold_1)
        self.canny_threshold_2 = int(canny_threshold_2)
        self.white_threshold = int(white_threshold)

    @staticmethod
    def _cv2():
        try:
            import cv2
        except ImportError as error:
            raise RuntimeError(
                "OpenCV chua duoc cai. Cai dependency bang: pip install opencv-python-headless"
            ) from error
        return cv2

    def _read_image(self, image):
        cv2 = self._cv2()
        if isinstance(image, (str, Path)):
            img = cv2.imread(str(image), cv2.IMREAD_UNCHANGED)
            if img is None:
                raise FileNotFoundError(f"Khong doc duoc anh captcha: {image}")
            return img
        return image.copy()

    def remove_whitespace(self, image):
        """Crop blank/transparent borders around the puzzle piece."""
        img = self._read_image(image)
        if len(img.shape) == 2:
            mask = img < self.white_threshold
        elif img.shape[2] == 4:
            alpha = img[:, :, 3]
            bgr = img[:, :, :3]
            mask = (alpha > 0) & (bgr.max(axis=2) < self.white_threshold)
        else:
            channel_range = img.max(axis=2) - img.min(axis=2)
            not_white = img.max(axis=2) < self.white_threshold
            mask = (channel_range > 0) | not_white

        if not mask.any():
            return img

        rows, cols = mask.nonzero()
        return img[int(rows.min()) : int(rows.max()) + 1, int(cols.min()) : int(cols.max()) + 1]

    def apply_edge_detection(self, img):
        """Apply Canny edge detection before template matching."""
        cv2 = self._cv2()
        if len(img.shape) == 2:
            grayscale_img = img
        elif img.shape[2] == 4:
            grayscale_img = cv2.cvtColor(img, cv2.COLOR_BGRA2GRAY)
        else:
            grayscale_img = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        edges = cv2.Canny(grayscale_img, self.canny_threshold_1, self.canny_threshold_2)
        return cv2.cvtColor(edges, cv2.COLOR_GRAY2BGR)

    def _to_match_image(self, img):
        cv2 = self._cv2()
        if len(img.shape) == 2:
            return img
        if img.shape[2] == 4:
            return cv2.cvtColor(img, cv2.COLOR_BGRA2GRAY)
        return cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)

    def match_position(self, slide_pic, background_pic):
        """Return the best-matched x/y coordinate and confidence score."""
        cv2 = self._cv2()
        slide = self._to_match_image(slide_pic)
        background = self._to_match_image(background_pic)
        tpl_height, tpl_width = slide.shape[:2]
        bg_height, bg_width = background.shape[:2]
        if tpl_width > bg_width or tpl_height > bg_height:
            raise ValueError("Anh puzzle lon hon anh nen, khong the matchTemplate.")

        result = cv2.matchTemplate(background, slide, cv2.TM_CCOEFF_NORMED)
        _, max_val, _, max_loc = cv2.minMaxLoc(result)
        top_left = max_loc
        bottom_right = (top_left[0] + tpl_width, top_left[1] + tpl_height)

        if self.output_image_path:
            output_path = Path(self.output_image_path)
            output_path.parent.mkdir(parents=True, exist_ok=True)
            debug_img = background_pic.copy()
            if len(debug_img.shape) == 2:
                debug_img = cv2.cvtColor(debug_img, cv2.COLOR_GRAY2BGR)
            elif debug_img.shape[2] == 4:
                debug_img = cv2.cvtColor(debug_img, cv2.COLOR_BGRA2BGR)
            cv2.rectangle(debug_img, top_left, bottom_right, (0, 0, 255), 2)
            cv2.imwrite(str(output_path), debug_img)

        return PuzzleMatch(
            x=int(top_left[0]),
            y=int(top_left[1]),
            score=float(max_val),
            output_image_path=self.output_image_path,
        )

    def find_position_of_slide(self, slide_pic, background_pic):
        """Compatibility wrapper matching the original sample code."""
        return self.match_position(slide_pic, background_pic).x

    def solve(self):
        gap_image = self.remove_whitespace(self.gap_image_path)
        edge_detected_gap = self.apply_edge_detection(gap_image)
        bg_image = self._read_image(self.bg_image_path)
        edge_detected_bg = self.apply_edge_detection(bg_image)
        return self.match_position(edge_detected_gap, edge_detected_bg)

    def discern(self):
        """Compatibility wrapper matching the original sample code."""
        return self.solve().x


def _evaluate(cdp, script, await_promise=False):
    result = cdp.call(
        "Runtime.evaluate",
        {
            "expression": script,
            "awaitPromise": await_promise,
            "returnByValue": True,
        },
    )
    return result.get("result", {}).get("value")


def get_captcha_state(cdp):
    value = _evaluate(cdp, CAPTCHA_STATE_SCRIPT)
    return value if isinstance(value, dict) else {"present": False}


def page_has_captcha(cdp):
    return bool(get_captcha_state(cdp).get("present"))


def capture_page_screenshot(cdp, output_path):
    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    result = cdp.call("Page.captureScreenshot", {"format": "png", "fromSurface": True})
    data = result.get("data", "")
    if not data:
        raise RuntimeError("Chrome DevTools khong tra ve screenshot data.")
    output_path.write_bytes(base64.b64decode(data))
    return str(output_path)


def save_captcha_debug(cdp, output_dir, prefix="douyin_captcha"):
    output_dir = Path(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    screenshot_path = output_dir / f"{prefix}_{stamp}.png"
    state = get_captcha_state(cdp)
    screenshot_error = ""

    try:
        capture_page_screenshot(cdp, screenshot_path)
    except Exception as error:
        screenshot_error = str(error)

    payload = {
        "createdAt": datetime.datetime.now().isoformat(timespec="seconds"),
        "state": state,
        "screenshot": str(screenshot_path) if screenshot_path.exists() else "",
        "screenshotError": screenshot_error,
    }
    state_path = output_dir / f"{prefix}_{stamp}.json"
    state_path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return {
        "state": str(state_path),
        "screenshot": payload["screenshot"],
    }


def _devtools_pages(debug_port, timeout=2):
    url = f"http://127.0.0.1:{int(debug_port)}/json/list"
    with urllib.request.urlopen(url, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def _wait_for_captcha_iframe_target(debug_port, timeout_seconds=30):
    deadline = time.time() + int(timeout_seconds)
    while time.time() < deadline:
        for item in _devtools_pages(debug_port):
            if item.get("type") == "iframe" and "captcha" in item.get("url", ""):
                return item
        time.sleep(0.5)
    return {}


def _captcha_iframe_rect(cdp):
    value = _evaluate(
        cdp,
        r"""
(() => {
  const iframe = Array.from(document.querySelectorAll('iframe'))
    .find(item => (item.src || '').includes('captcha'));
  if (!iframe) return null;
  const rect = iframe.getBoundingClientRect();
  return {
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    src: iframe.src
  };
})()
""",
    )
    return value if isinstance(value, dict) else {}


def _dispatch_drag(cdp, start_x, start_y, distance):
    cdp.call("Page.bringToFront")
    cdp.call("Input.dispatchMouseEvent", {"type": "mouseMoved", "x": start_x, "y": start_y})
    cdp.call(
        "Input.dispatchMouseEvent",
        {
            "type": "mousePressed",
            "x": start_x,
            "y": start_y,
            "button": "left",
            "clickCount": 1,
        },
    )
    steps = 34
    for index in range(1, steps + 1):
        progress = index / steps
        ease = 1 - (1 - progress) * (1 - progress)
        x = start_x + distance * ease
        y = start_y + math.sin(progress * math.pi * 3) * 1.2
        cdp.call(
            "Input.dispatchMouseEvent",
            {
                "type": "mouseMoved",
                "x": x,
                "y": y,
                "button": "left",
                "buttons": 1,
            },
        )
        time.sleep(0.018 + (0.012 if index % 7 == 0 else 0))
    cdp.call(
        "Input.dispatchMouseEvent",
        {
            "type": "mouseReleased",
            "x": start_x + distance,
            "y": start_y,
            "button": "left",
            "clickCount": 1,
        },
    )


def try_solve_douyin_slider_captcha(cdp, debug_port, debug_dir=None):
    """Best-effort slider captcha solve using image pixels from the captcha iframe."""
    target = _wait_for_captcha_iframe_target(debug_port)
    if not target:
        return {"ok": False, "resolved": False, "error": "captcha iframe target not found"}

    iframe_cdp = cdp.__class__(target["webSocketDebuggerUrl"])
    try:
        solve = {}
        deadline = time.time() + 25
        while time.time() < deadline:
            solve = iframe_cdp.call(
                "Runtime.evaluate",
                {
                    "expression": SLIDER_SOLVE_SCRIPT,
                    "awaitPromise": True,
                    "returnByValue": True,
                },
            ).get("result", {}).get("value")
            if isinstance(solve, dict) and solve.get("ok"):
                break
            time.sleep(1)
    finally:
        iframe_cdp.close()

    if not isinstance(solve, dict):
        solve = {"ok": False, "error": "captcha iframe solver returned no object"}

    iframe_rect = _captcha_iframe_rect(cdp)
    solve_payload = {"target": target, "iframeRect": iframe_rect, "solve": solve}
    if debug_dir:
        output_dir = Path(debug_dir() if callable(debug_dir) else debug_dir)
        output_dir.mkdir(parents=True, exist_ok=True)
        (output_dir / "douyin_captcha_solve.json").write_text(
            json.dumps(solve_payload, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )

    if not solve.get("ok") or not iframe_rect:
        return {"ok": False, "resolved": False, **solve_payload}

    drag_rect = solve.get("dragRect") or {}
    start_x = iframe_rect["x"] + drag_rect["x"] + drag_rect["width"] / 2
    start_y = iframe_rect["y"] + drag_rect["y"] + drag_rect["height"] / 2
    distance = float(solve.get("cssDistance") or 0)
    if distance <= 0:
        return {"ok": False, "resolved": False, "error": "invalid drag distance", **solve_payload}

    _dispatch_drag(cdp, start_x, start_y, distance)
    time.sleep(8)
    after_state = get_captcha_state(cdp)
    resolved = not after_state.get("present")
    result = {
        "ok": True,
        "resolved": resolved,
        "start": {"x": start_x, "y": start_y},
        "distance": distance,
        "afterState": after_state,
        **solve_payload,
    }
    if debug_dir:
        output_dir = Path(debug_dir() if callable(debug_dir) else debug_dir)
        (output_dir / "douyin_captcha_solve_after.json").write_text(
            json.dumps(result, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
    return result


def wait_for_manual_resolution(cdp, timeout_seconds, poll_seconds=3):
    deadline = time.time() + int(timeout_seconds)
    while time.time() < deadline:
        time.sleep(max(1, int(poll_seconds)))
        if not page_has_captcha(cdp):
            return True
    return False


def handle_douyin_captcha_if_present(
    cdp,
    timeout_seconds=120,
    debug_dir=None,
    debug_port=None,
    auto_solve=True,
):
    if timeout_seconds <= 0 or not page_has_captcha(cdp):
        return CaptchaHandlingResult(
            present=False,
            resolved=False,
            timed_out=False,
            artifact_paths={},
        )

    print("\n===== DOUYIN CAPTCHA =====\n")
    print(
        "Douyin dang hien captcha. Hay giai trong cua so Chrome dang mo; "
        "crawler se tu tiep tuc khi captcha bien mat."
    )

    artifacts = {}
    target_debug_dir = None
    if debug_dir:
        try:
            target_debug_dir = debug_dir() if callable(debug_dir) else debug_dir
            artifacts = save_captcha_debug(cdp, target_debug_dir)
            if artifacts.get("state"):
                print(f"Da luu captcha debug: {artifacts['state']}")
            if artifacts.get("screenshot"):
                print(f"Da luu captcha screenshot: {artifacts['screenshot']}")
        except Exception as error:
            print(f"Khong luu duoc captcha debug: {error}")

    if auto_solve and debug_port:
        try:
            solve_result = try_solve_douyin_slider_captcha(
                cdp,
                debug_port=debug_port,
                debug_dir=target_debug_dir,
            )
            artifacts["solve"] = str(Path(target_debug_dir) / "douyin_captcha_solve.json") if target_debug_dir else ""
            if solve_result.get("ok"):
                print(
                    "Da thu keo captcha Douyin tu dong: "
                    f"resolved={bool(solve_result.get('resolved'))}, "
                    f"distance={solve_result.get('distance')}"
                )
            else:
                print(f"Khong auto-solve duoc captcha Douyin: {solve_result.get('error')}")
            if solve_result.get("resolved"):
                return CaptchaHandlingResult(
                    present=True,
                    resolved=True,
                    timed_out=False,
                    artifact_paths=artifacts,
                )
        except Exception as error:
            print(f"Auto-solve captcha Douyin loi: {error}")

    resolved = wait_for_manual_resolution(cdp, timeout_seconds)
    if resolved:
        print("Da qua captcha Douyin, tiep tuc scan.")
    else:
        print(f"Het {timeout_seconds} giay nhung Douyin van hien captcha.")

    return CaptchaHandlingResult(
        present=True,
        resolved=resolved,
        timed_out=not resolved,
        artifact_paths=artifacts,
    )


def parse_args():
    parser = argparse.ArgumentParser(
        description="Solve a local Douyin-style puzzle captcha image pair."
    )
    parser.add_argument("--gap-image", required=True, help="Puzzle/cutout image path.")
    parser.add_argument("--bg-image", required=True, help="Captcha background image path.")
    parser.add_argument(
        "--output-image",
        default="",
        help="Optional debug output image with matched rectangle.",
    )
    return parser.parse_args()


def main():
    args = parse_args()
    result = PuzzleCaptchaSolver(
        gap_image_path=args.gap_image,
        bg_image_path=args.bg_image,
        output_image_path=args.output_image,
    ).solve()
    print(
        json.dumps(
            {
                "x": result.x,
                "y": result.y,
                "score": result.score,
                "output_image": result.output_image_path,
            },
            ensure_ascii=False,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
