const LANG_STORAGE_KEY = "forkplay.desktop.lang";

const I18N = {
  en: {
    nativeDeck: "Native Deck",
    retry: "Retry",
    openWeb: "Open Web",
    platform: "Platform",
    installed: "Installed",
    active: "Active",
    playtime: "Playtime",
    launch: "Launch",
    stop: "Stop",
    verifySha: "Verify SHA",
    verified: "Verified",
    tampered: "Tampered",
    running: "Running",
    online: "ONLINE",
    offline: "OFFLINE",
    probing: "PROBING...",
    ready: "READY",
    launching: "LAUNCHING",
    stopped: "STOPPED",
    shaOk: "SHA OK",
    openingWeb: "OPENING WEB...",
    heartbeat: "HEARTBEAT",
    verifiedSuffix: "verified",
    exited: "EXITED",
    ipcOffline: "OFFLINE · Desktop bridge unavailable",
    errorPrefix: "ERR",
    empty: "No native cartridges installed yet.",
    unitH: "h",
    unitM: "m",
    unitS: "s",
  },
  ru: {
    nativeDeck: "Десктоп",
    retry: "Повтор",
    openWeb: "Открыть",
    platform: "Платформа",
    installed: "Установлено",
    active: "Активно",
    playtime: "Время",
    launch: "Запуск",
    stop: "Стоп",
    verifySha: "Сверка SHA",
    verified: "Проверено",
    tampered: "Изменено",
    running: "Запущено",
    online: "ОНЛАЙН",
    offline: "ОФЛАЙН",
    probing: "ПРОВЕРКА...",
    ready: "ГОТОВ",
    launching: "ЗАПУСК",
    stopped: "ОСТАНОВЛЕНО",
    shaOk: "SHA ОК",
    openingWeb: "ОТКРЫТИЕ...",
    heartbeat: "СИГНАЛ",
    verifiedSuffix: "учтено",
    exited: "ВЫХОД",
    ipcOffline: "ОФЛАЙН · Нет связи с оболочкой",
    errorPrefix: "ОШИБКА",
    empty: "Нативные картриджи ещё не установлены.",
    unitH: "ч",
    unitM: "м",
    unitS: "с",
  },
  ja: {
    nativeDeck: "ネイティブ",
    retry: "再試行",
    openWeb: "ウェブ",
    platform: "接続",
    installed: "導入済",
    active: "稼働中",
    playtime: "時間",
    launch: "起動",
    stop: "停止",
    verifySha: "SHA検証",
    verified: "検証済",
    tampered: "改変",
    running: "実行中",
    online: "接続中",
    offline: "オフライン",
    probing: "確認中...",
    ready: "待機中",
    launching: "起動中",
    stopped: "停止済",
    shaOk: "SHA一致",
    openingWeb: "接続中...",
    heartbeat: "計測",
    verifiedSuffix: "検証済",
    exited: "終了",
    ipcOffline: "オフライン · ブリッジ未接続",
    errorPrefix: "エラー",
    empty: "ネイティブゲーム未導入",
    unitH: "時間",
    unitM: "分",
    unitS: "秒",
  },
};

function loadSavedLang() {
  try {
    const saved = window.localStorage.getItem(LANG_STORAGE_KEY);
    if (saved && Object.prototype.hasOwnProperty.call(I18N, saved)) {
      return saved;
    }
  } catch {
    // ignore storage errors in restricted contexts
  }
  return "en";
}

function saveLang(lang) {
  try {
    window.localStorage.setItem(LANG_STORAGE_KEY, lang);
  } catch {
    // ignore storage errors in restricted contexts
  }
}

let currentLang = loadSavedLang();
let cachedGames = [];
let cachedSessions = [];
let lastPlatformOnline = null;
let lastTotalSecs = 0;
let lastLogRenderer = () => t("ready");

function t(key) {
  return (I18N[currentLang] && I18N[currentLang][key]) || I18N.en[key] || key;
}

function formatPlaytime(totalSeconds) {
  const secs = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hours = Math.floor(secs / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  const remSecs = secs % 60;
  if (hours > 0) {
    return `${hours}${t("unitH")} ${mins}${t("unitM")}`;
  }
  return `${mins}${t("unitM")} ${remSecs}${t("unitS")}`;
}

async function tauriInvoke(cmd, args) {
  if (
    window.__TAURI__ &&
    window.__TAURI__.core &&
    typeof window.__TAURI__.core.invoke === "function"
  ) {
    return window.__TAURI__.core.invoke(cmd, args || {});
  }
  if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === "function") {
    return window.__TAURI_INTERNALS__.invoke(cmd, args || {});
  }
  throw new Error("Tauri IPC unavailable outside desktop shell");
}

async function tauriListen(eventName, handler) {
  if (
    window.__TAURI__ &&
    window.__TAURI__.event &&
    typeof window.__TAURI__.event.listen === "function"
  ) {
    return window.__TAURI__.event.listen(eventName, handler);
  }
  const internals = window.__TAURI_INTERNALS__;
  if (
    internals &&
    typeof internals.invoke === "function" &&
    typeof internals.transformCallback === "function"
  ) {
    const callbackId = internals.transformCallback((ev) => {
      handler(ev);
    });
    return internals.invoke("plugin:event|listen", {
      event: eventName,
      target: { kind: "Any" },
      handler: callbackId,
    });
  }
  return null;
}

function setLog(rendererOrMsg) {
  if (typeof rendererOrMsg === "function") {
    lastLogRenderer = rendererOrMsg;
  } else {
    lastLogRenderer = () => String(rendererOrMsg);
  }
  document.getElementById("status-log").textContent = lastLogRenderer();
}

function updatePlatformLcd() {
  const el = document.getElementById("lcd-platform");
  if (!el) return;
  if (lastPlatformOnline === true) {
    el.textContent = t("online");
  } else if (lastPlatformOnline === false) {
    el.textContent = t("offline");
  } else {
    el.textContent = t("probing");
  }
}

function applyLanguage() {
  document.documentElement.lang = currentLang;
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    if (key) el.textContent = t(key);
  });
  document.querySelectorAll("[data-lang]").forEach((btn) => {
    btn.setAttribute(
      "aria-pressed",
      btn.getAttribute("data-lang") === currentLang ? "true" : "false",
    );
  });
  updatePlatformLcd();
  document.getElementById("lcd-playtime").textContent = formatPlaytime(lastTotalSecs);
  document.getElementById("status-log").textContent = lastLogRenderer();
  renderGames();
}

function renderGames() {
  const container = document.getElementById("games-container");
  container.replaceChildren();
  if (!cachedGames.length) {
    container.className = "";
    const emptyEl = document.createElement("div");
    emptyEl.className = "empty-box";
    emptyEl.textContent = t("empty");
    container.appendChild(emptyEl);
    return;
  }
  container.className = "deck-grid";
  const sessionBySlug = new Map(cachedSessions.map((s) => [s.slug, s]));

  for (const game of cachedGames) {
    const sess = sessionBySlug.get(game.slug);
    const isRunning = Boolean(sess) || game.running;
    const card = document.createElement("article");
    card.className = "cartridge-card";

    const pillClass = isRunning ? "pill-run" : game.verified ? "pill-ok" : "pill-warn";
    const pillLabel = isRunning ? t("running") : game.verified ? t("verified") : t("tampered");

    const head = document.createElement("div");
    head.className = "card-head";
    const titleEl = document.createElement("strong");
    titleEl.textContent = game.title || game.slug;
    const pillEl = document.createElement("span");
    pillEl.className = `pill ${pillClass}`;
    pillEl.textContent = pillLabel;
    head.appendChild(titleEl);
    head.appendChild(pillEl);

    const metaEl = document.createElement("div");
    metaEl.className = "mono card-meta";
    metaEl.textContent = `${game.runtime} · ${game.version} · ${game.entrypoint}`;

    const hashEl = document.createElement("div");
    hashEl.className = "hash-box mono";
    hashEl.textContent = `SHA256 ${String(game.entrypointSha256 || "").slice(0, 24)}…`;

    const actionsEl = document.createElement("div");
    actionsEl.className = "card-actions";

    const primaryBtn = document.createElement("button");
    primaryBtn.type = "button";
    primaryBtn.className = isRunning ? "keycap keycap-rose" : "keycap keycap-emerald";
    primaryBtn.setAttribute("data-action", isRunning ? "stop" : "launch");
    primaryBtn.setAttribute("data-slug", game.slug);
    primaryBtn.textContent = isRunning ? t("stop") : t("launch");

    const verifyBtn = document.createElement("button");
    verifyBtn.type = "button";
    verifyBtn.className = "keycap";
    verifyBtn.setAttribute("data-action", "verify");
    verifyBtn.setAttribute("data-slug", game.slug);
    verifyBtn.textContent = t("verifySha");

    actionsEl.appendChild(primaryBtn);
    actionsEl.appendChild(verifyBtn);

    card.appendChild(head);
    card.appendChild(metaEl);
    card.appendChild(hashEl);
    card.appendChild(actionsEl);
    container.appendChild(card);
  }
}

async function refreshDeck() {
  try {
    const [status, games, sessions] = await Promise.all([
      tauriInvoke("get_desktop_status"),
      tauriInvoke("list_installed_games"),
      tauriInvoke("get_active_sessions"),
    ]);
    cachedGames = games || [];
    cachedSessions = sessions || [];
    lastPlatformOnline = Boolean(status.platformOnline);

    document.getElementById("endpoint-readout").textContent =
      `WEB ${status.webBaseUrl} · API ${status.apiBaseUrl}`;
    updatePlatformLcd();
    document.getElementById("lcd-installed").textContent = String(status.installedCount);
    document.getElementById("lcd-active").textContent = String(status.activeSessionCount);
    document.getElementById("install-root-label").textContent = status.installRoot;

    lastTotalSecs = cachedSessions.reduce((acc, s) => acc + (s.elapsedSeconds || 0), 0);
    document.getElementById("lcd-playtime").textContent = formatPlaytime(lastTotalSecs);
    renderGames();
  } catch (err) {
    lastPlatformOnline = false;
    updatePlatformLcd();
    document.getElementById("lcd-playtime").textContent = formatPlaytime(lastTotalSecs);
    const detail = err && err.message ? err.message : String(err);
    setLog(() => `${t("ipcOffline")} (${detail})`);
    renderGames();
  }
}

document.getElementById("games-container").addEventListener("click", async (event) => {
  const btn = event.target.closest("button[data-action]");
  if (!btn) return;
  const action = btn.getAttribute("data-action");
  const slug = btn.getAttribute("data-slug");
  if (!slug) return;

  try {
    if (action === "launch") {
      setLog(() => `${t("launching")} ${slug}...`);
      await tauriInvoke("launch_native_game", { slug });
      setLog(() => `${t("running")} ${slug}`);
    } else if (action === "stop") {
      await tauriInvoke("stop_native_game", { slug });
      setLog(() => `${t("stopped")} ${slug}`);
    } else if (action === "verify") {
      const receipt = await tauriInvoke("verify_installed_game", { slug });
      const shortSha = receipt.entrypointSha256.slice(0, 12);
      setLog(() => `${t("shaOk")} ${slug} (${shortSha}…)`);
    }
  } catch (err) {
    const detail = err && err.message ? err.message : JSON.stringify(err);
    setLog(() => `${t("errorPrefix")}: ${detail}`);
  }
  await refreshDeck();
});

document.querySelectorAll("[data-lang]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const nextLang = btn.getAttribute("data-lang") || "en";
    if (Object.prototype.hasOwnProperty.call(I18N, nextLang)) {
      currentLang = nextLang;
      saveLang(currentLang);
      applyLanguage();
    }
  });
});

document.getElementById("btn-retry").addEventListener("click", async () => {
  setLog(() => t("probing"));
  await refreshDeck();
});

document.getElementById("btn-open-web").addEventListener("click", async () => {
  try {
    const opened = await tauriInvoke("open_platform_view", {});
    setLog(() => (opened ? t("openingWeb") : t("offline")));
  } catch (err) {
    const detail = err && err.message ? err.message : String(err);
    setLog(() => `${t("errorPrefix")}: ${detail}`);
  }
});

void tauriListen("forkplay://playtime-update", (ev) => {
  const p = (ev && ev.payload) || {};
  lastTotalSecs = p.elapsedSeconds || 0;
  document.getElementById("lcd-playtime").textContent = formatPlaytime(lastTotalSecs);
  const verifiedSecs = formatPlaytime(p.verifiedPlaytimeSeconds || 0);
  setLog(() => `${t("heartbeat")} ${p.slug} (${verifiedSecs} ${t("verifiedSuffix")})`);
}).catch(() => undefined);

void tauriListen("forkplay://game-exited", (ev) => {
  const p = (ev && ev.payload) || {};
  const elapsed = formatPlaytime(p.elapsedSeconds || 0);
  setLog(() => `${t("exited")} ${p.slug} (${elapsed})`);
  void refreshDeck();
}).catch(() => undefined);

applyLanguage();
void refreshDeck();
