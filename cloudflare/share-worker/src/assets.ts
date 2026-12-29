// Minimal valid 1x1 dark slate PNG for neutral OG card (zero user data)
const NEUTRAL_OG_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkaGBgAAIAAAoAAnL3v38AAAAASUVORK5CYII=";

export function getNeutralOgPng(): Uint8Array {
  const bin = atob(NEUTRAL_OG_PNG_B64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const GALLERY_CSS = `
:root {
  --bg: #0b0d12;
  --surface: #141822;
  --surface-2: #1c2230;
  --border: rgba(255, 255, 255, 0.1);
  --text: #f3f5f8;
  --muted: #98a2b3;
  --accent: #3b82f6;
  --accent-hover: #2563eb;
  --danger: #ef4444;
  --warn-bg: rgba(245, 158, 11, 0.14);
  --warn-border: rgba(245, 158, 11, 0.35);
  --warn-text: #fbbf24;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Pretendard", "Segoe UI", Roboto, sans-serif;
  -webkit-font-smoothing: antialiased;
}
.hidden { display: none !important; }
.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  background: rgba(11, 13, 18, 0.88);
  backdrop-filter: blur(12px);
  border-bottom: 1px solid var(--border);
  padding: 14px 16px;
}
.topbar-inner {
  max-width: 1200px;
  margin: 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
}
.title { font-size: 18px; font-weight: 700; margin: 0; }
.meta { font-size: 12px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  color: var(--muted);
}
.banner {
  max-width: 1200px;
  margin: 12px auto 0;
  padding: 10px 14px;
  border-radius: 10px;
  background: var(--warn-bg);
  border: 1px solid var(--warn-border);
  color: var(--warn-text);
  font-size: 13px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.btn {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
  padding: 8px 14px;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}
.btn:hover { background: #262e40; }
.btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn-primary:hover { background: var(--accent-hover); }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.container { max-width: 1200px; margin: 0 auto; padding: 14px 12px 60px; }
.grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}
@media (min-width: 640px) { .grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; } }
@media (min-width: 1024px) { .grid { grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px; } }
.tile {
  position: relative;
  aspect-ratio: 1 / 1;
  background: var(--surface);
  border-radius: 8px;
  overflow: hidden;
  border: 1px solid rgba(255,255,255,0.05);
  cursor: pointer;
  padding: 0;
}
.tile img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.tile-placeholder {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--muted);
  font-size: 11px;
}
.card-center {
  min-height: 75vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.card {
  width: 100%;
  max-width: 380px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 24px;
}
.card h2 { margin: 0 0 8px; font-size: 18px; }
.card p { margin: 0 0 16px; font-size: 13px; color: var(--muted); line-height: 1.5; }
.input {
  width: 100%;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  font-size: 16px;
  letter-spacing: 0.08em;
  margin-bottom: 12px;
}
.error-text { color: #f87171; font-size: 13px; margin: 8px 0 0; min-height: 18px; }
.lightbox {
  position: fixed;
  inset: 0;
  z-index: 50;
  background: rgba(5, 7, 10, 0.96);
  display: flex;
  flex-direction: column;
}
.lb-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
  gap: 10px;
}
.lb-title { font-size: 13px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lb-stage {
  flex: 1;
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  padding: 12px;
}
.lb-stage img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  user-select: none;
  -webkit-touch-callout: default;
}
.lb-nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  width: 44px;
  height: 44px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: rgba(20, 24, 34, 0.78);
  color: #fff;
  font-size: 20px;
  cursor: pointer;
}
.lb-prev { left: 12px; }
.lb-next { right: 12px; }
.lb-footer {
  padding: 10px 16px 16px;
  border-top: 1px solid var(--border);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
  color: var(--muted);
}
.load-more-wrap { text-align: center; margin-top: 18px; }
`;

export const GALLERY_JS = `
(function () {
  "use strict";

  const root = document.getElementById("app");
  if (!root) return;
  const shareId = root.dataset.shareId || "";
  const initialState = root.dataset.state || "error";

  const isKakao = /KAKAOTALK/i.test(navigator.userAgent);
  const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  const thumbUrls = new Map();
  const loadedPacks = new Set();
  const mediaCache = new Map();
  const MEDIA_CACHE_MAX = 20;

  let manifest = null;
  let visibleCount = 48;
  let currentIndex = -1;
  let preparedShareFile = null;
  let preparedShareItemId = null;

  function revokeAllObjectUrls() {
    for (const u of thumbUrls.values()) URL.revokeObjectURL(u);
    thumbUrls.clear();
    for (const u of mediaCache.values()) URL.revokeObjectURL(u);
    mediaCache.clear();
  }
  window.addEventListener("pagehide", revokeAllObjectUrls);

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (k === "className") node.className = v;
        else if (k === "textContent") node.textContent = v;
        else if (k.startsWith("on") && typeof v === "function") {
          node.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (v !== null && v !== undefined) {
          node.setAttribute(k, String(v));
        }
      }
    }
    if (children) {
      for (const c of Array.isArray(children) ? children : [children]) {
        if (typeof c === "string") node.appendChild(document.createTextNode(c));
        else if (c) node.appendChild(c);
      }
    }
    return node;
  }

  function formatLocalExpiry(iso) {
    try {
      const d = new Date(iso);
      return new Intl.DateTimeFormat(navigator.language || "ko-KR", {
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }).format(d) + " 만료";
    } catch {
      return iso;
    }
  }

  function renderKakaoBanner(pinProtected) {
    if (!isKakao) return null;
    const extUrl = "kakaotalk://web/openExternal?url=" + encodeURIComponent(window.location.href);
    const msg = pinProtected
      ? "카카오톡 내 브라우저에서는 사진 저장이 제한될 수 있습니다. 외부 브라우저로 열면 비밀번호를 한 번 더 입력해야 합니다."
      : "카카오톡 내 브라우저에서는 사진 저장이 제한될 수 있습니다. Safari / Chrome으로 여는 것을 권장합니다.";
    return el("div", { className: "banner" }, [
      el("span", { textContent: msg }),
      el("a", { className: "btn btn-primary", href: extUrl, textContent: "외부 브라우저로 열기" }),
    ]);
  }

  function renderNotFound(message) {
    root.innerHTML = "";
    root.appendChild(
      el("div", { className: "card-center" }, [
        el("div", { className: "card" }, [
          el("h2", { textContent: "공유 링크를 열 수 없습니다" }),
          el("p", {
            textContent:
              message ||
              "이 공유 링크는 만료되었거나, 공유가 중단되었거나 존재하지 않습니다.",
          }),
        ]),
      ])
    );
  }

  function renderPinGate(lockedMessage) {
    root.innerHTML = "";
    const banner = renderKakaoBanner(true);
    if (banner) root.appendChild(banner);

    const input = el("input", {
      className: "input",
      type: "password",
      inputmode: "text",
      autocomplete: "off",
      placeholder: "비밀번호 입력 (6자 이상)",
      maxlength: "16",
    });
    const errEl = el("div", { className: "error-text", textContent: lockedMessage || "" });
    const submitBtn = el("button", {
      className: "btn btn-primary",
      type: "submit",
      textContent: "열기",
      style: "width:100%",
    });

    const form = el(
      "form",
      {
        onSubmit: async (e) => {
          e.preventDefault();
          const pin = input.value.trim();
          if (pin.length < 6) {
            errEl.textContent = "비밀번호는 6자 이상 입력해 주세요.";
            return;
          }
          submitBtn.disabled = true;
          errEl.textContent = "";
          try {
            const resp = await fetch("/s/" + shareId + "/unlock", {
              method: "POST",
              credentials: "same-origin",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ pin }),
            });
            const data = await resp.json().catch(() => ({}));
            if (resp.ok) {
              await loadAndRenderGallery();
              return;
            }
            if (resp.status === 404) {
              renderNotFound();
              return;
            }
            if (resp.status === 423) {
              errEl.textContent = "비밀번호 시도 횟수를 초과해 잠겼습니다. 공유자에게 재설정을 요청해 주세요.";
              return;
            }
            if (resp.status === 429) {
              const sec = data.retry_after_sec || 60;
              errEl.textContent = "시도가 너무 많습니다. 약 " + Math.ceil(sec / 60) + "분 후 다시 시도해 주세요.";
              return;
            }
            errEl.textContent = "비밀번호가 올바르지 않습니다.";
          } catch {
            errEl.textContent = "네트워크 오류가 발생했습니다. 다시 시도해 주세요.";
          } finally {
            submitBtn.disabled = false;
          }
        },
      },
      [input, submitBtn, errEl]
    );

    root.appendChild(
      el("div", { className: "card-center" }, [
        el("div", { className: "card" }, [
          el("h2", { textContent: "비밀번호로 보호된 사진첩" }),
          el("p", { textContent: "공유자에게 전달받은 비밀번호를 입력해 사진을 확인하세요." }),
          form,
        ]),
      ])
    );
  }

  function unpackDftp(buffer) {
    const view = new DataView(buffer);
    if (buffer.byteLength < 8) return [];
    const magic = String.fromCharCode(
      view.getUint8(0), view.getUint8(1), view.getUint8(2),
      view.getUint8(3), view.getUint8(4), view.getUint8(5)
    );
    if (magic !== "DFTP01") return [];
    const count = view.getUint16(6, true);
    let offset = 8;
    const blobs = [];
    for (let i = 0; i < count; i++) {
      if (offset + 4 > buffer.byteLength) break;
      const len = view.getUint32(offset, true);
      offset += 4;
      if (offset + len > buffer.byteLength) break;
      blobs.push(new Blob([buffer.slice(offset, offset + len)], { type: "image/webp" }));
      offset += len;
    }
    return blobs;
  }

  async function ensurePackLoaded(packId) {
    if (loadedPacks.has(packId)) return;
    loadedPacks.add(packId);
    const resp = await fetch("/s/" + shareId + "/pack/" + packId, { credentials: "same-origin" });
    if (resp.status === 401) {
      loadedPacks.delete(packId);
      renderPinGate();
      return;
    }
    if (!resp.ok) {
      loadedPacks.delete(packId);
      return;
    }
    const buf = await resp.arrayBuffer();
    const blobs = unpackDftp(buf);
    for (let i = 0; i < blobs.length; i++) {
      const key = packId + ":" + i;
      if (!thumbUrls.has(key)) {
        thumbUrls.set(key, URL.createObjectURL(blobs[i]));
      }
    }
    const imgs = root.querySelectorAll('img[data-pack-key]');
    for (const img of imgs) {
      const k = img.getAttribute("data-pack-key");
      if (k && thumbUrls.has(k) && !img.getAttribute("src")) {
        img.setAttribute("src", thumbUrls.get(k));
      }
    }
  }

  async function fetchMediaObjectUrl(itemId) {
    if (mediaCache.has(itemId)) {
      const existing = mediaCache.get(itemId);
      mediaCache.delete(itemId);
      mediaCache.set(itemId, existing);
      return existing;
    }
    const resp = await fetch("/s/" + shareId + "/media/" + itemId, { credentials: "same-origin" });
    if (resp.status === 401) {
      renderPinGate();
      return null;
    }
    if (resp.status === 404) {
      renderNotFound();
      return null;
    }
    if (!resp.ok) return null;
    const blob = await resp.blob();
    const url = URL.createObjectURL(blob);
    if (mediaCache.size >= MEDIA_CACHE_MAX) {
      const oldestKey = mediaCache.keys().next().value;
      const oldestUrl = mediaCache.get(oldestKey);
      if (oldestUrl) URL.revokeObjectURL(oldestUrl);
      mediaCache.delete(oldestKey);
    }
    mediaCache.set(itemId, url);
    return url;
  }

  function openLightbox(index) {
    if (!manifest || index < 0 || index >= manifest.items.length) return;
    currentIndex = index;
    preparedShareFile = null;
    preparedShareItemId = null;

    let lb = document.getElementById("lightbox");
    if (lb) lb.remove();

    const item = manifest.items[index];
    const titleEl = el("div", {
      className: "lb-title",
      textContent: (index + 1) + " / " + manifest.items.length + (item.captured_date ? " · " + item.captured_date : ""),
    });
    const imgEl = el("img", { alt: item.display_name });
    const closeBtn = el("button", {
      className: "btn",
      textContent: "닫기",
      onClick: () => {
        currentIndex = -1;
        const box = document.getElementById("lightbox");
        if (box) box.remove();
      },
    });

    const footerActions = [];
    if (manifest.allow_download) {
      if (isIOS && navigator.share) {
        const shareBtn = el("button", {
          className: "btn btn-primary",
          textContent: "사진 저장 준비",
          onClick: async () => {
            if (preparedShareFile && preparedShareItemId === item.id) {
              try {
                if (navigator.canShare && navigator.canShare({ files: [preparedShareFile] })) {
                  await navigator.share({ files: [preparedShareFile] });
                  return;
                }
              } catch {
                // User cancelled or unsupported; fallback hint shown below
              }
            }
            shareBtn.disabled = true;
            shareBtn.textContent = "파일 준비 중...";
            try {
              const r = await fetch("/s/" + shareId + "/media/" + item.id, { credentials: "same-origin" });
              if (!r.ok) throw new Error("fetch failed");
              const blob = await r.blob();
              preparedShareFile = new File([blob], item.display_name, { type: "image/jpeg" });
              preparedShareItemId = item.id;
              shareBtn.disabled = false;
              shareBtn.textContent = "준비 완료 · 사진 앱에 저장";
            } catch {
              shareBtn.disabled = false;
              shareBtn.textContent = "사진 길게 눌러 저장해 주세요";
            }
          },
        });
        footerActions.push(shareBtn);
      } else {
        const dlBtn = el("button", {
          className: "btn btn-primary",
          textContent: "사진 저장",
          onClick: async () => {
            dlBtn.disabled = true;
            try {
              const r = await fetch("/s/" + shareId + "/download-token/" + item.id, {
                method: "POST",
                credentials: "same-origin",
              });
              if (r.ok) {
                const { token } = await r.json();
                window.location.href = "/s/" + shareId + "/download/" + item.id + "?dl_tok=" + encodeURIComponent(token);
              } else {
                window.location.href = "/s/" + shareId + "/download/" + item.id;
              }
            } finally {
              dlBtn.disabled = false;
            }
          },
        });
        footerActions.push(dlBtn);
      }
    }

    const hint = isIOS
      ? "사진을 길게 눌러 '사진에 저장'을 사용할 수도 있습니다."
      : "좌우 키 또는 스와이프로 이동";

    const stage = el("div", { className: "lb-stage" }, [
      index > 0
        ? el("button", {
            className: "lb-nav lb-prev",
            textContent: "‹",
            "aria-label": "이전 사진",
            onClick: () => openLightbox(index - 1),
          })
        : null,
      imgEl,
      index < manifest.items.length - 1
        ? el("button", {
            className: "lb-nav lb-next",
            textContent: "›",
            "aria-label": "다음 사진",
            onClick: () => openLightbox(index + 1),
          })
        : null,
    ]);

    // Swipe navigation (disabled during multi-touch pinch)
    let touchStartX = null;
    stage.addEventListener("touchstart", (e) => {
      if (e.touches.length === 1) touchStartX = e.touches[0].clientX;
      else touchStartX = null;
    }, { passive: true });
    stage.addEventListener("touchend", (e) => {
      if (touchStartX === null || e.changedTouches.length !== 1) return;
      const dx = e.changedTouches[0].clientX - touchStartX;
      touchStartX = null;
      if (dx > 50 && index > 0) openLightbox(index - 1);
      else if (dx < -50 && index < manifest.items.length - 1) openLightbox(index + 1);
    }, { passive: true });

    lb = el("div", { id: "lightbox", className: "lightbox" }, [
      el("div", { className: "lb-header" }, [titleEl, closeBtn]),
      stage,
      el("div", { className: "lb-footer" }, [
        el("span", { textContent: hint }),
        el("div", {}, footerActions),
      ]),
    ]);
    document.body.appendChild(lb);

    // Show thumb immediately while full web JPEG streams
    const packKey = item.pack_id + ":" + item.pack_index;
    if (thumbUrls.has(packKey)) {
      imgEl.src = thumbUrls.get(packKey);
    }
    fetchMediaObjectUrl(item.id).then((url) => {
      if (url && currentIndex === index) imgEl.src = url;
    });
  }

  window.addEventListener("keydown", (e) => {
    if (currentIndex < 0 || !manifest) return;
    if (e.key === "Escape") {
      currentIndex = -1;
      const box = document.getElementById("lightbox");
      if (box) box.remove();
    } else if (e.key === "ArrowLeft" && currentIndex > 0) {
      openLightbox(currentIndex - 1);
    } else if (e.key === "ArrowRight" && currentIndex < manifest.items.length - 1) {
      openLightbox(currentIndex + 1);
    }
  });

  function renderGallery() {
    if (!manifest) return;
    root.innerHTML = "";
    const topbar = el("header", { className: "topbar" }, [
      el("div", { className: "topbar-inner" }, [
        el("div", {}, [
          el("h1", { className: "title", textContent: manifest.title }),
          el("div", { className: "meta" }, [
            el("span", { textContent: "사진 " + manifest.item_count + "장" }),
            el("span", { textContent: "· " + formatLocalExpiry(manifest.expires_at) }),
            el("span", { className: "badge", textContent: "EXIF·위치정보 제거됨" }),
          ]),
        ]),
      ]),
    ]);
    root.appendChild(topbar);

    const banner = renderKakaoBanner(false);
    if (banner) root.appendChild(banner);

    const grid = el("div", { className: "grid" });
    const slice = manifest.items.slice(0, visibleCount);
    const neededPacks = new Set();

    slice.forEach((item, idx) => {
      neededPacks.add(item.pack_id);
      const packKey = item.pack_id + ":" + item.pack_index;
      const img = el("img", {
        alt: item.display_name,
        loading: "lazy",
        "data-pack-key": packKey,
      });
      if (thumbUrls.has(packKey)) {
        img.src = thumbUrls.get(packKey);
      }
      const tile = el(
        "button",
        {
          className: "tile",
          type: "button",
          onClick: () => openLightbox(idx),
        },
        [img]
      );
      grid.appendChild(tile);
    });

    const container = el("main", { className: "container" }, [grid]);
    if (visibleCount < manifest.items.length) {
      container.appendChild(
        el("div", { className: "load-more-wrap" }, [
          el("button", {
            className: "btn",
            type: "button",
            textContent: "더 보기 (" + slice.length + " / " + manifest.items.length + ")",
            onClick: () => {
              visibleCount = Math.min(manifest.items.length, visibleCount + 48);
              renderGallery();
            },
          }),
        ])
      );
    }
    root.appendChild(container);

    for (const packId of neededPacks) {
      ensurePackLoaded(packId);
    }
  }

  async function loadAndRenderGallery() {
    const resp = await fetch("/s/" + shareId + "/manifest", { credentials: "same-origin" });
    if (resp.status === 401) {
      renderPinGate();
      return;
    }
    if (resp.status === 404) {
      renderNotFound();
      return;
    }
    if (!resp.ok) {
      renderNotFound("일시적인 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.");
      return;
    }
    manifest = await resp.json();
    renderGallery();
  }

  if (initialState === "pin") {
    renderPinGate();
  } else if (initialState === "active") {
    loadAndRenderGallery();
  } else {
    renderNotFound();
  }
})();
`;
