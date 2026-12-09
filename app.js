// Cloud Chat — фронтенд.
// Round-robin: запросы распределяются по аккаунтам по кругу с «паузами» после лимита.
// Несколько чатов: каждый чат хранится отдельно; контекст (включая вложения)
// передаётся тому аккаунту, который отвечает, поэтому переход на другой аккаунт
// не сбрасывает диалог.

const $ = (id) => document.getElementById(id);
let accounts = {};
let currentId = null;        // текущий аккаунт (активный в сайдбаре)
let sending = false;

// ---------- Чаты (хранятся в localStorage) ----------
const CHATS_KEY = "cloudchat.chats";
const THEME_KEY = "cloudchat.theme";
const MEMORY_KEY = "cloudchat.memory";
const MAX_MEMORY = 10; // сколько итогов чатов держать в общей памяти
// ---------- Новые настройки ----------
const MODEL_KEY = "cloudchat.model";
const SYSTEM_KEY = "cloudchat.system";
const PROMPTS_KEY = "cloudchat.prompts";
const AUTOLOCK_KEY = "cloudchat.autolock";
const THEME_MODE_KEY = "cloudchat.themeMode"; // light | dark | auto
const PRIORITY_KEY = "cloudchat.priorities";   // account_id -> 0..5
const STATS_KEY = "cloudchat.stats";           // account_id -> {answers, errors, lastUsed, ...}
// ---------- Новые ключи (расширение) ----------
const GROUPS_KEY = "cloudchat.groups";         // account_id -> {group, color}
const VARIANTS_KEY = "cloudchat.variants";     // msg_id -> [{ts, text, model}]
const CHATS_LOCK_KEY = "cloudchat.chats_lock"; // chat_id -> hash(pin)
const PINS_KEY = "cloudchat.msgpins";          // chat_id -> [msg_id]
const SYNC_AUTO_KEY = "cloudchat.syncauto";    // 0/1
const SESSION_CHECK_KEY = "cloudchat.sessioncheck"; // account_id -> ts (последняя проверка)
// ---------- Авто-суммаризация контекста (rolling summary) ----------
// Когда число «осенних» сообщений в чате превышает threshold, прошлое
// автоматически сокращается в итог (summary) и вставляется в каждый запрос,
// чтобы контекст не терялся в длинных чатах.
const SUMMARY_THRESHOLD = 24; // сократить прошлое, когда длиннее
const SUMMARY_KEEP = 12;      // сколько последних сообщений оставить «сырыми»
let chats = loadChats();
let currentChatId = chats.length ? chats[0].id : null;
let rrIndex = 0; // позиция для round-robin по списку аккаунтов
const limits = {}; // id -> true, если аккаунт в «лимите»
const cooldowns = {}; // id -> дата, когда снимается пауза (в лимите)

// ---------- Общая память между чатами (краткие итоги) ----------
function loadMemory() {
  try {
    const data = JSON.parse(localStorage.getItem(MEMORY_KEY));
    if (Array.isArray(data)) return data;
  } catch (e) { /* ignore */ }
  return [];
}
function saveMemory(mem) { localStorage.setItem(MEMORY_KEY, JSON.stringify(mem)); }
function getMemoryStrings(exceptChatId) {
  return loadMemory()
    .filter((m) => m && m.summary && m.id !== exceptChatId)
    .slice(-MAX_MEMORY)
    .map((m) => m.summary);
}
function addMemory(chatId, name, summary) {
  const mem = loadMemory().filter((m) => m.id !== chatId);
  mem.push({ id: chatId, name: name || "чат", summary });
  // держим последние MAX_MEMORY итогов
  saveMemory(mem.slice(-MAX_MEMORY));
}
function removeMemoryForChat(chatId) {
  saveMemory(loadMemory().filter((m) => m.id !== chatId));
}
function clearMemory() { saveMemory([]); }

// ---------- Защита приложения PIN-кодом ----------
let lockSet = false;
let unlocked = sessionStorage.getItem("cc_unlocked") === "1";
let lockMode = "check";
let lockWasUnlocked = false;
let appPin = localStorage.getItem("cloudchat.pin") || ""; // PIN для доступа к файлам (локальное приложение)

// ---------- Файлы для отправки ----------
let selectedFiles = [];
let uploading = false;
// Ид вложений, которые уже дошли до аккаунта в этом чате (не шлём повторно).
const deliveredFiles = new Set();

// ---------- Тема ----------
function resolveTheme() {
  const mode = localStorage.getItem(THEME_MODE_KEY) || "auto";
  if (mode === "light" || mode === "dark") return mode;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}
function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  $("themeToggle").textContent = theme === "dark" ? "☀️" : "🌙";
}
function initTheme() {
  applyTheme(resolveTheme());
  // Следим за системой при режиме «Авто».
  try {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      if ((localStorage.getItem(THEME_MODE_KEY) || "auto") === "auto") applyTheme(resolveTheme());
    });
  } catch (e) { /* ignore */ }
}
$("themeToggle").addEventListener("click", () => {
  const cur = resolveTheme();
  const next = cur === "dark" ? "light" : "dark";
  localStorage.setItem(THEME_MODE_KEY, next);
  applyTheme(next);
});
// ---------- Responsive: сворачивание сайдбара на узких экранах ----------
$("menuBtn").addEventListener("click", () => {
  document.body.classList.toggle("sidebar-collapsed");
});
$("headerMenuBtn").addEventListener("click", () => {
  document.body.classList.toggle("sidebar-collapsed");
});
$("backdrop").addEventListener("click", () => {
  document.body.classList.remove("sidebar-collapsed");
});

// ---------- Переключение режимов интерфейса: Claude / GPT ----------
const MODE_KEY = "cloudchat.interfaceMode";
// Все доступные визуальные режимы интерфейса (стили чатов-ИИ).
const MODES = [
  { id: "claude",     label: "Claude" },
  { id: "gpt",        label: "GPT" },
  { id: "gemini",     label: "Gemini" },
  { id: "deepseek",   label: "DeepSeek" },
  { id: "grok",       label: "Grok" },
  { id: "perplexity", label: "Perplexity" },
  { id: "kimi",       label: "Kimi" },
  { id: "mistral",    label: "Mistral" },
  { id: "copilot",    label: "Copilot" },
  { id: "meta",       label: "Meta AI" },
];
function modeLabel(id) {
  const m = MODES.find((x) => x.id === id);
  return m ? m.label : "Claude";
}
function getMode() {
  const id = localStorage.getItem(MODE_KEY);
  return MODES.some((x) => x.id === id) ? id : "claude";
}
function setMode(mode) {
  const m = MODES.some((x) => x.id === mode) ? mode : "claude";
  localStorage.setItem(MODE_KEY, m);
  // Сбросить все mode-классы, затем добавить текущий (и gpt-mode для совместимости).
  document.body.classList.remove(...MODES.map((x) => "mode-" + x.id));
  document.body.classList.add("mode-" + m);
  document.body.classList.toggle("gpt-mode", m === "gpt");
  // Закрытие всплывающих меню при смене режима.
  $("gptAccList").classList.add("hidden");
  $("gptToolsMenu").classList.add("hidden");
  $("modeMenu").classList.add("hidden");
  // GPT-специфичные кнопки и меню — только в GPT-режиме.
  $("gptAccBtn").classList.toggle("hidden", m !== "gpt");
  $("gptMoreBtn").classList.toggle("hidden", m !== "gpt");
  if (m === "gpt" && currentId) renderGptAccMenu();
  buildModeMenu();
  updateModeSwitchUI();
  // Меняем текст сайдбар-бренда на название режима (кроме Claude — там уже стоит «Claude»).
  const brand = $("brandName");
  if (brand) brand.textContent = modeLabel(m);
}
// Построение выпадающего списка режимов и обновление кнопки.
function buildModeMenu() {
  const menu = $("modeMenu");
  menu.innerHTML = "";
  for (const m of MODES) {
    const item = document.createElement("div");
    item.className = "mode-item";
    item.innerHTML = `<span class="mode-item-label">${m.label}</span><span class="mode-check">✓</span>`;
    item.addEventListener("click", () => setMode(m.id));
    menu.appendChild(item);
  }
}
function updateModeSwitchUI() {
  const m = getMode();
  $("modeSwitchLabel").textContent = modeLabel(m);
  document.querySelectorAll(".mode-item").forEach((el, i) => {
    el.classList.toggle("active", MODES[i].id === m);
  });
}
$("modeSwitchBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  buildModeMenu();
  updateModeSwitchUI();
  $("modeMenu").classList.toggle("hidden");
});
document.addEventListener("click", () => $("modeMenu").classList.add("hidden"));
// Закрывать меню режимов при Escape.
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("modeMenu").classList.add("hidden");
});

// ---------- Меню инструментов в GPT-режиме (кнопка «⋯») ----------
function buildGptToolsMenu() {
  const menu = $("gptToolsMenu");
  menu.innerHTML = "";
  const tools = [
    { id: "promptsBtn", icon: "✍", label: "Промпты" },
    { id: "aggregateBtn", icon: "👥", label: "Все аккаунты" },
    { id: "findInChatBtn", icon: "🔎", label: "Поиск в чате" },
    { id: "copyChatBtn", icon: "⧉", label: "Копировать чат" },
    { id: "clearBtn", icon: "🧹", label: "Очистить чат" },
    { id: "transferBtn", icon: "🔄", label: "Передать контекст" },
    { id: "memoryBtn", icon: "🧠", label: "Память" },
    { id: "exportBtn", icon: "⬇", label: "Экспорт" },
    { id: "importBtn", icon: "⬆", label: "Загрузить" },
    { id: "syncBtn", icon: "☁", label: "Синхронизация" },
    { id: "storageBtn", icon: "📦", label: "Хранилище" },
    { id: "healthBtn", icon: "❤", label: "Состояние" },
    { id: "settingsBtn", icon: "⚙", label: "Настройки" },
    { id: "privacyBtn", icon: "🛡", label: "Приватность" },
    { id: "changePinBtn", icon: "🔑", label: "Сменить PIN" },
    { id: "lockBtn", icon: "🔒", label: "Заблокировать" },
    { id: "delBtn", icon: "✕", label: "Удалить аккаунт" },
  ];
  for (const t of tools) {
    const item = document.createElement("div");
    item.className = "gt-item";
    item.innerHTML = `<span>${t.icon}</span><span>${t.label}</span>`;
    item.addEventListener("click", () => {
      $("gptToolsMenu").classList.add("hidden");
      const btn = $(t.id);
      if (btn) btn.click();
    });
    menu.appendChild(item);
  }
}
$("gptMoreBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  buildGptToolsMenu();
  $("gptToolsMenu").classList.toggle("hidden");
});
// ---------- GPT-меню смены аккаунта ----------
function gptAccInitial(email) {
  const e = (email || "аккаунт").trim();
  return e ? e.charAt(0).toUpperCase() : "A";
}
function renderGptAccMenu() {
  const list = $("gptAccList");
  list.innerHTML = "";
  const ids = Object.keys(accounts);
  if (!ids.length) {
    list.innerHTML = '<div class="ga-item" style="cursor:default">Нет аккаунтов</div>';
    return;
  }
  for (const id of ids) {
    const a = accounts[id];
    const item = document.createElement("div");
    item.className = "ga-item" + (id === currentId ? " active" : "");
    item.innerHTML = `<span class="ga-avatar">${escapeHtml(gptAccInitial(a.email))}</span>` +
      `<span class="ga-info"><span class="ga-email">${escapeHtml(a.email || id)}</span>` +
      `<span class="ga-mode">${escapeHtml(a.mode || "") || "аккаунт"}</span></span>`;
    item.addEventListener("click", () => {
      currentId = id;
      renderSidebar();
      renderGptAccMenu();
      $("gptAccList").classList.add("hidden");
      if (currentChatId) openChat(currentId, true);
    });
    list.appendChild(item);
  }
  $("gptAccLabel").textContent = accounts[currentId]?.email || "аккаунт";
}
$("gptAccBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  $("gptAccList").classList.toggle("hidden");
  if (!$("gptAccList").classList.contains("hidden")) renderGptAccMenu();
});
document.addEventListener("click", () => {
  $("gptAccList").classList.add("hidden");
  $("gptToolsMenu").classList.add("hidden");
});

// ---------- Хранилище чатов ----------
function loadChats() {
  try {
    const data = JSON.parse(localStorage.getItem(CHATS_KEY));
    if (Array.isArray(data)) return data;
  } catch (e) { /* ignore */ }
  return [];
}
function saveChats() {
  localStorage.setItem(CHATS_KEY, JSON.stringify(chats));
  syncChatsToServer();
}
// Серверное хранение чатов — дебаунсированная синхронизация полного списка.
let _chatsSyncTimer = null;
let _chatsSyncInflight = false;
function syncChatsToServer() {
  if (_chatsSyncTimer) return;
  _chatsSyncTimer = setTimeout(() => {
    _chatsSyncTimer = null;
    doSyncChatsToServer();
  }, 500);
}
async function doSyncChatsToServer() {
  if (_chatsSyncInflight) return;
  _chatsSyncInflight = true;
  try {
    const payload = chats.map((c) => ({
      id: c.id, name: c.name, pinned: !!c.pinned, summary: c.summary || null,
      messages: (c.messages || []).map((m) => ({
        id: m.id, order: m.order, role: m.role, text: m.text || "",
        account: m.account || null, attachments: m.attachments || null,
      })),
    }));
    await fetch("/api/chats", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chats: payload }),
    });
  } catch (e) { /* синхронизация не критичная — чаты остаются в localStorage */ }
  finally { _chatsSyncInflight = false; }
}
// Загрузка чатов с сервера и слияние с локальными.
async function loadChatsFromServer() {
  try {
    const res = await fetch("/api/chats").then((r) => r.json());
    if (res && Array.isArray(res.chats)) return res.chats;
  } catch (e) { /* ignore */ }
  return null;
}
function mergeChats(local, server) {
  // Слияние: сервер — авторитет, но сохраняем локальные чаты, которых нет на сервере,
  // и выбираем вариант с большим количеством сообщений при совпадении id.
  const map = new Map();
  for (const c of (server || [])) {
    if (c && c.id) map.set(String(c.id), { ...c, messages: (c.messages || []).slice() });
  }
  for (const c of (local || [])) {
    if (!c || !c.id) continue;
    const cid = String(c.id);
    const srv = map.get(cid);
    const localMsgs = (c.messages || []).length;
    if (!srv) {
      map.set(cid, { ...c, messages: (c.messages || []).slice() });
    } else {
      const srvMsgs = (srv.messages || []).length;
      if (localMsgs > srvMsgs) map.set(cid, { ...c, messages: (c.messages || []).slice() });
    }
  }
  return Array.from(map.values());
}
function currentChat() {
  return chats.find((c) => c.id === currentChatId) || null;
}
function newChat(summary = null) {
  const chat = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: "Новый чат", messages: [], summary: summary || null };
  chats.unshift(chat);
  currentChatId = chat.id;
  saveChats();
  renderChatList();
  openChat(currentId || Object.keys(accounts)[0] || null);
  return chat;
}
async function deleteChat(id) {
  // Сначала удалим разговоры в Claude (если сервер помнёт их по чату),
  // затем удаляем чат локально.
  try {
    await fetch("/api/chat/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: id }),
    });
  } catch (e) { /* удаление в Claude не критично — чат всё равно удалим локально */ }
  chats = chats.filter((c) => c.id !== id);
  removeMemoryForChat(id);
  if (currentChatId === id) currentChatId = chats.length ? chats[0].id : null;
  saveChats();
  renderChatList();
  if (!currentChatId) showEmpty();
  else openChat(currentId);
}
function renameChat(id, name) {
  const chat = chats.find((c) => c.id === id);
  if (chat) { chat.name = name || chat.name; saveChats(); renderChatList(); }
}
function renderChatList() {
  const list = $("chatList");
  list.innerHTML = "";
  if (!chats.length) {
    list.innerHTML = '<div class="no-accounts">Чатов пока нет.<br>Нажми «＋ Новый чат».</div>';
    return;
  }
  // Фильтр поиска + закреплённые вверху.
  const q = ($("chatSearch") && $("chatSearch").value || "").trim().toLowerCase();
  let filtered = chats.filter((c) => {
    if (!q) return true;
    return (c.name || "").toLowerCase().includes(q) ||
      (c.messages || []).some((m) => (m.text || "").toLowerCase().includes(q));
  });
  filtered = filtered.slice().sort((a, b) => {
    if (!!b.pinned - !!a.pinned) return !!b.pinned - !!a.pinned;
    return 0;
  });
  for (const chat of filtered) {
    const el = document.createElement("div");
    el.className = "chat-item" + (chat.id === currentChatId ? " active" : "") + (chat.pinned ? " pinned" : "");
    el.dataset.id = chat.id;
    el.innerHTML = `<span class="chat-pin">${chat.pinned ? "📌" : ""}</span><span class="chat-name"></span><button class="chat-del" title="Удалить чат">✕</button>`;
    el.querySelector(".chat-name").textContent = chat.name;
    el.querySelector(".chat-pin").addEventListener("click", (e) => {
      e.stopPropagation();
      chat.pinned = !chat.pinned;
      saveChats();
      renderChatList();
    });
    el.addEventListener("click", (e) => {
      if (e.target.classList.contains("chat-del") || e.target.classList.contains("chat-pin")) return;
      currentChatId = chat.id;
      renderChatList();
      openChat(currentId, true);
    });
    el.querySelector(".chat-del").addEventListener("click", async (e) => {
      e.stopPropagation();
      if (await confirmDialog("Удалить чат", `Удалить чат «${chat.name}»? Все связанные разговоры в Claude также будут удалены.`, "Удалить")) {
        deleteChat(chat.id);
      }
    });
    list.appendChild(el);
  }
}
$("newChatBtn").addEventListener("click", () => newChat());
// Предложения на пустом экране — заполняют композер и отправляют
document.querySelectorAll(".sugg-card").forEach((card) => {
  card.addEventListener("click", () => {
    const text = card.getAttribute("data-q") || "";
    newChat();
    const ta = $("input");
    ta.value = text;
    autoResize(ta);
    sendMessage(text, []);
  });
});

// ---------- Загрузка списка аккаунтов ----------
async function refreshAccounts() {
  const r = await fetch("/api/accounts");
  const j = await r.json();
  accounts = j.accounts || {};
  if (currentId && !accounts[currentId]) {
    currentId = null;
    showEmpty();
  }
  renderSidebar();
}

function renderSidebar() {
  const list = $("accountList");
  const ids = Object.keys(accounts);
  if (!ids.length) {
    list.innerHTML = '<div class="no-accounts">Аккаунтов нет.<br>Нажми «＋ Добавить аккаунт».</div>';
    return;
  }
  list.innerHTML = "";
  const now = Date.now();
  for (const id of ids) {
    const a = accounts[id];
    const limited = limits[id];
    const cooling = cooldowns[id] && cooldowns[id] > now;
    const el = document.createElement("div");
    el.className = "account" + (id === currentId ? " active" : "") + (limited || cooling ? " limited" : "");
    let modeText = a.mode === "cookie" ? "сессия (cookie)" : (a.mode === "apikey" ? "API-ключ" : "вход по паролю");
    if (limited) modeText = "⚠️ в лимите";
    else if (cooling) modeText = `⏸ отдыхает до ${new Date(cooldowns[id]).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`;
    el.innerHTML = `
      <div class="avatar">${(a.email || "?").charAt(0).toUpperCase()}</div>
      <div class="acc-info">
        <div class="acc-email"></div>
        <div class="acc-mode">${escapeHtml(modeText)}</div>
      </div>
      <button class="acc-info-btn" title="Статус, приоритет, статистика">⚙</button>
      <button class="acc-del" title="Удалить">✕</button>`;
    el.querySelector(".acc-email").textContent = a.email || id;
    el.addEventListener("click", (e) => {
      if (e.target.classList.contains("acc-del") || e.target.classList.contains("acc-info-btn")) return;
      if (limits[id] || cooling) { limits[id] = false; cooldowns[id] = 0; renderSidebar(); }
      currentId = id;
      rrIndex = Object.keys(accounts).indexOf(id);
      renderSidebar();
      openChat(id, true);
    });
    el.querySelector(".acc-info-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      openAccountModal(id);
    });
    el.querySelector(".acc-del").addEventListener("click", async (e) => {
      e.stopPropagation();
      if (await confirmDialog("Удалить аккаунт", `Удалить аккаунт «${a.email}»? Аккаунт и его данные будут удалены.`, "Удалить")) {
        deleteAccount(id);
      }
    });
    list.appendChild(el);
  }
  // Обновляем GPT-меню аккаунтов, если оно открыто.
  if (getMode() === "gpt" && !$("gptAccList").classList.contains("hidden")) {
    renderGptAccMenu();
  }
}

async function deleteAccount(id) {
  await fetch("/api/accounts/" + id, { method: "DELETE" });
  delete limits[id];
  delete cooldowns[id];
  rrIndex = Math.min(rrIndex, Math.max(0, Object.keys(accounts).length - 2));
  if (currentId === id) {
    currentId = Object.keys(accounts).find((k) => k !== id) || null;
    if (!currentId) showEmpty();
  }
  refreshAccounts();
}

// ---------- Модалка добавления ----------
let addTab = "password";
$("addBtn").addEventListener("click", () => {
  addTab = "password";
  $("modal").classList.remove("hidden");
  $("email").value = "";
  $("password").value = "";
  $("cookie").value = "";
  $("apikey").value = "";
  $("addError").textContent = "";
  switchTab("password");
  $("email").focus();
});
$("cancelAdd").addEventListener("click", () => $("modal").classList.add("hidden"));
document.querySelectorAll(".tab").forEach((t) =>
  t.addEventListener("click", () => switchTab(t.dataset.tab)));

function switchTab(tab) {
  addTab = tab;
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === tab));
  $("pwBox").classList.toggle("hidden", tab !== "password");
  $("ckBox").classList.toggle("hidden", tab !== "cookie");
  $("keyBox").classList.toggle("hidden", tab !== "apikey");
}

$("confirmAdd").addEventListener("click", async () => {
  const email = $("email").value.trim();
  $("addError").textContent = "";
  const btn = $("confirmAdd");
  btn.disabled = true;
  try {
    let res;
    if (addTab === "cookie") {
      const cookie = $("cookie").value.trim();
      if (!cookie) { $("addError").textContent = "Вставь cookie-строку."; return; }
      if (!email) { $("addError").textContent = "Укажи email."; return; }
      res = await fetch("/api/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, mode: "cookie", cookie }),
      });
    } else if (addTab === "apikey") {
      const key = $("apikey").value.trim();
      if (!key) { $("addError").textContent = "Введите API-ключ."; return; }
      res = await fetch("/api/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email || "API-ключ", mode: "apikey", api_key: key }),
      });
    } else {
      if (!email) { $("addError").textContent = "Укажи email."; return; }
      const password = $("password").value;
      if (!password) { $("addError").textContent = "Введите пароль."; return; }
      res = await fetch("/api/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, mode: "password" }),
      });
    }
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || "Не удалось добавить аккаунт");
    $("modal").classList.add("hidden");
    await refreshAccounts();
    currentId = j.id;
    rrIndex = Object.keys(accounts).indexOf(j.id);
    renderSidebar();
    openChat(j.id);
  } catch (e) {
    $("addError").textContent = e.message;
  } finally {
    btn.disabled = false;
  }
});

// ---------- Чат ----------
function openChat(id, animate) {
  currentId = id;
  if (!currentChatId && chats.length) currentChatId = chats[0].id;
  const chat = currentChat();
  $("emptyState").classList.add("hidden");
  $("chatWrap").classList.remove("hidden");
  const modelName = modelShortName(getModel());
  $("chatEmail").innerHTML = `${chat ? chat.name + " · " : ""}${accounts[id]?.email || "аккаунт"}<span class="model-badge">${modelName}</span>`;
  renderConversation(animate);
  $("input").focus();
}

function showEmpty() {
  $("chatWrap").classList.add("hidden");
  $("emptyState").classList.remove("hidden");
  const sug = $("emptySuggestions");
  if (sug) sug.style.display = (accounts && accounts.length) ? "flex" : "none";
}

function renderConversation(animate) {
  const msgs = $("messages");
  msgs.innerHTML = "";
  const chat = currentChat();
  if (!chat) return;
  if (chat.summary) renderSummaryChip(chat);
  for (const m of chat.messages) {
    addMessageEl(m.role, m.text, m.account, m.attachments, m);
  }
  if (animate) {
    msgs.classList.add("switching");
    setTimeout(() => msgs.classList.remove("switching"), 600);
  }
  renderContextMeter();
  scrollDown();
}

// Чип контекста чата (резюме — перенесённое или авто-сохранённое)
function renderSummaryChip(chat) {
  const box = document.createElement("div");
  box.className = "msg summary-chip";
  const auto = chat.summaryUpto ? "🧠 Сохранён контекст чата" : "🗂 Контекст перенесён";
  box.innerHTML = `<span class="sc-icon">${auto === "🧠 Сохранён контекст чата" ? "🧠" : "🗂"}</span><span class="sc-text"></span>` +
                  `<button class="sc-del" title="Удалить контекст">✕</button>`;
  box.querySelector(".sc-text").textContent = `${auto}: ${chat.summary}`;
  box.querySelector(".sc-del").addEventListener("click", () => {
    chat.summary = null;
    chat.summaryUpto = 0;
    chat.messages.forEach((m) => { delete m.summarized; });
    saveChats();
    renderConversation();
  });
  $("messages").appendChild(box);
}

function isImage(a) {
  return /^image\//i.test(a.mime || "") || /\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(a.name || "");
}

function renderAttachments(attachments) {
  const pinQs = appPin ? `?pin=${encodeURIComponent(appPin)}` : "";
  return attachments.map((a) => {
    const mime = (a.mime || "").toLowerCase();
    const name = (a.name || "").toLowerCase();
    if (isImage(a)) {
      return `<a class="attach-img-wrap" href="/api/file/${a.id}${pinQs}" target="_blank" title="${escapeHtml(a.name)}">` +
             `<img class="attach-img" src="/api/file/${a.id}${pinQs}" alt="${escapeHtml(a.name)}" loading="lazy"></a>`;
    }
    if (mime === "application/pdf" || name.endsWith(".pdf")) {
      return `<embed class="pdf-preview" src="/api/file/${a.id}${pinQs}" type="application/pdf">`;
    }
    return `<a class="attach-chip" href="/api/file/${a.id}${pinQs}" target="_blank" title="${escapeHtml(a.name)}">📎 ${escapeHtml(a.name)}</a>`;
  }).join("");
}

// Claude-солнцепёчковый логотип (amber)
const CLAUDE_ICON =
  '<span class="ai-avatar"><svg class="claude-mark" viewBox="0 0 24 24" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg"><g stroke="#FFFFFF" stroke-width="1.6" stroke-linecap="round"><line x1="15.60" y1="12.00" x2="23.20" y2="12.00"/><line x1="15.12" y1="13.80" x2="21.70" y2="17.60"/><line x1="13.80" y1="15.12" x2="17.60" y2="21.70"/><line x1="12.00" y1="15.60" x2="12.00" y2="23.20"/><line x1="10.20" y1="15.12" x2="6.40" y2="21.70"/><line x1="8.88" y1="13.80" x2="2.30" y2="17.60"/><line x1="8.40" y1="12.00" x2="0.80" y2="12.00"/><line x1="8.88" y1="10.20" x2="2.30" y2="6.40"/><line x1="10.20" y1="8.88" x2="6.40" y2="2.30"/><line x1="12.00" y1="8.40" x2="12.00" y2="0.80"/><line x1="13.80" y1="8.88" x2="17.60" y2="2.30"/><line x1="15.12" y1="10.20" x2="21.70" y2="6.40"/></g><circle cx="12" cy="12" r="2.1" fill="#FFFFFF"/></svg></span>';

// HTML для сообщения ассистента
function aiHtml(tag, text, withCursor) {
  return CLAUDE_ICON +
    '<div class="ai-body md">' + (tag || "") + renderMarkdown(text || "") +
    (withCursor ? '<span class="cursor">▍</span>' : "") + '</div>';
}

function addMessageEl(role, text, account, attachments, msg) {
  const msgs = $("messages");
  const el = document.createElement("div");
  el.className = "msg " + role;
  if (role === "error") {
    el.textContent = text;
  } else if (role === "ai" || role === "assistant") {
    const tag = account ? `<span class="tag">от ${escapeHtml(account)}</span>` : "";
    const att = attachments && attachments.length
      ? `<div class="attach-list">${renderAttachments(attachments)}</div>`
      : "";
    el.innerHTML = aiHtml(tag + att, text, false);
    addCopyButton(el, text);
    addDownloadButton(el, text);
    addMarkdownButton(el, text);
    if (msg) {
      addActionButton(el, "↻ Переответить", () => regenerateAnswer(msg));
      renderVariantsButton(el, msg.id);
    }
    addActionButton(el, "💬 Ответить", () => quoteMessage(el, text, account));
  } else {
    const att = attachments && attachments.length
      ? `<div class="attach-list">${renderAttachments(attachments)}</div>`
      : "";
    el.innerHTML = att + escapeHtml(text);
    addCopyButton(el, text);
    if (msg) addActionButton(el, "✎ Редактировать", () => editUserMessage(el, msg));
    addActionButton(el, "💬 Ответить", () => quoteMessage(el, text, account));
  }
  // Закрепление сообщения (закладка).
  const pinBtn = document.createElement("button");
  pinBtn.className = "msg-pin-btn";
  pinBtn.title = "Закрепить/открепить сообщение";
  const chat = currentChat();
  if (chat && msg && getPinnedMsgs(chat.id).includes(msg.id)) {
    pinBtn.textContent = "📌";
    pinBtn.classList.add("on");
    el.classList.add("pinned-msg");
  } else {
    pinBtn.textContent = "📍";
  }
  pinBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!chat || !msg) return;
    togglePinMsg(chat.id, msg.id, el);
    pinBtn.textContent = getPinnedMsgs(chat.id).includes(msg.id) ? "📌" : "📍";
    pinBtn.classList.toggle("on", getPinnedMsgs(chat.id).includes(msg.id));
  });
  const actions = el.querySelector(".msg-actions") || (() => {
    const a = document.createElement("div");
    a.className = "msg-actions";
    el.appendChild(a);
    return a;
  })();
  actions.appendChild(pinBtn);
  msgs.appendChild(el);
  scrollDown();
  return el;
}

// Кнопка-действие в блоке действий под сообщением.
function addActionButton(el, label, handler) {
  const actions = el.querySelector(".msg-actions") || (() => {
    const a = document.createElement("div");
    a.className = "msg-actions";
    el.appendChild(a);
    return a;
  })();
  const btn = document.createElement("button");
  btn.className = "act-btn";
  btn.textContent = label;
  btn.addEventListener("click", handler);
  actions.appendChild(btn);
}

// Перегенерация ответа Claude для указанного сообщения (последнее AI-сообщение).
async function regenerateAnswer(msg) {
  const chat = currentChat();
  if (!chat || !msg) return;
  // Индекс сообщения, которое регенерируем.
  const msgIdx = chat.messages.indexOf(msg);
  if (msgIdx < 0) return;
  // Находим последнее user-сообщение до этого AI-ответа.
  let userIdx = -1;
  for (let i = msgIdx - 1; i >= 0; i--) {
    if (chat.messages[i].role === "user") { userIdx = i; break; }
  }
  if (userIdx < 0) return;
  // Удаляем всё после последнего user-сообщения (старый ответ и всё, что после).
  chat.messages.splice(userIdx + 1);
  saveChats();
  renderConversation(true);
  await sendMessage();
}

// Цитирование сообщения: добавляет строку цитаты и фокус на композер.
function quoteMessage(el, text, account) {
  const box = $("input");
  const quote = `> [${account || "Сообщение"}]\n> ` + (text || "").split("\n").join("\n> ");
  const insert = (box.value ? box.value.trim() + "\n" : "") + quote + "\n";
  box.value = insert;
  box.focus();
  box.scrollIntoView({ behavior: "smooth", block: "end" });
}

// Редактирование сообщения пользователя: временно подменяем на поле ввода.
function editUserMessage(el, msg) {
  const chat = currentChat();
  const idx = chat ? chat.messages.indexOf(msg) : -1;
  if (idx < 0) return;
  if (el.querySelector(".msg-edit-box")) return;
  const textBox = document.createElement("div");
  textBox.className = "msg-edit-box";
  textBox.innerHTML = `<textarea rows="2"></textarea>
    <div class="msg-edit-actions"><button class="primary act-save">Сохранить</button><button class="ghost act-cancel">Отмена</button></div>`;
  el.querySelector(".msg-body") ? el.querySelector(".msg-body").appendChild(textBox) : el.appendChild(textBox);
  textBox.querySelector("textarea").value = msg.text || "";
  textBox.querySelector(".act-save").addEventListener("click", async () => {
    const newText = textBox.querySelector("textarea").value.trim();
    if (!newText) { textBox.remove(); return; }
    msg.text = newText;
    saveChats();
    textBox.remove();
    renderConversation(true);
    await sendMessage(true); // переотправить с изменённым сообщением
  });
  textBox.querySelector(".act-cancel").addEventListener("click", () => textBox.remove());
  textBox.querySelector("textarea").focus();
  textBox.querySelector("textarea").select();
}
function addMarkdownButton(el, text) {
  const actions = el.querySelector(".msg-actions") || (() => {
    const a = document.createElement("div");
    a.className = "msg-actions";
    el.appendChild(a);
    return a;
  })();
  const btn = document.createElement("button");
  btn.className = "act-btn";
  btn.textContent = "⧉ Markdown";
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text || "");
      btn.textContent = "✓ Markdown";
      btn.classList.add("done");
      setTimeout(() => { btn.textContent = "⧉ Markdown"; btn.classList.remove("done"); }, 1600);
    } catch (e) {
      btn.textContent = "⚠ Не скопировано";
      setTimeout(() => { btn.textContent = "⧉ Markdown"; }, 1600);
    }
  });
  actions.appendChild(btn);
}

function addMessage(role, text, account, attachments) {
  const chat = currentChat();
  if (!chat) return addMessageEl(role, text, account, attachments);
  // Уникальный id и порядок — защита от дубликатов и перемешивания при
  // автопереходе/перезагрузке (контекст устойчив).
  chat.messages.push({
    id: "m" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    order: chat.messages.length + 1,
    role, text, account: account || null, attachments: attachments || null,
  });
  if (role === "user" && chat.name === "Новый чат") {
    renameChat(chat.id, text.slice(0, 28) || "Новый чат");
  }
  saveChats();
  return addMessageEl(role, text, account, attachments, chat.messages[chat.messages.length - 1]);
}

function scrollDown() {
  const msgs = $("messages");
  // Автоскроллим только если пользователь уже у нижней части — не рывками
  // не заставляем его читать, когда ответ ещё идёт.
  if (msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 140) {
    msgs.scrollTop = msgs.scrollHeight;
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------- Копирование сообщения ----------
function addCopyButton(el, text) {
  const actions = document.createElement("div");
  actions.className = "msg-actions";
  const btn = document.createElement("button");
  btn.className = "copy-btn";
  btn.textContent = "⧉ Скопировать";
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text || "");
      btn.textContent = "✓ Скопировано";
      btn.classList.add("done");
      setTimeout(() => { btn.textContent = "⧉ Скопировать"; btn.classList.remove("done"); }, 1600);
    } catch (e) {
      btn.textContent = "⚠ Не скопировано";
      setTimeout(() => { btn.textContent = "⧉ Скопировать"; }, 1600);
    }
  });
  actions.appendChild(btn);
  el.appendChild(actions);
}

// ---------- Скачивание ответа Claude как файл ----------
// Ищет блок кода с именем файла (```lang filename="x.pptx" или filename первой строкой)
// и скачивает его содержимое под этим именем. Иначе скачивает весь ответ как .md.
function downloadAnswer(text) {
  // 1) Имя в info-строке fence: ```lang filename="x.ext"  (или filename=x.ext)
  const fenceRe = /```[^\n]*filename\s*=\s*["']?([^"'\s\n]+)["']?[^\n]*\n([\s\S]*?)```/;
  let m = text.match(fenceRe);
  if (m) {
    saveTextAsFile(m[2].replace(/\n$/, ""), m[1].trim());
    return;
  }
  // 2) Имя первой строкой внутри блока: ```\nfilename: x.ext\n  (или filename=x.ext)
  const innerRe = /```[^\n]*\nfilename[\s:=]+["']?([^\n"']+)["']?\s*\n([\s\S]*?)```/;
  m = text.match(innerRe);
  if (m) {
    const name = m[1].trim().split(/\s+/)[0];
    saveTextAsFile(m[2].replace(/\n$/, ""), name);
    return;
  }
  // 3) Никакого имени — скачиваем весь ответ как markdown.
  const chat = currentChat();
  const safe = (chat ? chat.name : "ответ").replace(/[^\w\-.]+/g, "_").slice(0, 40) || "ответ";
  saveTextAsFile(text, `${safe}.md`);
}

function saveTextAsFile(content, filename) {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Кнопка скачивания на ответе Claude
function addDownloadButton(el, text) {
  const actions = el.querySelector(".msg-actions") || (() => {
    const a = document.createElement("div");
    a.className = "msg-actions";
    el.appendChild(a);
    return a;
  })();
  const btn = document.createElement("button");
  btn.className = "copy-btn";
  btn.textContent = "⬇ Скачать";
  btn.addEventListener("click", () => downloadAnswer(text));
  actions.appendChild(btn);
}

// ---------- Простой Markdown-рендер ----------
function renderMarkdown(text) {
  let t = escapeHtml(text);
  // блоки кода (info-строка может содержать filename="x" и т.п. — берём всё до перевода строки)
  t = t.replace(/```([^\n]*)\n([\s\S]*?)```/g, (m, info, code) => {
    const lang = (info || "").trim().split(/\s+/)[0] || "code";
    const codeClean = code.replace(/\n$/, "");
    return `<div class="code-block"><div class="code-bar"><span class="code-lang">${escapeHtml(lang)}</span>` +
           `<button class="code-copy" type="button" title="Скопировать код">⧉ Код</button></div>` +
           `<pre><code>${codeClean}</code></pre></div>`;
  });
  // заголовки
  t = t.replace(/^###\s+(.*)$/gm, "<p><strong>$1</strong></p>");
  t = t.replace(/^##\s+(.*)$/gm, "<p><strong>$1</strong></p>");
  t = t.replace(/^#\s+(.*)$/gm, "<p><strong>$1</strong></p>");
  // встроенный код
  t = t.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  // жирный / курсив
  t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  t = t.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  // ссылки [text](url) — url раскодируем обратно
  t = t.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (m, label, url) =>
    `<a href="${url.replace(/&amp;/g, "&")}" target="_blank" rel="noopener">${label}</a>`);
  // списки
  t = t.replace(/(?:^|\n)((?:[-*] .*(?:\n|$))+)/g, (m) => {
    const items = m.trim().split("\n").map((line) => `<li>${line.replace(/^[-*] /, "")}</li>`).join("");
    return "\n<ul>" + items + "</ul>";
  });
  // пустые строки между блоками
  t = t.replace(/\n{2,}/g, "\n");
  return t.replace(/\n/g, "<br>");
}

// ---------- Typing-индикатор ----------
function showTyping(on) {
  $("typing").classList.toggle("hidden", !on);
}

// ---------- Экран входа по PIN ----------
function showLock(mode, allowCancel) {
  lockMode = mode;
  lockWasUnlocked = !!allowCancel;
  $("lockScreen").classList.remove("hidden");
  $("lockError").textContent = "";
  $("lockPin").value = "";
  if (!lockSet) {
    $("lockHint").textContent = "Сначала создайте PIN — он защитит приложение с аккаунтами и чатами.";
    $("lockSubmit").textContent = "Создать PIN";
    $("lockChange").classList.add("hidden");
    $("lockCancel").classList.add("hidden");
  } else {
    $("lockHint").textContent = "Введите PIN, чтобы открыть приложение.";
    $("lockSubmit").textContent = "Открыть";
    $("lockChange").classList.remove("hidden");
    $("lockCancel").classList.toggle("hidden", !allowCancel);
  }
  $("lockPin").focus();
}

function enterApp() {
  $("lockScreen").classList.add("hidden");
  unlocked = true;
  sessionStorage.setItem("cc_unlocked", "1");
  renderSidebar();
  renderChatList();
  if (Object.keys(accounts).length) {
    if (!currentId || !accounts[currentId]) currentId = Object.keys(accounts)[0];
    if (!currentChatId) newChat();
    openChat(currentId);
  } else {
    showEmpty();
  }
}

function lockApp() {
  unlocked = false;
  sessionStorage.removeItem("cc_unlocked");
  showLock("check", false);
}

$("lockSubmit").addEventListener("click", async () => {
  const pin = $("lockPin").value;
  $("lockError").textContent = "";
  if (!pin) { $("lockError").textContent = "Введите PIN."; return; }
  const btn = $("lockSubmit");
  btn.disabled = true;
  try {
    let res;
    if (!lockSet) {
      res = await fetch("/api/lock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "setup", pin }),
      });
    } else {
      res = await fetch("/api/lock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "check", pin }),
      });
    }
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || "Ошибка входа");
    // Сохранить PIN для доступа к файлам и cookie разблокировки
    appPin = pin;
    localStorage.setItem("cloudchat.pin", pin);
    if (lockSet) {
      await fetch("/api/lock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "unlock", pin }),
      }).catch(() => {});
    }
    lockSet = true;
    enterApp();
  } catch (e) {
    $("lockError").textContent = e.message;
    btn.disabled = false;
    $("lockPin").focus();
  }
});

$("lockPin").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("lockSubmit").click();
});

$("lockCancel").addEventListener("click", () => {
  if (lockWasUnlocked) enterApp();
  else showLock("check", false);
});

$("lockChange").addEventListener("click", () => {
  $("pinOld").value = "";
  $("pinNew").value = "";
  $("pinConfirm").value = "";
  $("pinError").textContent = "";
  $("pinModal").classList.remove("hidden");
  $("pinOld").focus();
});

$("pinCancel").addEventListener("click", () => $("pinModal").classList.add("hidden"));

$("pinSave").addEventListener("click", async () => {
  const oldPin = $("pinOld").value;
  const newPin = $("pinNew").value;
  const confirmPin = $("pinConfirm").value;
  $("pinError").textContent = "";
  if (!oldPin) { $("pinError").textContent = "Введите текущий PIN."; return; }
  if (newPin.length < 4) { $("pinError").textContent = "Новый PIN — минимум 4 символа."; return; }
  if (newPin !== confirmPin) { $("pinError").textContent = "PIN не совпадает."; return; }
  const btn = $("pinSave");
  btn.disabled = true;
  try {
    const res = await fetch("/api/lock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "change", old_pin: oldPin, new_pin: newPin }),
    });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || "Не удалось сменить PIN");
    appPin = newPin;
    localStorage.setItem("cloudchat.pin", newPin);
    $("pinModal").classList.add("hidden");
    addMessage("error", "✅ PIN успешно изменён.");
  } catch (e) {
    $("pinError").textContent = e.message;
  } finally {
    btn.disabled = false;
  }
});

// ---------- Секретная ссылка (share-link) ----------
function shareUrl() {
  return location.origin + location.pathname + (location.search || "");
}
async function openShareModal() {
  $("shareState").textContent = "⏳ Загрузка…";
  try {
    const res = await fetch("/api/lock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "access", mode: "view" }),
    });
    const j = await res.json();
    if (!res.ok) { $("shareState").textContent = "❌ " + (j.error || "Ошибка"); return; }
    renderShareToken(j.token || "");
  } catch (e) {
    $("shareState").textContent = "❌ " + (e.message || e);
  }
  $("shareModal").classList.remove("hidden");
}
function renderShareToken(token) {
  $("shareToken").textContent = token ? token : "токен не создан (нет ссылки)";
  if (token) {
    $("shareLink").value = shareUrl() + (shareUrl().includes("?") ? "&" : "?") + "access=" + encodeURIComponent(token);
    $("shareState").textContent = "✅ Ссылка готова. Кто зайдёт по ней — разблокируется автоматически.";
  } else {
    $("shareLink").value = "—";
    $("shareState").textContent = "Создайте токен, чтобы получить рабочую ссылку.";
  }
}
async function regenShareToken() {
  $("shareState").textContent = "⏳ Создование нового токена…";
  try {
    const res = await fetch("/api/lock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "access", mode: "generate" }),
    });
    const j = await res.json();
    if (!res.ok) { $("shareState").textContent = "❌ " + (j.error || "Ошибка"); return; }
    renderShareToken(j.token || "");
    toast("✅ Новый токен создан — старая ссылка больше не работает.");
  } catch (e) {
    $("shareState").textContent = "❌ " + (e.message || e);
  }
}
async function revokeShareToken() {
  if (!(await confirmDialog("Ссылка", "Отозвать текущий токен доступа? Старая ссылка перестанет работать.", "Отозвать"))) return;
  try {
    const res = await fetch("/api/lock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "access", mode: "revoke" }),
    });
    const j = await res.json();
    if (!res.ok) { $("shareState").textContent = "❌ " + (j.error || "Ошибка"); return; }
    renderShareToken("");
    toast("✅ Токен отозван.");
  } catch (e) {
    $("shareState").textContent = "❌ " + (e.message || e);
  }
}
$("shareBtn").addEventListener("click", openShareModal);
$("shareClose").addEventListener("click", () => $("shareModal").classList.add("hidden"));
$("shareModal").addEventListener("click", (e) => { if (e.target === $("shareModal")) $("shareModal").classList.add("hidden"); });
$("shareRegen").addEventListener("click", regenShareToken);
$("shareRevoke").addEventListener("click", revokeShareToken);
$("shareCopy").addEventListener("click", async () => {
  const val = $("shareLink").value;
  if (!val || val === "—") { toast("❌ Нет ссылки для копирования."); return; }
  try { await navigator.clipboard.writeText(val); toast("✅ Ссылка скопирована в буфер."); }
  catch (e) { $("shareLink").select(); document.execCommand("copy"); toast("✅ Ссылка скопирована."); }
});

// Признаки ошибки лимита / перегрузки / невалидной сессии
function isRateLimit(err) {
  return /(429|529|rate.?limit|quota|overloaded|too many|лимит|слишком много|401|403)/i.test(err);
}

// Список аккаунтов для попытки: по кругу (round-robin), пропуская «в лимите» и «на паузе».
function accountOrder() {
  const ids = Object.keys(accounts);
  if (!ids.length) return [];
  let order = ids.slice();
  if (rrIndex > 0 && rrIndex < order.length) {
    order = order.splice(rrIndex).concat(order);
  }
  // Каскадная переадресация: аккаунты с бóльшим приоритетом пробуются первыми.
  const prio = getPriority();
  order = order.slice().sort((a, b) => (prio[b] || 0) - (prio[a] || 0));
  const now = Date.now();
  const ok = order.filter((id) => !limits[id] && !(cooldowns[id] && cooldowns[id] > now));
  return ok.length ? ok : order; // если все в лимите/на паузе — попробуем все
}

// ---------- Файлы ----------
$("attachBtn").addEventListener("click", () => $("fileInput").click());
$("fileInput").addEventListener("change", (e) => {
  for (const f of e.target.files) selectedFiles.push(f);
  e.target.value = "";
  renderChips();
});

function renderChips() {
  const box = $("chips");
  box.innerHTML = "";
  for (let i = 0; i < selectedFiles.length; i++) {
    const f = selectedFiles[i];
    const chip = document.createElement("div");
    chip.className = "chip";
    chip.innerHTML = `<span>📎 ${escapeHtml(f.name)} <b>${formatSize(f.size)}</b></span>`;
    const x = document.createElement("button");
    x.className = "chip-x";
    x.textContent = "✕";
    x.addEventListener("click", () => { selectedFiles.splice(i, 1); renderChips(); });
    chip.appendChild(x);
    box.appendChild(chip);
  }
}

function formatSize(n) {
  if (n < 1024) return n + " Б";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " КБ";
  return (n / 1024 / 1024).toFixed(1) + " МБ";
}

function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1]);
    r.onerror = () => reject(new Error("Не удалось прочитать файл"));
    r.readAsDataURL(file);
  });
}

async function uploadFiles(files) {
  const out = [];
  const MAX_BYTES = 25 * 1024 * 1024;
  for (const f of files) {
    try {
      if (f.size > MAX_BYTES) {
        addMessage("error", `⚠️ Файл «${f.name}» слишком большой (${formatSize(f.size)}) — максимум 25 МБ. Разбейте или сократите файл.`);
        continue;
      }
      const data = await readAsBase64(f);
      const res = await fetch("/api/upload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: f.name, mime: f.type || "application/octet-stream", data }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || "upload failed");
      out.push({ id: j.id, name: f.name, mime: j.mime, size: j.size });
    } catch (e) {
      addMessage("error", `⚠️ Файл «${f.name}» не загрузился: ${e.message}`);
    }
  }
  return out;
}

// ---------- Суммирование чата (генерация резюме для переноса контекста) ----------
function chatTextForSummary(chat) {
  return chat.messages
    .filter((m) => m.role !== "error")
    .map((m) => `${m.role === "assistant" ? "Claude" : "Пользователь"}: ${m.text}`)
    .join("\n");
}

// Зовёт Claude, чтобы она кратко подвела итог заданного текста.
async function summarizeText(text) {
  if (!text) return null;
  // Если внешний ИИ настроен — используем его: качественные итоги для контекста.
  if (!_aiConfig) await loadAIConfig();
  if (aiConfigured()) {
    try {
      const res = await fetch("/api/context/boost", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (res.ok) {
        const j = await res.json();
        if (j && j.summary) return j.summary;
      }
    } catch (e) { /* откатимся к суммаризации через Claude ниже */ }
  }
  const prompt =
    "Кратко, в 4-6 предложениях, подведи итог этого диалога. " +
    "Сохрани ключевые факты, решения, числа и задачи, чтобы контекст можно было перенести в новый чат.\n\n" +
    text.slice(-6000);
  const order = accountOrder();
  if (!order.length) return null;
  for (const id of order) {
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account_id: id, messages: [{ role: "user", text: prompt }], attachments: [] }),
      });
      if (!res.ok) continue;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "", full = "", err = null;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith("data:")) continue;
          let j;
          try { j = JSON.parse(line.slice(5).trim()); } catch (e) { continue; }
          if (j.error) { err = j.error; break; }
          if (j.text) full += j.text;
        }
        if (err) break;
      }
      if (full) return full.trim();
    } catch (e) { /* попробуем следующий аккаунт */ }
  }
  return null;
}

// Зовёт Claude, чтобы она кратко подвела итог диалога.
async function summarizeChat() {
  const chat = currentChat();
  if (!chat || !chat.messages.length) return null;
  return summarizeText(chatTextForSummary(chat));
}

// ---------- Авто-суммаризация (rolling summary) ----------
// Если чат длинный, прошлое автоматически сокращается в итог, который
// хранится в самом чате и вставляется в каждый запрос — контекст не теряется.
async function maybeAutoSummarize(chat) {
  if (chat.summary) return; // уже есть итог — не дублируем
  const contentMsgs = chat.messages.filter((m) => m.role !== "error");
  const total = contentMsgs.length;
  if (total <= SUMMARY_THRESHOLD) return;
  // Суммаризируем всё, кроме последних SUMMARY_KEEP «сырых» сообщений.
  const cut = Math.max(0, total - SUMMARY_KEEP);
  const older = contentMsgs
    .slice(0, cut)
    .map((m) => `${m.role === "assistant" ? "Claude" : "Пользователь"}: ${m.text}`)
    .join("\n");
  if (!older.trim()) return;
  chat.summary = await summarizeText(older);
  if (chat.summary) {
    // Помечаем старые сообщения, чтобы дальше их не отправлять повторно
    // (их контекст уже в итог) и не суммировать снова.
    chat.summaryUpto = cut;
    contentMsgs.forEach((m, idx) => { if (idx < cut) m.summarized = true; });
    saveChats();
    // Важно: не вызываем renderConversation() — это уничтожит элемент
    // ответа, который сейчас ещё идёт в поток. Вставляем чип контекста
    // мягко (без пересборки списка).
    ensureSummaryChip(chat);
    addMessage("error", "🧠 Контекст сохранён: длинный чат сокращён в итог, начало разговора не потеряно.");
  }
}

// Вставляет чип контекста в начало списка, если его ещё нет.
function ensureSummaryChip(chat) {
  const msgs = $("messages");
  if (msgs.querySelector(".summary-chip")) return;
  const box = document.createElement("div");
  box.className = "msg summary-chip";
  box.innerHTML = `<span class="sc-icon">🧠</span><span class="sc-text"></span>` +
                  `<button class="sc-del" title="Удалить контекст">✕</button>`;
  box.querySelector(".sc-text").textContent = `🧠 Сохранён контекст чата: ${chat.summary}`;
  box.querySelector(".sc-del").addEventListener("click", () => {
    chat.summary = null;
    chat.summaryUpto = 0;
    chat.messages.forEach((m) => { delete m.summarized; });
    saveChats();
    renderConversation();
  });
  msgs.insertBefore(box, msgs.firstChild);
  scrollDown();
}

// Передать контекст: резюме текущего чата → новый чат с этим контекстом.
$("transferBtn").addEventListener("click", async () => {
  const chat = currentChat();
  if (!chat) return;
  if (!chat.messages.length) { confirmDialog("Перенос контекста", "В текущем чате нет сообщений — контекст переносить нечего.", "Хорошо"); return; }
  addMessage("error", "⏳ Генерирую резюме контекста…");
  const summary = await summarizeChat();
  if (!summary) {
    addMessage("error", "⚠️ Не удалось сгенерировать резюме — проверьте аккаунты и лимиты.");
    return;
  }
  // Сохраняем резюме в память и создаём новый чат с контекстом.
  addMemory(chat.id, chat.name, summary);
  const fresh = newChat(summary);
  fresh.name = "Продолжение с контекстом";
  saveChats();
  renderChatList();
  openChat(currentId);
  addMessage("error", `✅ Контекст перенесён в новый чат:\n${summary}`);
});

// ---------- Память между чатами ----------
$("memoryBtn").addEventListener("click", async () => {
  const mem = loadMemory();
  if (!mem.length) { confirmDialog("Память", "Память пустая — нет итогов чатов.", "Хорошо"); return; }
  const list = mem.map((m, i) => `${i + 1}. [${m.name}]\n${m.summary}`).join("\n\n");
  if (await confirmDialog("Общая память", `Общая память (${mem.length} итогов):\n\n${list}\n\nОчистить память?`, "Очистить")) {
    clearMemory();
    renderChatList();
    addMessage("error", "✅ Память между чатами очищена.");
  }
});

// ---------- Внешний ИИ для улучшения контекста (суммаризация) ----------
let _aiConfig = null;

async function loadAIConfig(refresh) {
  if (_aiConfig && !refresh) return _aiConfig;
  try {
    const res = await fetch("/api/context/config");
    _aiConfig = await res.json();
  } catch (e) { _aiConfig = null; }
  return _aiConfig;
}
function aiConfigured() {
  return !!(_aiConfig && _aiConfig.provider && _aiConfig.api_key_set);
}
function fillProviderSelect(cfg) {
  const sel = $("boostProvider");
  sel.innerHTML = "";
  const providers = (cfg && cfg.providers) || {};
  for (const [key, val] of Object.entries(providers)) {
    const opt = document.createElement("option");
    opt.value = key;
    opt.textContent = val.name + (key === "custom" ? " (ввести самим)" : "");
    sel.appendChild(opt);
  }
  if (cfg && cfg.provider && providers[cfg.provider]) sel.value = cfg.provider;
}
function onBoostProviderChange() {
  const provider = $("boostProvider").value;
  const wrap = $("boostCustomUrlWrap");
  wrap.style.display = (provider === "custom") ? "" : "none";
  const models = (_aiConfig && _aiConfig.providers && _aiConfig.providers[provider] && _aiConfig.providers[provider].models) || [];
  if (!$("boostModel").value && models.length) $("boostModel").value = models[0];
}
async function openBoostModal() {
  const cfg = await loadAIConfig(true);
  fillProviderSelect(cfg);
  onBoostProviderChange();
  $("boostBaseUrl").value = (cfg.base_url || "");
  $("boostModel").value = (cfg.model || "");
  $("boostApiKey").value = "";
  const state = $("boostKeyState");
  if (cfg.api_key_set) state.textContent = "✅ Ключ уже сохранён: " + (cfg.api_key_masked || "****");
  else state.textContent = "Ключ ещё не задан — введите для активации.";
  $("boostResult").textContent = "";
  $("boostRun").disabled = false;
  $("boostModal").classList.remove("hidden");
}
function closeBoostModal() { $("boostModal").classList.add("hidden"); }
async function saveAIConfig() {
  const payload = {
    provider: $("boostProvider").value,
    api_key: $("boostApiKey").value,
    model: $("boostModel").value.trim(),
    base_url: $("boostBaseUrl").value.trim(),
  };
  try {
    const res = await fetch("/api/context/config", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const j = await res.json();
    if (!res.ok) { toast("❌ " + (j.error || "Ошибка сохранения")); return; }
    toast("✅ Настройки ИИ-контекста сохранены.");
    $("boostApiKey").value = "";
    _aiConfig = null;
    const cfg = await loadAIConfig(true);
    $("boostKeyState").textContent = cfg.api_key_set ? "✅ Ключ уже сохранён: " + (cfg.api_key_masked || "****") : "Ключ ещё не задан.";
  } catch (e) { toast("❌ " + (e.message || e)); }
}
async function testAIConfig() {
  const payload = {
    provider: $("boostProvider").value,
    api_key: $("boostApiKey").value,
    model: $("boostModel").value.trim(),
    base_url: $("boostBaseUrl").value.trim(),
  };
  $("boostKeyState").textContent = "⏳ Проверка…";
  try {
    const res = await fetch("/api/context/test", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const j = await res.json();
    if (j.ok) {
      $("boostKeyState").textContent = "✅ Ключ работает (ИИ ответил: " + (j.reply || "OK") + ")";
      toast("✅ Внешний ИИ доступен.");
    } else {
      $("boostKeyState").textContent = "❌ " + (j.error || "Ошибка");
      toast("❌ " + (j.error || "Ошибка проверки"));
    }
  } catch (e) {
    $("boostKeyState").textContent = "❌ " + (e.message || e);
  }
}
async function runBoost() {
  const chat = currentChat();
  if (!chat || !chat.messages.length) { $("boostResult").textContent = "❌ Нет текущего чата с сообщениями."; return; }
  const text = chatTextForSummary(chat);
  if (!text) { $("boostResult").textContent = "❌ В чате нет текста для суммаризации."; return; }
  if (!aiConfigured()) {
    const cfg = await loadAIConfig(true);
    if (!cfg.provider || !cfg.api_key_set) {
      $("boostResult").textContent = "❌ Внешний ИИ не настроен. Сохраните провайдер и API-ключ выше.";
      return;
    }
  }
  $("boostRun").disabled = true;
  $("boostResult").textContent = "⏳ Внешний ИИ суммирует чат…";
  try {
    const res = await fetch("/api/context/boost", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const j = await res.json();
    if (!res.ok) { $("boostResult").textContent = "❌ " + (j.error || "Ошибка"); return; }
    // Применяем итог как summary чата — он сразу попадает в контекст Claude.
    chat.summary = j.summary;
    chat.summaryUpto = 1;
    saveChats();
    renderConversation();
    syncChatsToServer();
    toast("✅ Контекст чата улучшен внешним ИИ и применён.");
    $("boostResult").textContent = "✅ Итоги применены к чату и пойдут в контекст.";
  } catch (e) {
    $("boostResult").textContent = "❌ " + (e.message || e);
  } finally {
    $("boostRun").disabled = false;
  }
}

$("boostBtn").addEventListener("click", openBoostModal);
$("boostClose").addEventListener("click", closeBoostModal);
$("boostModal").addEventListener("click", (e) => { if (e.target === $("boostModal")) closeBoostModal(); });
$("boostProvider").addEventListener("change", onBoostProviderChange);
$("boostSave").addEventListener("click", saveAIConfig);
$("boostTest").addEventListener("click", testAIConfig);
$("boostRun").addEventListener("click", runBoost);

// ---------- Экспорт / импорт чатов ----------
function exportChat() {
  if (!chats.length) { confirmDialog("Экспорт", "Чатов для экспорта нет.", "Хорошо"); return; }
  const data = JSON.stringify({ chats, exportedAt: new Date().toISOString() }, null, 2);
  const blob = new Blob([data], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `cloudchat-chats-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}
$("exportBtn").addEventListener("click", () => exportChat());

$("importBtn").addEventListener("click", () => $("importFile").click());
$("importFile").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    const incoming = Array.isArray(data) ? data : data.chats;
    if (!Array.isArray(incoming)) throw new Error("Некорректный файл чата");
    if (!(await confirmDialog("Загрузка чатов", `Загрузить ${incoming.length} чат(ов) из файла? Текущие чаты будут заменены.`, "Загрузить"))) return;
    chats = incoming;
    currentChatId = chats.length ? chats[0].id : null;
    saveChats();
    renderChatList();
    if (currentId) openChat(currentId); else showEmpty();
    addMessage("error", `✅ Загружено ${incoming.length} чат(ов).`);
  } catch (err) {
    confirmDialog("Ошибка", "Не удалось загрузить файл: " + err.message, "Хорошо");
  } finally {
    e.target.value = "";
  }
});

// ---------- Ввод: Enter — отправить, Shift+Enter — новая строка ----------
$("input").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("chatForm").requestSubmit();
  }
});
$("input").addEventListener("input", () => {
  $("input").style.height = "auto";
  $("input").style.height = Math.min($("input").scrollHeight, 160) + "px";
});

$("chatForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (sending) return;
  const text = $("input").value.trim();
  if (!text && !selectedFiles.length) return;
  $("input").value = "";
  $("input").style.height = "auto";

  if (!currentChatId) newChat();

  let attachments = [];
  if (selectedFiles.length) {
    uploading = true;
    attachments = await uploadFiles(selectedFiles);
    uploading = false;
    selectedFiles = [];
    renderChips();
  }
  await sendMessage(text || (attachments.length ? "(см. файлы)" : ""), attachments);
});

// ---------- Отправка сообщения ----------
async function sendMessage(text, attachments, reedit) {
  const order = accountOrder();
  if (!order.length) { addMessage("error", "Нет аккаунтов — добавь хотя бы один."); return; }

  // Если текст не передан явно (reedit/простой Enter), берём из композера.
  if (text === undefined) {
    text = $("input").value.trim();
    if (!text) return;
    $("input").value = "";
    autoGrow($("input"));
  }

  if (!currentId) currentId = order[0];

  if ($("chatWrap").classList.contains("hidden")) openChat(order[0]);
  // При редактировании не дублируем старое user-сообщение.
  if (!reedit) addMessage("user", text, null, attachments);
  showTyping(true);
  recordStat(currentId, "send");


  let lastErr = null;
  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    currentId = id;
    $("chatEmail").textContent = `${currentChat()?.name || ""} · ${accounts[id]?.email || "аккаунт"}`;
    renderSidebar();

    sending = true;
    $("sendBtn").disabled = true;
    const aiEl = addMessageEl("ai", "");
    aiEl.querySelector(".msg-actions")?.remove();
    let full = "";
    let err = null;
    let filesSkipped = null;
    let allAtts = [];

    try {
      const chat = currentChat();
      // Авто-суммаризация длинного чата (контекст не теряется).
      maybeAutoSummarize(chat);
      const msgs = chat.messages
        .filter((m) => m.role !== "error" && !m.summarized)
        .map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", text: m.text }));

      // Вложения из истории + текущие, которые ещё не дошли до аккаунта.
      // Уже доставленные файлы не шлём повторно (экономия трафика).
      const seenAtt = new Set();
      for (const m of chat.messages) {
        for (const a of (m.attachments || [])) {
          if (a && a.id && !seenAtt.has(a.id) && !deliveredFiles.has(a.id)) {
            seenAtt.add(a.id); allAtts.push(a);
          }
        }
      }
      for (const a of (attachments || [])) {
        if (a && a.id && !seenAtt.has(a.id)) { seenAtt.add(a.id); allAtts.push(a); }
      }

      // Контекст между чатами: резюме текущего чата + память других чатов.
      const summary = chat && chat.summary ? chat.summary : "";
      const memory = getMemoryStrings(chat ? chat.id : null);

      const systemPrompt = getSystemPrompt();
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account_id: id, chat_id: chat ? chat.id : null, messages: msgs, attachments: allAtts, summary, memory, model: getModel(), system: systemPrompt }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new Error(j.error || `HTTP ${res.status}`);
      }

      // SSE поток
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          let j;
          try {
            j = JSON.parse(data);
          } catch (e) {
            continue;
          }
          if (j.meta) {
            if (j.meta.skipped && j.meta.skipped.length) filesSkipped = j.meta.skipped;
            continue;
          }
          if (j.error) {
            err = j.error;
            break;
          }
          if (j.text) {
            full += j.text;
            showTyping(false);
            aiEl.innerHTML = aiHtml(aiTag(accounts[id] && accounts[id].email), full, true);
            scrollDown();
          }
        }
        if (err) break;
      }
    } catch (ex) {
      err = ex.message;
    } finally {
      sending = false;
      $("sendBtn").disabled = false;
      showTyping(false);
      aiEl.querySelector(".cursor")?.remove();
    }

    if (err && isRateLimit(err)) {
      limits[id] = true;
      cooldowns[id] = Date.now() + 60 * 60 * 1000; // пауза 1 час после лимита
      renderSidebar();
      recordStat(id, "ratelimit");
      lastErr = err;
      addMessage("error", `⚠️ Аккаунт «${accounts[id].email}» в лимите (${err}). Пробуем следующий…`);
      continue;
    }

    if (err && !full) {
      aiEl.classList.remove("ai");
      aiEl.classList.add("error");
      const errBox = document.createElement("div");
      errBox.innerHTML = `<span class="err-text">⚠️ ${escapeHtml(err)}</span>`;
      const retryBtn = document.createElement("button");
      retryBtn.className = "act-btn";
      retryBtn.textContent = "↻ Повторить";
      retryBtn.addEventListener("click", async () => {
        retryBtn.remove();
        await sendMessage(); // повторная попытка с того же текста
      });
      errBox.appendChild(retryBtn);
      aiEl.textContent = "";
      aiEl.appendChild(errBox);
      recordStat(id, "error");
      scrollDown();
      // Сетевая/серверная ошибка — кладём в offline- очередь для автоматической перепопытки.
      if (isNetworkError(err)) scheduleOfflineRetry(text, attachments);
      // Если это конец всех аккаунтов — попытаемся отдать из локального кэша/очереди.
      if (i === order.length - 1 && isNetworkError(err) && offlineQueue.length) {
        await processOfflineQueue();
      }
      return;
    }
    if (err && full) {
      addMessage("error", `⚠️ Поток прерван (${err}), сохранён частичный ответ.`);
      err = null;
    }

    // Успех
    limits[id] = false;
    cooldowns[id] = 0;
    recordStat(id, "answer");
    // Отметить вложения как доставленные (дальше не шлём повторно).
    for (const a of allAtts) if (a && a.id) deliveredFiles.add(a.id);
    full = full || "(пустой ответ)";
    try {
    const chat = currentChat();
    const savedMsg = {
      id: "m" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      order: chat.messages.length + 1,
      role: "assistant", text: full, account: accounts[id].email, attachments: null,
    };
    chat.messages.push(savedMsg);
    saveChats();
    // Запущу авто-суммаризацию, если чат уже стал длинным.
    maybeAutoSummarize(chat);
    aiEl.innerHTML = aiHtml(aiTag(accounts[id] && accounts[id].email), full, false);
    addCopyButton(aiEl, full);
    addDownloadButton(aiEl, full);
    addMarkdownButton(aiEl, full);
    addActionButton(aiEl, "↻ Переответить", () => regenerateAnswer(savedMsg));
    renderVariantsButton(aiEl, savedMsg.id);
    const askMoreBtn = document.createElement("button");
    askMoreBtn.className = "act-btn";
    askMoreBtn.textContent = "↻ Спросить ещё";
    askMoreBtn.addEventListener("click", () => askMore(text));
    aiEl.querySelector(".msg-actions").appendChild(askMoreBtn);
    saveVariants(savedMsg.id, full, getModel());
    } catch (saveErr) {
      aiEl.innerHTML = aiHtml(aiTag(accounts[id] && accounts[id].email), full, false);
      addCopyButton(aiEl, full);
      addDownloadButton(aiEl, full);
      addMarkdownButton(aiEl, full);
      addMessage("error", `⚠️ Не удалось сохранить ответ: ${saveErr.message || saveErr}`);
    }
    if (filesSkipped && filesSkipped.length) {
      addMessage("error", `⚠️ Вложения не дошли до аккаунта: ${filesSkipped.join(", ")}`);
    }
    renderSidebar();
    const _canon = Object.keys(accounts);
    rrIndex = (_canon.indexOf(id) + 1) % Math.max(1, _canon.length);
    scrollDown();
    return;
  }

  addMessage("error", "😵 Все аккаунты в лимите: " + lastErr);
  scrollDown();
}

function aiTag(account) {
  return account ? `<span class="tag">от ${escapeHtml(account)}</span>` : "";
}

// ---------- Модель Claude ----------
const MODEL_SHORT = {
  "claude-haiku-4-5": "Haiku",
  "claude-sonnet-4-6": "Sonnet",
  "claude-opus-4-1": "Opus",
};
function getModel() {
  return localStorage.getItem(MODEL_KEY) || "claude-sonnet-4-6";
}
function setModel(m) {
  if (MODEL_SHORT[m]) { localStorage.setItem(MODEL_KEY, m); renderChatList(); }
}
function modelShortName(m) {
  return MODEL_SHORT[m] || (m || "Sonnet");
}
$("modelSelect").addEventListener("change", (e) => setModel(e.target.value));
// Пикап модели под композером (как в Claude.ai) — циклическая смена
const MODEL_ORDER = ["claude-sonnet-4-6", "claude-opus-4-1", "claude-haiku-4-5"];
function refreshModelPill() {
  const el = $("modelPillLabel");
  if (el) el.textContent = modelShortName(getModel());
}
$("modelPill").addEventListener("click", () => {
  const cur = getModel();
  let idx = MODEL_ORDER.indexOf(cur);
  setModel(MODEL_ORDER[(idx + 1) % MODEL_ORDER.length]);
  refreshModelPill();
  if ($("modelSelect")) $("modelSelect").value = getModel();
});

// ---------- Системный промт ----------
function getSystemPrompt() {
  return localStorage.getItem(SYSTEM_KEY) || "";
}
function setSystemPrompt(s) { localStorage.setItem(SYSTEM_KEY, s || ""); }

// ---------- Быстрые промпты ----------
function getPrompts() {
  try { return JSON.parse(localStorage.getItem(PROMPTS_KEY)) || []; }
  catch (e) { return []; }
}
function setPrompts(p) { localStorage.setItem(PROMPTS_KEY, JSON.stringify(p || [])); }

// ---------- Статистика по аккаунтам ----------
function getStats() {
  try { return JSON.parse(localStorage.getItem(STATS_KEY)) || {}; }
  catch (e) { return {}; }
}
function recordStat(accountId, kind) {
  if (!accountId) return;
  const s = getStats();
  s[accountId] = s[accountId] || { answers: 0, errors: 0, ratelimits: 0, sends: 0, lastUsed: 0 };
  if (kind === "send") s[accountId].sends = (s[accountId].sends || 0) + 1;
  else if (kind === "answer") s[accountId].answers = (s[accountId].answers || 0) + 1;
  else if (kind === "error") s[accountId].errors = (s[accountId].errors || 0) + 1;
  else if (kind === "ratelimit") s[accountId].ratelimits = (s[accountId].ratelimits || 0) + 1;
  s[accountId].lastUsed = Date.now();
  localStorage.setItem(STATS_KEY, JSON.stringify(s));
}
function getStatsFor(accountId) { return getStats()[accountId] || { answers: 0, errors: 0, ratelimits: 0, sends: 0, lastUsed: 0 }; }

// ---------- Приоритет аккаунта ----------
function getPriority(accountId) {
  try { return JSON.parse(localStorage.getItem(PRIORITY_KEY)) || {}; } catch (e) { return {}; }
}
function setPriority(accountId, val) {
  const p = getPriority(); p[accountId] = val; localStorage.setItem(PRIORITY_KEY, JSON.stringify(p));
}

// ---------- Offline- очередь: неотправленные сообщения ----------
let offlineQueue = [];
const OFFLINE_KEY = "cloudchat.offline";
function loadOffline() {
  try { offlineQueue = JSON.parse(localStorage.getItem(OFFLINE_KEY)) || []; } catch (e) { offlineQueue = []; }
}
function saveOffline() { localStorage.setItem(OFFLINE_KEY, JSON.stringify(offlineQueue)); }
function isNetworkError(err) {
  const e = (err || "").toString().toLowerCase();
  return e.includes("failed to fetch") || e.includes("networkerror") || e.includes("load failed") ||
    e.includes("err_connection") || e.includes("ECONNRESET") || e.includes("502") || e.includes("503") || e.includes("504");
}
function scheduleOfflineRetry(text, attachments) {
  offlineQueue.push({ text, attachments, ts: Date.now() });
  saveOffline();
  toast(`📶 Запрос чувствовал разрыв сети — поставлен в очередь (${offlineQueue.length}). Попытка возобновления…`);
  if (!offlineTimer) {
    setTimeout(() => processOfflineQueue().catch(() => {}), 4000);
    offlineTimer = setTimeout(() => { offlineTimer = null; }, 5000);
  }
}
async function processOfflineQueue() {
  if (!offlineQueue.length || sending) return;
  const next = offlineQueue.shift();
  saveOffline();
  toast("🔄 Возобновляю запрос из очереди…");
  await sendMessage(next.text, next.attachments);
}
let offlineTimer = null;

// ---------- Уведомление-тост ----------
let toastTimer = null;
function toast(msg) {
  let t = $("toast");
  if (!t) {
    t = document.createElement("div");
    t.id = "toast";
    t.className = "toast";
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 4000);
}

// ---------- Оценка количества токенов ----------
function estimateTokens(text) {
  if (!text) return 0;
  const chars = text.length;
  // Примерная оценка: ~4 символа ≈ 1 токен; для кириллицы/смешанного текста чуть хуже.
  let tokens = Math.ceil(chars / 3.5);
  return tokens;
}
function updateTokenCount() {
  const v = $("input").value;
  const t = estimateTokens(v);
  const el = $("tokenCount");
  if (!el) return;
  if (!v) { el.textContent = ""; return; }
  el.textContent = `~${t} токенов`;
  el.classList.toggle("warn", t > 8000);
}

// ---------- Адаптивная высота композера ----------
function autoGrow(textarea) {
  if (!textarea) return;
  textarea.style.height = "auto";
  textarea.style.height = Math.min(textarea.scrollHeight, 220) + "px";
}

$("delBtn").addEventListener("click", () => {
  if (currentId) deleteAccount(currentId);
});

$("lockBtn").addEventListener("click", lockApp);
$("changePinBtn").addEventListener("click", () => {
  $("pinOld").value = "";
  $("pinNew").value = "";
  $("pinConfirm").value = "";
  $("pinError").textContent = "";
  $("pinModal").classList.remove("hidden");
  $("pinOld").focus();
});

// ---------- Универсальный диалог подтверждения (замена confirm/alert) ----------
let _confirmResolve = null;
function confirmDialog(title, message, okText = "Подтвердить") {
  return new Promise((resolve) => {
    _confirmResolve = resolve;
    $("confirmTitle").textContent = title;
    $("confirmMsg").textContent = message;
    $("confirmOk").textContent = okText;
    $("confirmModal").classList.remove("hidden");
    $("confirmOk").focus();
  });
}
function closeConfirm(result) {
  $("confirmModal").classList.add("hidden");
  if (_confirmResolve) { _confirmResolve(result); _confirmResolve = null; }
}
$("confirmOk").addEventListener("click", () => closeConfirm(true));
$("confirmCancel").addEventListener("click", () => closeConfirm(false));
$("confirmModal").addEventListener("click", (e) => { if (e.target === $("confirmModal")) closeConfirm(false); });

// ---------- Lightbox для картинок + копирование блоков кода (делегирование) ----------
$("messages").addEventListener("click", (e) => {
  const wrap = e.target.closest(".attach-img-wrap");
  if (wrap) {
    const img = wrap.querySelector("img");
    if (img) openLightbox(img.src);
    return;
  }
  const copyBtn = e.target.closest(".code-copy");
  if (copyBtn) {
    const block = copyBtn.closest(".code-block");
    const code = block && block.querySelector("code");
    if (code) {
      navigator.clipboard.writeText(code.textContent).then(() => {
        copyBtn.textContent = "✓ Скопировано";
        copyBtn.classList.add("done");
        setTimeout(() => { copyBtn.textContent = "⧉ Код"; copyBtn.classList.remove("done"); }, 1600);
      }).catch(() => {
        copyBtn.textContent = "⚠ Не скопировано";
        setTimeout(() => { copyBtn.textContent = "⧉ Код"; }, 1600);
      });
    }
  }
});
function openLightbox(src) {
  $("lightboxImg").src = src;
  $("lightbox").classList.remove("hidden");
}
$("lightbox").addEventListener("click", () => $("lightbox").classList.add("hidden"));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    $("lightbox").classList.add("hidden");
    if (!$("confirmModal").classList.contains("hidden")) closeConfirm(false);
  }
});

// ---------- Переименование чата (двойной клик) ----------
let renameTargetId = null;
$("renameCancel").addEventListener("click", () => $("renameModal").classList.add("hidden"));
$("renameOk").addEventListener("click", () => {
  const name = $("renameInput").value.trim();
  if (!name) { $("renameError").textContent = "Введите название."; return; }
  if (renameTargetId) renameChat(renameTargetId, name);
  $("renameModal").classList.add("hidden");
});
$("renameInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("renameOk").click();
});
// Запоминаем id чата в элементе списка, чтобы двойной клик знал, какой чат переименовывать.
const _renderChatListOrig = renderChatList;
renderChatList = function () {
  _renderChatListOrig();
  const list = $("chatList");
  list.querySelectorAll(".chat-item").forEach((el) => {
    el.querySelector(".chat-name").addEventListener("dblclick", (e) => {
      e.stopPropagation();
      renameTargetId = el.dataset.id;
      $("renameInput").value = el.querySelector(".chat-name").textContent;
      $("renameError").textContent = "";
      $("renameModal").classList.remove("hidden");
      $("renameInput").focus();
      $("renameInput").select();
    });
  });
};

// ---------- Модалка промптов / системного промпта ----------
function openPromptsModal() {
  $("systemPrompt").value = getSystemPrompt();
  renderPromptList();
  $("promptInput").value = "";
  $("promptsModal").classList.remove("hidden");
  $("systemPrompt").focus();
}
function renderPromptList() {
  const list = $("promptList");
  list.innerHTML = "";
  const prompts = getPrompts();
  if (!prompts.length) {
    list.innerHTML = '<div class="backup-empty">Быстрых промптов пока нет. Добавьте ниже.</div>';
    return;
  }
  for (const p of prompts) {
    const el = document.createElement("div");
    el.className = "prompt-item";
    el.innerHTML = `<span class="pi-text"></span><button class="pi-del" title="Удалить">✕</button>`;
    el.querySelector(".pi-text").textContent = p;
    el.querySelector(".pi-text").addEventListener("click", () => {
      $("input").value = p;
      autoGrow($("input"));
      $("input").focus();
      $("promptsModal").classList.add("hidden");
    });
    el.querySelector(".pi-del").addEventListener("click", (e) => {
      e.stopPropagation();
      setPrompts(getPrompts().filter((x) => x !== p));
      renderPromptList();
    });
    list.appendChild(el);
  }
}
$("promptsBtn").addEventListener("click", openPromptsModal);
$("promptsCancel").addEventListener("click", () => $("promptsModal").classList.add("hidden"));
$("promptsSave").addEventListener("click", () => {
  setSystemPrompt($("systemPrompt").value);
  $("promptsModal").classList.add("hidden");
  toast("✍ Системный промт и быстрые промпты сохранены.");
});
$("promptAddBtn").addEventListener("click", () => {
  const v = $("promptInput").value.trim();
  if (!v) return;
  const p = getPrompts();
  if (!p.includes(v)) p.push(v);
  setPrompts(p);
  $("promptInput").value = "";
  renderPromptList();
});
$("promptInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("promptAddBtn").click();
});

// ---------- Модалка аккаунта (проверка, приоритет, статистика) ----------
let accountModalId = null;
function openAccountModal(id) {
  accountModalId = id;
  const a = accounts[id] || {};
  $("accountModalTitle").textContent = "Аккаунт: " + (a.email || id);
  $("accountEmailEdit").value = a.email || "";
  const pr = getPriority();
  const prio = (pr[id] == null) ? 1 : pr[id];
  $("accountPriority").value = prio;
  $("accountPriorityVal").textContent = prio;
  $("accountStatus").className = "account-status";
  $("accountStatus").textContent = "Нажмите «Проверить сессию».";
  const st = getStatsFor(id);
  $("accountStats").innerHTML =
    `Отправлено: <b>${st.sends}</b> · Ответов: <b>${st.answers}</b> · Ошибок: <b>${st.errors}</b> · Лимитов: <b>${st.ratelimits}</b>` +
    (st.lastUsed ? `<br>Последний ответ: <b>${new Date(st.lastUsed).toLocaleString("ru-RU")}</b>` : "");
  $("accountModal").classList.remove("hidden");
}
$("accountClose").addEventListener("click", () => $("accountModal").classList.add("hidden"));
$("accountPriority").addEventListener("input", (e) => {
  if (!accountModalId) return;
  setPriority(accountModalId, parseInt(e.target.value, 10));
  $("accountPriorityVal").textContent = e.target.value;
});
$("accountCheckBtn").addEventListener("click", async () => {
  if (!accountModalId) return;
  const st = $("accountStatus");
  st.className = "account-status";
  st.textContent = "Проверка…";
  try {
    const res = await fetch("/api/accounts/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account_id: accountModalId }),
    });
    const j = await res.json();
    if (res.ok && j.ok) {
      st.className = "account-status ok";
      st.textContent = "✓ Сессия активна — аккаунт работает.";
    } else {
      st.className = "account-status bad";
      st.textContent = "✕ Проверка не прошла: " + (j.error || "ошибка");
    }
  } catch (e) {
    st.className = "account-status bad";
    st.textContent = "✕ Не удалось проверить: " + e.message;
  }
});

// ---------- Модалка бэкапа ----------
async function refreshBackupList() {
  const list = $("backupList");
  list.innerHTML = '<div class="backup-empty">Загрузка…</div>';
  try {
    const res = await fetch("/api/backup/list").then((r) => r.json());
    const files = res.files || [];
    if (!files.length) {
      list.innerHTML = '<div class="backup-empty">Бэкапов пока нет. Нажмите «Создать бэкап».</div>';
      return;
    }
    list.innerHTML = "";
    for (const f of files) {
      const el = document.createElement("div");
      el.className = "backup-item";
      const label = f.replace(/^backup-/, "").replace(/-/g, ":");
      el.innerHTML = `<span class="bi-name">📅 ${label}</span>`;
      const restore = document.createElement("button");
      restore.className = "bi-btn";
      restore.textContent = "↻ Восстановить";
      restore.addEventListener("click", () => restoreFromBackup(f));
      el.appendChild(restore);
      const dl = document.createElement("button");
      dl.className = "bi-btn";
      dl.textContent = "⬇ Скачать";
      dl.addEventListener("click", () => { window.open("/api/backup/download/" + encodeURIComponent(f), "_blank"); });
      el.appendChild(dl);
      list.appendChild(el);
    }
  } catch (e) {
    list.innerHTML = '<div class="backup-empty">Не удалось загрузить список бэкапов.</div>';
  }
}
async function createBackup() {
  try {
    const chatsData = chats.map((c) => ({
      id: c.id, name: c.name, pinned: !!c.pinned, summary: c.summary,
      messages: (c.messages || []).map((m) => ({ role: m.role, text: m.text, account: m.account, attachments: m.attachments || [] })),
    }));
    const res = await fetch("/api/backup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chats: chatsData }),
    });
    const j = await res.json();
    if (res.ok && j.ok) {
      toast("💾 Бэкап создан: " + j.file);
      refreshBackupList();
    } else {
      toast("⚠ Не удалось создать бэкап: " + (j.error || "ошибка"));
    }
  } catch (e) {
    toast("⚠ Не удалось создать бэкап: " + e.message);
  }
}
async function restoreFromBackup(fname) {
  if (!await confirmDialog("Восстановить бэкап", `Заменить текущие чаты на содержимое бэкапа «${fname}»? Текущие чаты будут потеряны.`, "Восстановить")) return;
  try {
    const data = await fetch("/api/backup/download/" + encodeURIComponent(fname)).then((r) => r.json());
    const restored = (data.chats || []).map((c) => ({
      id: c.id || ("chat-" + Math.random().toString(36).slice(2, 10)),
      name: c.name || "Чат", pinned: !!c.pinned, summary: c.summary || "",
      messages: (c.messages || []).map((m, i) => ({
        id: m.id || ("m" + i + Date.now().toString(36)),
        order: i + 1, role: m.role === "ai" ? "assistant" : m.role,
        text: m.text || "", account: m.account || "", attachments: m.attachments || [],
      })),
    }));
    chats = restored.length ? restored : chats;
    saveChats();
    renderChatList();
    if (!currentChatId && chats.length) currentChatId = chats[0].id;
    if (currentChatId) openChat(currentId, true);
    toast("↻ Чат восстановлен из бэкапа.");
    $("backupModal").classList.add("hidden");
  } catch (e) {
    toast("⚠ Не удалось восстановить: " + e.message);
  }
}
$("backupBtn").addEventListener("click", () => { refreshBackupList(); $("backupModal").classList.remove("hidden"); });
$("backupClose").addEventListener("click", () => $("backupModal").classList.add("hidden"));
$("backupNowBtn").addEventListener("click", createBackup);

// ---------- Модалка настроек ----------
function openSettingsModal() {
  const mode = localStorage.getItem(THEME_MODE_KEY) || "auto";
  document.querySelectorAll(".theme-opt").forEach((b) => {
    b.classList.toggle("active", (b.dataset.theme || "") === mode);
  });
  const al = parseInt(localStorage.getItem(AUTOLOCK_KEY) || "0", 10);
  $("autoLockSelect").value = String(al);
  $("settingsModal").classList.remove("hidden");
}
$("lockSidebarBtn").addEventListener("click", () => {
  document.body.classList.toggle("sidebar-locked");
  $("lockSidebarBtn").textContent = document.body.classList.contains("sidebar-locked") ? "👁 Показать" : "👁 Меню";
});
$("settingsBtn").addEventListener("click", openSettingsModal);
// Кнопка 👁 Меню в шапке также должна открывать настройки? — нет, здесь только сайдбар-замок.
document.querySelectorAll(".theme-opt").forEach((b) => {
  b.addEventListener("click", () => {
    localStorage.setItem(THEME_MODE_KEY, b.dataset.theme);
    applyTheme(resolveTheme());
    openSettingsModal();
  });
});
$("autoLockSelect").addEventListener("change", (e) => {
  localStorage.setItem(AUTOLOCK_KEY, e.target.value);
  if (parseInt(e.target.value, 10) > 0) toast("⏰ Авто-блокировка активирована.");
  else toast("⏰ Авто-блокировка отключена.");
});
$("settingsClose").addEventListener("click", () => $("settingsModal").classList.add("hidden"));
// Подключение кнопки настроек: если настроек-кнопки нет, используем lockSidebar как быстрый доступ к настройкам через пин? Нет — добавим отдельную кнопку в шапку.
// (На settingsModal не закрыть иначе.)
$("settingsModal").addEventListener("click", (e) => { if (e.target === $("settingsModal")) $("settingsModal").classList.add("hidden"); });

// ---------- Поиск по чатам ----------
let searchTimer = null;
function openSearchModal() {
  $("searchInput").value = "";
  $("searchResults").innerHTML = "";
  $("searchModal").classList.remove("hidden");
  $("searchInput").focus();
  runSearch("");
}
function runSearch(q) {
  const out = $("searchResults");
  out.innerHTML = "";
  q = (q || "").trim().toLowerCase();
  if (!q) {
    out.innerHTML = '<div class="search-empty">Начните вводить для поиска по чатам и сообщениям.</div>';
    return;
  }
  let hits = [];
  for (const c of chats) {
    const inName = (c.name || "").toLowerCase().includes(q);
    const inText = (c.messages || []).some((m) => (m.text || "").toLowerCase().includes(q));
    if (inName || inText) {
      // Найдём первое совпадение для подсветки.
      const sample = (c.messages || []).find((m) => (m.text || "").toLowerCase().includes(q));
      hits.push({ chat: c, sample: sample ? sample.text : "" });
    }
  }
  if (!hits.length) {
    out.innerHTML = '<div class="search-empty">Ничего не найдено.</div>';
    return;
  }
  for (const h of hits) {
    const el = document.createElement("div");
    el.className = "search-hit";
    const snippet = highlight(h.sample, q);
    el.innerHTML = `<div class="sh-chat">${escapeHtml(h.chat.name || "Без названия")}</div>` +
      `<div class="sh-text">${snippet}</div>`;
    el.addEventListener("click", () => {
      currentChatId = h.chat.id;
      renderChatList();
      openChat(currentId, true);
      $("searchModal").classList.add("hidden");
    });
    out.appendChild(el);
  }
}
function highlight(text, q) {
  const esc = escapeHtml(text || "");
  if (!q) return esc;
  const idx = esc.toLowerCase().indexOf(q);
  if (idx < 0) return esc.slice(0, 120);
  const start = Math.max(0, idx - 40);
  const end = Math.min(esc.length, idx + q.length + 60);
  let s = esc.slice(start, end);
  const hi = s.toLowerCase().indexOf(q) + (q.length > 0 ? 0 : 0);
  s = s.slice(0, hi) + "<mark>" + s.slice(hi, hi + q.length) + "</mark>" + s.slice(hi + q.length);
  return (start > 0 ? "…" : "") + s + (end < esc.length ? "…" : "");
}
$("searchBtn").addEventListener("click", openSearchModal);
$("searchClose").addEventListener("click", () => $("searchModal").classList.add("hidden"));
$("searchInput").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => runSearch(e.target.value), 120);
});
$("searchInput").addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("searchModal").classList.add("hidden");
  if (e.key === "Enter") {
    const first = $("searchResults").querySelector(".search-hit");
    if (first) first.click();
  }
});

// ---------- Поиск в чате: обработчики ----------
$("findClose").addEventListener("click", () => { $("findOverlay").classList.add("hidden"); window.getSelection().removeAllRanges(); });
$("findInput").addEventListener("input", (e) => runFindInChat(e.target.value, "next"));
$("findInput").addEventListener("keydown", (e) => {
  if (e.key === "Escape") { $("findOverlay").classList.add("hidden"); }
  if (e.key === "Enter") runFindInChat($("findInput").value, e.shiftKey ? "prev" : "next");
});
$("findNext").addEventListener("click", () => runFindInChat($("findInput").value, "next"));
$("findPrev").addEventListener("click", () => runFindInChat($("findInput").value, "prev"));

// ---------- Очистка текущего чата ----------
$("clearBtn").addEventListener("click", async () => {
  if (!currentChat()) return;
  if (!await confirmDialog("Очистить чат", "Удалить все сообщения в текущем чате? Разговоры в Claude и резюме также будут сброшены.", "Очистить")) return;
  const chat = currentChat();
  chat.messages = [];
  chat.summary = "";
  saveChats();
  renderConversation(true);
  toast("🧹 Чат очищен.");
});

// ---------- Drag & Drop файлов ----------
const messagesEl = $("messages");
let dragCounter = 0;
["dragenter", "dragover"].forEach((evt) => {
  document.addEventListener(evt, (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes("Files")) return;
    e.preventDefault();
    if (evt === "dragenter") dragCounter++;
    messagesEl.classList.add("dragover");
    $("dragOverlay") && $("dragOverlay").classList.add("show");
  });
});
document.addEventListener("dragleave", () => {
  dragCounter--;
  if (dragCounter <= 0) { dragCounter = 0; messagesEl.classList.remove("dragover"); $("dragOverlay") && $("dragOverlay").classList.remove("show"); }
});
document.addEventListener("drop", async (e) => {
  if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
  e.preventDefault();
  dragCounter = 0;
  messagesEl.classList.remove("dragover");
  $("dragOverlay") && $("dragOverlay").classList.remove("show");
  const files = Array.from(e.dataTransfer.files);
  toast(`📎 Загружаю ${files.length} файл(ов)…`);
  await uploadFiles(files);
});

// ---------- Hotkeys ----------
document.addEventListener("keydown", (e) => {
  // Ctrl/Cmd+/ — быстрые промпты
  if ((e.ctrlKey || e.metaKey) && (e.key === "/" || e.code === "Slash")) {
    e.preventDefault();
    if (!$("chatWrap").classList.contains("hidden")) openPromptsModal();
    return;
  }
  // Ctrl/Cmd+K — поиск
  if ((e.ctrlKey || e.metaKey) && (e.key === "k" || e.key === "K" || e.code === "KeyK")) {
    e.preventDefault();
    if (!$("chatWrap").classList.contains("hidden")) openSearchModal();
    return;
  }
  // Ctrl/Cmd+E — экспорт
  if ((e.ctrlKey || e.metaKey) && (e.key === "e" || e.key === "E" || e.code === "KeyE")) {
    e.preventDefault();
    if (currentChat()) exportChat();
    return;
  }
  // Ctrl/Cmd+B — бэкап
  if ((e.ctrlKey || e.metaKey) && (e.key === "b" || e.key === "B" || e.code === "KeyB")) {
    e.preventDefault();
    refreshBackupList();
    $("backupModal").classList.remove("hidden");
    return;
  }
  // Ctrl/Cmd+F — поиск внутри чата
  if ((e.ctrlKey || e.metaKey) && (e.key === "f" || e.key === "F" || e.code === "KeyF")) {
    if (!$("findOverlay").classList.contains("hidden")) return;
    if ($("chatWrap").classList.contains("hidden") || !currentChat()) return;
    e.preventDefault();
    openFindInChat();
    return;
  }
});

// ---------- Авто-блокировка ----------
function setupAutoLock() {
  const ms = parseInt(localStorage.getItem(AUTOLOCK_KEY) || "0", 10);
  if (ms > 0 && !unlocked) {
    clearTimeout(autoLockTimer);
    autoLockTimer = setTimeout(() => {
      if (unlocked || sending) return;
      if (!unlocked) {
        lockApp();
        toast("⏰ Приложение заблокировано по расписанию авто-блокировки.");
      }
    }, ms);
  }
}
let autoLockTimer = null;
// Перезапускаем авто-блокировку при каждом действии пользователя.
function resetAutoLock() {
  if (unlocked) return;
  const ms = parseInt(localStorage.getItem(AUTOLOCK_KEY) || "0", 10);
  if (ms > 0) setupAutoLock();
}

// ---------- Авто-бэкап ----------
async function autoBackup() {
  if (!chats.length) return;
  try {
    const chatsData = chats.map((c) => ({
      id: c.id, name: c.name, pinned: !!c.pinned, summary: c.summary,
      messages: (c.messages || []).map((m) => ({ role: m.role, text: m.text, account: m.account, attachments: m.attachments || [] })),
    }));
    await fetch("/api/backup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chats: chatsData }),
    });
  } catch (e) { /* авто-бэкап не критичный */ }
}

// ---------- Новые возможности: расширение ----------

// ===== Группы и цвета аккаунтов =====
const GROUP_COLORS = ["#D97757", "#5B8DEF", "#7BA85B", "#B072C5", "#E0A14B", "#4CB6C9", "#D96B6B"];
function getGroups() {
  try { return JSON.parse(localStorage.getItem(GROUPS_KEY)) || {}; } catch (e) { return {}; }
}
function setGroup(accountId, group, color) {
  const g = getGroups();
  g[accountId] = { group: group || "", color: color || GROUP_COLORS[Object.keys(g).length % GROUP_COLORS.length] };
  localStorage.setItem(GROUPS_KEY, JSON.stringify(g));
  renderSidebar();
}
function getGroupColor(accountId) {
  const g = getGroups();
  return (g[accountId] && g[accountId].color) || "var(--amber)";
}

// ===== История ответов (варианты регенерации) =====
function getVariants(msgId) {
  try { return JSON.parse(localStorage.getItem(VARIANTS_KEY)) || {}; } catch (e) { return {}; }
}
function saveVariants(msgId, text, model) {
  const all = getVariants();
  all[msgId] = all[msgId] || [];
  all[msgId].unshift({ ts: Date.now(), text, model });
  if (all[msgId].length > 8) all[msgId] = all[msgId].slice(0, 8);
  localStorage.setItem(VARIANTS_KEY, JSON.stringify(all));
}
function renderVariantsButton(el, msgId) {
  const actions = el.querySelector(".msg-actions") || (() => {
    const a = document.createElement("div");
    a.className = "msg-actions";
    el.appendChild(a);
    return a;
  })();
  const wrap = document.createElement("span");
  wrap.className = "variants-menu";
  const btn = document.createElement("button");
  btn.className = "variants-btn";
  btn.textContent = "▾ Ответы";
  const list = document.createElement("div");
  list.className = "variants-list";
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const variants = (getVariants(msgId) || []);
    list.innerHTML = "";
    if (!variants.length) {
      list.innerHTML = '<div class="vl-item">Пока нет других вариантов (нажмите ↻ Переответить)</div>';
    } else {
      for (const v of variants) {
        const item = document.createElement("div");
        item.className = "vl-item";
        item.innerHTML = `<div>${escapeHtml(v.text.slice(0, 220))}${v.text.length > 220 ? "…" : ""}</div>` +
          `<div class="vl-meta">${modelShortName(v.model)} · ${new Date(v.ts).toLocaleString("ru-RU")}</div>`;
        item.addEventListener("click", () => {
          el.innerHTML = aiHtml(aiTag(accounts[currentId] && accounts[currentId].email), v.text, false);
          addCopyButton(el, v.text);
          addDownloadButton(el, v.text);
          addMarkdownButton(el, v.text);
          list.classList.remove("show");
        });
        list.appendChild(item);
      }
    }
    list.classList.toggle("show");
  });
  document.addEventListener("click", (e) => {
    if (!wrap.contains(e.target)) list.classList.remove("show");
  }, { once: false });
  wrap.appendChild(btn);
  wrap.appendChild(list);
  actions.appendChild(wrap);
}

// ===== Закрепление сообщения (закладка) =====
function getPins(chatId) {
  try { return JSON.parse(localStorage.getItem(PINS_KEY)) || {}; } catch (e) { return {}; }
}
function getPinnedMsgs(chatId) {
  return (getPins()[chatId] || []);
}
function togglePinMsg(chatId, msgId, el) {
  const p = getPins();
  p[chatId] = p[chatId] || [];
  const idx = p[chatId].indexOf(msgId);
  if (idx >= 0) { p[chatId].splice(idx, 1); el.classList.remove("pinned-msg"); }
  else { p[chatId].push(msgId); el.classList.add("pinned-msg"); }
  localStorage.setItem(PINS_KEY, JSON.stringify(p));
}

// ===== Оценка контекста =====
function estimateContextPct(chat) {
  if (!chat || !chat.messages) return 0;
  const text = chat.messages.map((m) => (m.text || "")).join("\n");
  const tokens = estimateTokens(text) + (chat.summary ? estimateTokens(chat.summary) : 0);
  // Примерный лимит контекста (Sonnet ~200K; показываем относительно 100K для интерпретации)
  return Math.min(100, Math.round((tokens / 100000) * 100));
}
function renderContextMeter() {
  const chat = currentChat();
  const el = $("contextMeter");
  if (!el) return;
  if (!chat) { el.innerHTML = ""; return; }
  const pct = estimateContextPct(chat);
  el.innerHTML = `🧠 контекст: ${pct}% <span class="bar"><span class="fill" style="width:${pct}%"></span></span>` +
    (pct > 75 ? `<span class="warn">(близко к лимиту — скоро будет резюмироваться)</span>` : "");
}

// ===== Спросить всех аккаунтов (агрегация) =====
let aggregating = false;
async function sendToAllAccounts(text, attachments) {
  if (aggregating) return;
  const order = accountOrder();
  if (!order.length) { addMessage("error", "Нет аккаунтов."); return; }
  if (!currentId) currentId = order[0];
  if ($("chatWrap").classList.contains("hidden")) openChat(order[0]);
  if (text === undefined) { text = $("input").value.trim(); if (!text) return; $("input").value = ""; autoGrow($("input")); }
  aggregating = true;
  addMessage("user", text, null, attachments);
  showTyping(true);
  const results = [];
  const saveMsg = { role: "user", text, account: null, attachments: attachments || null };
  if (currentChat()) currentChat().messages.push(saveMsg);
  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    currentId = id;
    renderSidebar();
    addMessage("error", `⏳ Запрос отправлен аккаунту «${accounts[id]?.email || id}»...`);
    let full = "";
    try {
      const chat = currentChat();
      const msgs = chat.messages.filter((m) => m.role !== "error" && !m.summarized)
        .map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", text: m.text }));
      const allAtts = collectAttachments(chat, attachments);
      const systemPrompt = getSystemPrompt();
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account_id: id, chat_id: chat ? chat.id : null, messages: msgs, attachments: allAtts, summary: chat && chat.summary ? chat.summary : "", memory: getMemoryStrings(chat ? chat.id : null), model: getModel(), system: systemPrompt }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") continue;
          let j; try { j = JSON.parse(data); } catch (e) { continue; }
          if (j.error) throw new Error(j.error);
          if (j.text) full += j.text;
        }
      }
    } catch (e) {
      full = `⚠️ Ошибка от аккаунта «${accounts[id]?.email}»: ${e.message}`;
    }
    // Отдельный блок-ответ от этого аккаунта.
    const aiEl = addMessageEl("ai", full, accounts[id]?.email, null, { role: "assistant", text: full, account: accounts[id]?.email });
    aiEl.classList.add("agg-block");
    const label = document.createElement("div");
    label.className = "agg-label";
    label.textContent = `Ответ от ${accounts[id]?.email || id} (${modelShortName(getModel())})`;
    aiEl.querySelector(".ai-body") ? aiEl.querySelector(".ai-body").insertBefore(label, aiEl.querySelector(".ai-body").firstChild) : aiEl.insertBefore(label, aiEl.firstChild);
    addCopyButton(aiEl, full);
    addMarkdownButton(aiEl, full);
    results.push({ account: accounts[id]?.email, text: full });
  }
  showTyping(false);
  aggregating = false;
  addMessage("error", `✅ Получено ответов: ${results.length} из ${order.length}.`);
  scrollDown();
}
function collectAttachments(chat, current) {
  const seen = new Set(); const out = [];
  for (const m of (chat ? chat.messages : [])) {
    for (const a of (m.attachments || [])) { if (a && a.id && !seen.has(a.id)) { seen.add(a.id); out.push(a); } }
  }
  for (const a of (current || [])) { if (a && a.id && !seen.has(a.id)) { seen.add(a.id); out.push(a); } }
  return out;
}

// ===== Спросить ещё (повторно задать то же) =====
async function askMore(text) {
  if (!text) return;
  $("input").value = text;
  autoGrow($("input"));
  await sendMessage();
}

// ===== Копирование всего чата =====
function copyWholeChat() {
  const chat = currentChat();
  if (!chat) return;
  const lines = [`# ${chat.name}`];
  if (chat.summary) lines.push(`\n## Резюме\n${chat.summary}`);
  lines.push("");
  for (const m of chat.messages) {
    const who = m.role === "assistant" ? (m.account || "Claude") : "Я";
    lines.push(`**${who}:** ${m.text}`);
    lines.push("");
  }
  const text = lines.join("\n");
  const done = () => toast("⧉ Весь чат скопирован в буфер обмена.");
  const fail = () => toast("⚠ Не удалось скопировать.");
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done, fail));
  } else {
    fallbackCopy(text, done, fail);
  }
}
function fallbackCopy(text, done, fail) {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    if (ok) done(); else fail();
  } catch (e) {
    fail();
  }
}

// ===== Поиск внутри чата (Ctrl+F) =====
let findMatches = [];
let findIdx = -1;
function openFindInChat() {
  $("findInput").value = "";
  $("findInfo").textContent = "";
  findMatches = []; findIdx = -1;
  $("findOverlay").classList.remove("hidden");
  $("findInput").focus();
}
function runFindInChat(q, dir) {
  const msgs = $("messages");
  // Собираем текст сообщений и их элементы.
  const items = [];
  msgs.querySelectorAll(".msg").forEach((el) => {
    const txt = el.textContent || "";
    if (q && q.toLowerCase().length) {
      let from = 0, idx;
      while ((idx = txt.toLowerCase().indexOf(q.toLowerCase(), from)) >= 0) {
        items.push({ el, idx, len: q.length });
        from = idx + q.length;
      }
    }
  });
  findMatches = items;
  if (!findMatches.length) { $("findInfo").textContent = q ? "Ничего не найдено." : ""; return; }
  if (dir === "next") findIdx = (findIdx + 1) % findMatches.length;
  else if (dir === "prev") findIdx = (findIdx - 1 + findMatches.length) % findMatches.length;
  else findIdx = 0;
  highlightFind(findMatches[findIdx]);
  $("findInfo").textContent = `Найдено: ${findMatches.length} · ${findIdx + 1}/${findMatches.length}`;
}
function highlightFind(item) {
  const el = item.el;
  const range = document.createRange();
  const sel = window.getSelection();
  sel.removeAllRanges();
  try {
    range.setStart(el, item.idx);
    range.setEnd(el, item.idx + item.len);
    range.collapse(false);
    sel.addRange(range);
  } catch (e) { /* ignore */ }
  el.scrollIntoView({ block: "center", behavior: "smooth" });
}

// ===== Синхронизация через облачную папку =====
function openSyncModal() {
  refreshSyncStatus();
  $("syncModal").classList.remove("hidden");
}
async function refreshSyncStatus() {
  const st = $("syncStatus");
  try {
    const res = await fetch("/api/sync/status").then((r) => r.json());
    $("syncDirInput").value = res.dir || "";
    let msg = `📁 Папка: ${res.dir || "—"} · файлов: ${res.count}`;
    if (!res.exists) msg += " · папка пока не создана";
    if (!res.configured) msg += " · стандартная папка";
    st.className = "account-status" + (res.exists ? " ok" : "");
    st.textContent = msg;
  } catch (e) {
    st.className = "account-status bad";
    st.textContent = "✕ Не удалось получить статус: " + e.message;
  }
}
$("syncBtn").addEventListener("click", openSyncModal);
$("syncClose").addEventListener("click", () => $("syncModal").classList.add("hidden"));
$("syncSaveBtn").addEventListener("click", async () => {
  const dir = $("syncDirInput").value.trim();
  const res = await fetch("/api/sync/config", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dir }),
  }).then((r) => r.json());
  if (res.ok) { toast("☁ Папка синхронизации сохранена."); refreshSyncStatus(); }
  else toast("⚠ " + (res.error || "ошибка"));
});
$("syncPushBtn").addEventListener("click", async () => {
  const chatsData = chats.map((c) => ({ id: c.id, name: c.name, pinned: !!c.pinned, summary: c.summary, messages: (c.messages || []).map((m) => ({ role: m.role, text: m.text, account: m.account, attachments: m.attachments || [] })) }));
  const res = await fetch("/api/sync/push", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chats: chatsData }) }).then((r) => r.json());
  if (res.ok) { toast("⬆ Чаты выгружены: " + res.file); refreshSyncStatus(); }
  else toast("⚠ " + (res.error || "ошибка"));
});
$("syncPullBtn").addEventListener("click", async () => {
  if (!await confirmDialog("Загрузить чаты", "Загрузить чаты из папки синхронизации? Текущие чаты будут заменены.", "Загрузить")) return;
  const res = await fetch("/api/sync/pull", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) }).then((r) => r.json());
  const incoming = res.chats || [];
  if (!incoming.length) { toast("В папке синхронизации нет чатов."); return; }
  chats = incoming.map((c) => ({
    id: c.id || ("chat-" + Math.random().toString(36).slice(2, 10)),
    name: c.name || "Чат", pinned: !!c.pinned, summary: c.summary || "",
    messages: (c.messages || []).map((m, i) => ({ id: m.id || ("m" + i), order: i + 1, role: m.role === "ai" ? "assistant" : m.role, text: m.text || "", account: m.account || "", attachments: m.attachments || [] })),
  }));
  saveChats(); renderChatList();
  if (!currentChatId && chats.length) currentChatId = chats[0].id;
  if (currentChatId) openChat(currentId, true);
  toast(`⬇ Загружено ${incoming.length} чат(ов) из синхронизации.`);
});
$("syncAutoBtn").addEventListener("click", async () => {
  const on = localStorage.getItem(SYNC_AUTO_KEY) === "1";
  localStorage.setItem(SYNC_AUTO_KEY, on ? "0" : "1");
  toast(on ? "☁ Авто-синхронизация отключена." : "☁ Авто-синхронизация включена (каждые 5 минут).");
  if (!on) runAutoSync();
});
async function runAutoSync() {
  if (localStorage.getItem(SYNC_AUTO_KEY) !== "1") return;
  try {
    const chatsData = chats.map((c) => ({ id: c.id, name: c.name, messages: (c.messages || []).map((m) => ({ role: m.role, text: m.text, account: m.account })) }));
    await fetch("/api/sync/push", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chats: chatsData }) });
  } catch (e) { /* ignore */ }
  if (localStorage.getItem(SYNC_AUTO_KEY) === "1") setTimeout(runAutoSync, 5 * 60 * 1000);
}

// ===== Управление хранением =====
function openStorageModal() {
  refreshStorage();
  $("storageModal").classList.remove("hidden");
}
async function refreshStorage() {
  try {
    const res = await fetch("/api/backup/sizes").then((r) => r.json());
    const box = $("storageBackups");
    box.innerHTML = "";
    let totalMB = "0.00";
    if (!res.files.length) {
      box.innerHTML = '<div class="backup-empty">Бэкапов пока нет.</div>';
    } else {
      totalMB = (res.total / (1024 * 1024)).toFixed(2);
      for (const f of res.files) {
        const el = document.createElement("div");
        el.className = "backup-item";
        el.innerHTML = `<span class="bi-name">📅 ${f.name.replace(/^backup-/, "")} (${(f.size / 1024).toFixed(1)} КБ)</span>`;
        const del = document.createElement("button");
        del.className = "bi-btn";
        del.textContent = "🗑 Удалить";
        del.addEventListener("click", async () => {
          await fetch("/api/backup/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ file: f.name }) });
          refreshStorage();
        });
        el.appendChild(del);
        box.appendChild(el);
      }
    }
    $("storageUsage").innerHTML = `Бэкапов: <b>${res.files.length}</b> · Объём: <b>${totalMB} МБ</b> · Максимум хранится: <b>50</b>`;
  } catch (e) {
    $("storageBackups").innerHTML = `<div class="backup-empty">Ошибка загрузки: ${escapeHtml(e.message || String(e))}</div>`;
  }
}
$("storageBtn").addEventListener("click", openStorageModal);
$("storageClose").addEventListener("click", () => $("storageModal").classList.add("hidden"));
$("storageCleanBtn").addEventListener("click", async () => {
  const res = await fetch("/api/backup/clean", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) }).then((r) => r.json());
  toast(`🗑 Удалено старых бэкапов: ${(res.removed || []).length}`);
  refreshStorage();
});

// ===== Мониторинг состояния аккаунтов =====
function openHealthModal() {
  renderHealthList();
  $("healthModal").classList.remove("hidden");
}
function renderHealthList() {
  const list = $("healthList");
  list.innerHTML = "";
  const ids = Object.keys(accounts);
  for (const id of ids) {
    const a = accounts[id] || {};
    const st = getStatsFor(id);
    const checked = localStorage.getItem(SESSION_CHECK_KEY + "." + id);
    const el = document.createElement("div");
    el.className = "health-item";
    // Проверка хранится как "ok:<ms>" или "bad:<ms>".
    const status = (checked || "").split(":")[0];
    const dotClass = status === "ok" ? "ok" : (status === "bad" ? "bad" : "");
    el.innerHTML = `<span class="hi-dot ${dotClass}"></span>` +
      `<span class="hi-name">${escapeHtml(a.email || id)} <small>${escapeHtml(a.mode || "")}</small></span>` +
      `<span class="hi-stats">отправок ${st.sends} · ответов ${st.answers} · ошибок ${st.errors}</span>`;
    if (checked) {
      const ms = parseInt(checked.split(":")[1], 10);
      if (ms) {
        const ts = new Date(ms).toLocaleString("ru-RU");
        el.querySelector(".hi-stats").textContent += ` · проверен: ${ts}`;
      } else {
        el.querySelector(".hi-stats").textContent += ` · проверен`;
      }
    }
    list.appendChild(el);
  }
  if (!ids.length) list.innerHTML = '<div class="backup-empty">Аккаунтов пока нет.</div>';
}
$("healthBtn").addEventListener("click", openHealthModal);
$("healthClose").addEventListener("click", () => $("healthModal").classList.add("hidden"));
$("healthCheckAllBtn").addEventListener("click", async () => {
  const ids = Object.keys(accounts);
  const list = $("healthList");
  for (const id of ids) {
    const dot = list.querySelectorAll(".health-item")[ids.indexOf(id)];
    if (dot) { dot.querySelector(".hi-dot").className = "hi-dot check"; }
  }
  for (const id of ids) {
    try {
      const res = await fetch("/api/accounts/check", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ account_id: id }) });
      const j = await res.json();
      localStorage.setItem(SESSION_CHECK_KEY + "." + id, ((res.ok && j.ok) ? "ok" : "bad") + ":" + Date.now());
    } catch (e) {
      localStorage.setItem(SESSION_CHECK_KEY + "." + id, "bad:" + Date.now());
    }
    renderHealthList();
  }
  toast("❤ Проверка аккаунтов завершена.");
});

// ===== Приватный режим =====
$("privacyBtn").addEventListener("click", () => {
  $("privacyOverlay").classList.toggle("hidden");
});
$("privacyUnlock").addEventListener("click", () => $("privacyOverlay").classList.add("hidden"));

// ===== Агрегация и остальные кнопки шапки =====
$("aggregateBtn").addEventListener("click", async () => {
  if (!currentChat()) { addMessage("error", "Создайте чат сначала."); return; }
  if (await confirmDialog("Спросить всех аккаунтов", "Отправить сообщение всем аккаунтам и показать их ответы в этом чате?", "Отправить всем")) {
    await sendToAllAccounts();
  }
});
$("findInChatBtn").addEventListener("click", openFindInChat);
$("copyChatBtn").addEventListener("click", copyWholeChat);

// ===== Пресеты системного промпта =====
const SYSTEM_PRESETS = [
  { name: "Кратко", text: "Отвечай кратко и по делу, по одному-двум предложениям." },
  { name: "Подробно", text: "Отвечай подробно и развёрнуто, с объяснениями и примерами." },
  { name: "Технический", text: "Ты — технический эксперт. Отвечай точно, с кодом и точными параметрами." },
  { name: "Вежливый", text: "Отвечай вежливо, сдержанно и профессионально, на русском языке." },
  { name: "Критичный", text: "Будь критичен и честен: указывай на слабые места и ошибки." },
];
function renderSystemPresets() {
  const row = $("presetRow");
  if (!row) return;
  row.innerHTML = "";
  for (const p of SYSTEM_PRESETS) {
    const b = document.createElement("button");
    b.className = "preset-btn";
    b.textContent = p.name;
    b.addEventListener("click", () => { $("systemPrompt").value = p.text; });
    row.appendChild(b);
  }
}

// ===== Авто-проверка сессий =====
async function runSessionCheck() {
  const ids = Object.keys(accounts);
  for (const id of ids) {
    try {
      const res = await fetch("/api/accounts/check", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ account_id: id }) });
      const j = await res.json();
      localStorage.setItem(SESSION_CHECK_KEY + "." + id, ((res.ok && j.ok) ? "ok" : "bad") + ":" + Date.now());
      if (!(res.ok && j.ok)) {
        toast(`⚠ Аккаунт «${accounts[id]?.email}» требует обновления сессии.`);
      }
    } catch (e) { /* ignore */ }
  }
}

// ---------- Старт ----------
async function init() {
  try {
    initTheme();
    // Разблокировка по секретному токену доступа (share-link ?access=TOKEN).
    const accessParam = new URLSearchParams(location.search).get("access");
    if (accessParam) {
      try {
        const r = await fetch("/api/lock", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "unlock_access", token: accessParam }),
        });
        if (r.ok) {
          unlocked = true;
          sessionStorage.setItem("cc_unlocked", "1");
          // Убираем токен из URL, чтобы не передавать его дальше.
          const u = new URL(location.href);
          u.searchParams.delete("access");
          history.replaceState({}, "", u);
        }
      } catch (e) { /* оставляем заблокированным */ }
    }
    // Применяем сохранённый режим интерфейса (Claude / GPT).
    setMode(getMode());
    // Текущая модель из хранилища.
    $("modelSelect").value = getModel();
    refreshModelPill();
    // Подключение счётчика токенов.
    $("input").addEventListener("input", () => { autoGrow($("input")); updateTokenCount(); resetAutoLock(); });
    // Подключение поиска в сайдбаре.
    $("chatSearch").addEventListener("input", (e) => renderChatList());
    // Offline- очередь.
    loadOffline();
    // Пресеты системного промпта.
    renderSystemPresets();
    // Авто-бэкап раз в 15 минут.
    setInterval(() => { if (chats.length) autoBackup(); }, 15 * 60 * 1000);
    // Сбрасывать авто-блокировку на любое действие пользователя.
    document.addEventListener("click", resetAutoLock, true);
    await refreshAccounts();
    // Загружаем чаты с сервера (авторитетное хранилище) и сливаем с локальными.
    try {
      const serverChats = await loadChatsFromServer();
      if (serverChats) {
        const merged = mergeChats(loadChats(), serverChats);
        chats = merged;
        currentChatId = chats.length ? chats[0].id : null;
        saveChats();
      }
    } catch (e) { /* чаты остаются из localStorage */ }
    renderChatList();
    try {
      const st = await fetch("/api/lock/status").then((r) => r.json());
      lockSet = !!st.set;
    } catch (e) {
      lockSet = false;
    }
    if (!lockSet) {
      showLock("setup", false);
    } else if (unlocked) {
      if (Object.keys(accounts).length) {
        if (!currentId || !accounts[currentId]) currentId = Object.keys(accounts)[0];
        if (!currentChatId) newChat();
        renderSidebar();
        openChat(currentId);
        setupAutoLock();
        // Авто-синхронизация и авто-проверка сессий.
        if (localStorage.getItem(SYNC_AUTO_KEY) === "1") runAutoSync();
        setInterval(runSessionCheck, 6 * 60 * 60 * 1000); // проверка сессий каждые 6 часов
      } else {
        showEmpty();
      }
    } else {
      showLock("check", false);
      setupAutoLock();
    }
  } catch (e) {
    console.error("Init error:", e);
  }
}

init();
