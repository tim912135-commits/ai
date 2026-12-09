#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Multi-account cloud chat (Anthropic / Claude) - backend proxy.

Два режима работы с аккаунтами:
1. "session" (cookie/sessionKey) - официальный аккаунт Claude через cookie
   sessionKey (sk-ant-sid...). Используется библиотека claude-webapi, которая
   знает текущие эндпоинты веб-приложения Claude.
2. "apikey" - официальный Anthropic Messages API по API-ключу (sk-ant-api...).

- Сохраняет несколько аккаунтов (sessionKey, cookies или API-ключ).
- Проксирует чаты и транслирует SSE-поток в фронтенд.
- Поддерживает вложение файлов (картинки и PDF включаются в контекст).
- Защита приложения PIN-кодом.

Зависимости: Python 3.10+ и `claude-webapi` (pip install claude-webapi).
"""

import asyncio
import atexit
import base64
import hashlib
import hmac
import json
import logging
import mimetypes
import os
import re
import secrets
import shutil
import signal
import ssl
import tempfile
import uuid
import http.cookiejar
import urllib.request
import urllib.error
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = "0.0.0.0"
# PORT переопределяется через переменную окружения (Docker/облако/Vercel).
PORT = int(os.environ.get("PORT", "8000"))

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
# DATA_DIR — папка для изменяемых данных (аккаунты, чаты, сессии, бэкапы,
# вложения). По умолчанию = каталог приложения; в Docker/облаке настраивается
# через переменную DATA_DIR, чтобы данные жили на постоянном объёме.
DATA_DIR = os.environ.get("DATA_DIR") or BASE_DIR
CHATS_DIR = os.path.join(DATA_DIR, "chats")  # метаданные о чатах (mapping на разговоры Claude)
CHAT_CONV_FILE = os.path.join(CHATS_DIR, "chat_convs.json")
CHATS_FILE = os.path.join(DATA_DIR, "chats_store.json")  # авторитетное хранилище чатов программы


def load_chat_convs():
    """Загрузка mapping: чат программы -> {аккаунт_id: [id разговора в Claude]}."""
    try:
        with open(CHAT_CONV_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
            if isinstance(data, dict):
                return data
    except Exception:
        pass
    return {}


def save_chat_convs(data):
    os.makedirs(CHATS_DIR, exist_ok=True)
    with open(CHAT_CONV_FILE, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)


def record_chat_conv(chat_id, account_id, conv_id, parent_uuid=None):
    """Запомнить, что разговор conv_id в Claude создан для чата chat_id аккаунтом account_id.

    Структура: chat_id -> {account_id: {"convs": [id...], "parent": "uuid последнего сообщения"}}
    """
    if not chat_id or not conv_id:
        return
    data = load_chat_convs()
    entry = data.setdefault(chat_id, {}).setdefault(account_id, {"convs": [], "parent": None})
    if conv_id not in entry["convs"]:
        entry["convs"].append(conv_id)
    if parent_uuid:
        entry["parent"] = parent_uuid
    save_chat_convs(data)


def load_chats_store():
    """Загрузка полного списка чатов программы из авторитетного хранилища."""
    try:
        with open(CHATS_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
            if isinstance(data, list):
                return data
    except Exception:
        pass
    return []


def save_chats_store(chats):
    """Сохранение полного списка чатов (атомарно, через tmp-файл)."""
    tmp = CHATS_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(chats, f, ensure_ascii=False, indent=1)
    os.replace(tmp, CHATS_FILE)


DATA_FILE = os.path.join(DATA_DIR, "accounts.json")
LOCK_FILE = os.path.join(DATA_DIR, "lock.json")
UPLOAD_DIR = os.path.join(DATA_DIR, "uploads")
BACKUP_DIR = os.path.join(DATA_DIR, "backups")
SYNC_DIR = os.path.join(DATA_DIR, "sync")
SYNC_CONFIG_FILE = os.path.join(DATA_DIR, "sync_config.json")
STATIC_DIR = os.path.join(BASE_DIR, "static")
PID_FILE = os.path.join(DATA_DIR, "server.pid")
LOG_FILE = os.path.join(DATA_DIR, "server.log")

# Ограничения
MAX_ATTACH_BYTES = 25 * 1024 * 1024  # 25 МБ на один файл
MAX_ATTACH_TOTAL = 80 * 1024 * 1024  # 80 МБ на одну отправку
BACKUP_KEEP = 50  # сколько бэкапов хранить (старые удаляются)

ANTHROPIC_BASE = "https://claude.ai"
API_KEY_BASE = "https://api.anthropic.com"
ANTHROPIC_VERSION = "2023-06-01"

LOGIN_PATHS = ["/api/auth/login", "/api/login"]
MODEL = "claude-sonnet-4-6"
MODELS = {
    "haiku": "claude-haiku-4-5",
    "sonnet": "claude-sonnet-4-6",
    "opus": "claude-opus-4-1",
}

# Внешний ИИ для улучшения контекста (суммаризация/итоги чата).
# Работает с любым провайдером OpenAI-compatible API (DeepSeek по умолчанию).
AI_CONFIG_FILE = os.path.join(DATA_DIR, "ai_config.json")
AI_PROVIDERS = {
    "deepseek": {
        "name": "DeepSeek",
        "base_url": "https://api.deepseek.com/v1",
        "models": ["deepseek-chat", "deepseek-reasoner"],
    },
    "openai": {
        "name": "OpenAI",
        "base_url": "https://api.openai.com/v1",
        "models": ["gpt-4o-mini", "gpt-4.1-mini"],
    },
    "groq": {
        "name": "Groq",
        "base_url": "https://api.groq.com/openai/v1",
        "models": ["openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b"],
    },
    "gemini": {
        "name": "Google Gemini",
        "base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
        "models": ["gemini-2.0-flash", "gemini-2.5-flash"],
    },
    "mistral": {
        "name": "Mistral",
        "base_url": "https://api.mistral.ai/v1",
        "models": ["mistral-small-latest", "mistral-large-latest"],
    },
    "custom": {
        "name": "Свой (OpenAI-compatible)",
        "base_url": "",
        "models": [],
    },
}
MAX_TOKENS = 8192
MAX_FILE_MB = 20
MAX_CONTEXT_MESSAGES = 40   # сколько последних сообщений держать в контексте
MAX_CONTEXT_CHARS = 30000  # приблизительный лимит размера промпта

_SSL = ssl.create_default_context()


# --------------------------------------------------------------------------
# Хранилища
# --------------------------------------------------------------------------

def load_accounts():
    try:
        with open(DATA_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_accounts(data):
    tmp = DATA_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, DATA_FILE)


# --------------------------------------------------------------------------
# Внешний ИИ для улучшения контекста
# --------------------------------------------------------------------------

def load_ai_config():
    """Конфиг внешнего ИИ: {provider, api_key, model, base_url}.

    Приоритет: файл ai_config.json; если чего-то не хватает — переменные
    окружения (для облака: Northflank/Docker/VPS, где файл не в коде):
    AI_PROVIDER, AI_API_KEY, AI_MODEL, AI_BASE_URL.
    """
    cfg = {"provider": "", "api_key": "", "model": "", "base_url": ""}
    try:
        with open(AI_CONFIG_FILE, "r", encoding="utf-8") as f:
            loaded = json.load(f)
            if isinstance(loaded, dict):
                cfg.update({k: loaded.get(k, "") for k in cfg})
    except Exception:
        pass
    # Фоллбэк на переменные окружения (секрет ставить в облаке, не в коде).
    if not cfg.get("provider"):
        cfg["provider"] = os.environ.get("AI_PROVIDER", "")
    if not cfg.get("api_key"):
        cfg["api_key"] = os.environ.get("AI_API_KEY", "")
    if not cfg.get("model"):
        cfg["model"] = os.environ.get("AI_MODEL", "")
    if not cfg.get("base_url"):
        cfg["base_url"] = os.environ.get("AI_BASE_URL", "")
    return cfg


def save_ai_config(cfg):
    tmp = AI_CONFIG_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    os.replace(tmp, AI_CONFIG_FILE)


def external_ai_chat(messages, config=None):
    """Вызов внешнего ИИ (OpenAI-compatible) и возврат текста ответа.

    messages: [{"role": "system"|"user"|"assistant", "content": "..."}]
    Raises RuntimeError с понятным сообщением при ошибке.
    """
    cfg = config or load_ai_config()
    provider = cfg.get("provider", "")
    api_key = str(cfg.get("api_key", "")).strip()
    if not provider or not api_key:
        raise RuntimeError("Внешний ИИ не настроен: нет провайдера или API-ключа.")
    preset = AI_PROVIDERS.get(provider, {})
    base_url = str(cfg.get("base_url") or preset.get("base_url") or "").rstrip("/")
    model = str(cfg.get("model") or "").strip()
    if not base_url:
        raise RuntimeError(f"Для провайдера «{provider}» не указан base_url.")
    if not model:
        models = preset.get("models") or []
        model = models[0] if models else ""
    if not model:
        raise RuntimeError("Не указан model. Выберите модель в настройках.")
    url = base_url + "/chat/completions"
    body = json.dumps({
        "model": model,
        "messages": messages,
        "temperature": 0.3,
        "stream": False,
    }).encode()
    req = urllib.request.Request(
        url, data=body, method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "Mozilla/5.0 (Cloud-Chat)",
        })
    try:
        with urllib.request.urlopen(req, timeout=60, context=_SSL) as resp:
            data = resp.read()
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = e.read().decode("utf-8", "replace")[:300]
        except Exception:
            pass
        if e.code in (401, 403):
            raise RuntimeError("API-ключ неверный или истёк (401/403). Проверьте ключ.")
        raise RuntimeError(f"HTTP {e.code}: {detail or e.reason}")
    except Exception as e:
        raise RuntimeError(f"Не удалось достучаться до {provider}: {e}")
    try:
        j = json.loads(data)
        return (j["choices"][0]["message"]["content"] or "").strip()
    except Exception:
        raise RuntimeError(f"Некорректный ответ от {provider}.")


# --------------------------------------------------------------------------
# Защита приложения PIN-кодом
# --------------------------------------------------------------------------

PIN_MIN, PIN_MAX = 4, 64
PIN_ITER = 120_000  # количество итераций PBKDF2 (усиленная защита PIN)


def _hash_pin_legacy(pin):
    """Устаревшее SHA256-хэширование (старый формат lock.json).

    Сохранено только для проверки PIN из старых данных — миграция на PBKDF2
    происходит при следующей смене/создании PIN.
    """
    return hashlib.sha256(("cloud-chat-lock:" + str(pin)).encode("utf-8")).hexdigest()


def hash_pin(pin):
    """Усиленное хэширование PIN: PBKDF2-HMAC-SHA256 + случайная соль + итерации."""
    salt = os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", str(pin).encode("utf-8"), salt, PIN_ITER)
    return {"hash": dk.hex(), "salt": salt.hex(), "iter": PIN_ITER}


def pin_matches(pin, lock):
    """Проверка PIN: новый формат (PBKDF2) и старый (SHA256, миграция)."""
    pin = str(pin or "")
    if not lock:
        return False
    if "salt" in lock and "hash" in lock:
        try:
            dk = hashlib.pbkdf2_hmac(
                "sha256", pin.encode("utf-8"), bytes.fromhex(lock["salt"]),
                int(lock.get("iter", PIN_ITER)))
            return hmac.compare_digest(dk.hex(), lock["hash"])
        except Exception:
            return False
    # Старый формат — сравниваем legacy-хэшем.
    return hmac.compare_digest(lock.get("hash", ""), _hash_pin_legacy(pin))


# Секретный токен доступа (share-link). Длинная случайная строка: без неё
# попасть в приложение с публичной ссылки нельзя, даже зная URL.
def get_access_token():
    return str(load_lock().get("access", "") or "")


def set_access_token(token):
    lk = load_lock()
    lk["access"] = str(token)
    save_lock(lk)


def generate_access_token():
    return secrets.token_urlsafe(24)


def security_active():
    """Защита активна, если задан PIN и/или токен доступа."""
    lk = load_lock()
    return ("hash" in lk) or ("access" in lk)


# --------------------------------------------------------------------------
# Лимит попыток ввода PIN (защита от перебора PIN-кода)
# --------------------------------------------------------------------------
_pin_attempts = {}  # ключ (IP) -> [времена попыток]
PIN_MAX_ATTEMPTS = 5      # сколько попыток до блокировки
PIN_COOLDOWN = 30         # секунд ожидания после блокировки


def _client_key(handler):
    try:
        return handler.client_address[0]
    except Exception:
        return "unknown"


def _pin_attempt_allowed(handler):
    """Разрешает попытку ввода PIN или сообщает, что нужно подождать."""
    import time
    key = _client_key(handler)
    now = time.time()
    attempts = [t for t in _pin_attempts.get(key, []) if now - t < PIN_COOLDOWN]
    if len(attempts) >= PIN_MAX_ATTEMPTS:
        wait = PIN_COOLDOWN - (now - attempts[0])
        return False, int(wait) + 1
    _pin_attempts[key] = attempts
    return True, 0


def _record_pin_attempt(handler, ok):
    import time
    key = _client_key(handler)
    if ok:
        _pin_attempts.pop(key, None)
    else:
        _pin_attempts.setdefault(key, []).append(time.time())


def load_lock():
    try:
        with open(LOCK_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_lock(data):
    tmp = LOCK_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, LOCK_FILE)


def load_sync_config():
    try:
        with open(SYNC_CONFIG_FILE, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        return cfg if isinstance(cfg, dict) else {}
    except Exception:
        return {}


def save_sync_config(cfg):
    tmp = SYNC_CONFIG_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)
    os.replace(tmp, SYNC_CONFIG_FILE)


def resolve_sync_dir():
    """Путь к папке синхронизации: из конфига (относительно BASE_DIR или абсолютный)."""
    cfg = load_sync_config()
    d = cfg.get("dir", "").strip()
    if not d:
        return SYNC_DIR
    d = os.path.expanduser(d)
    if not os.path.isabs(d):
        d = os.path.join(BASE_DIR, d)
    return d


def validate_pin(pin):
    pin = str(pin or "")
    if not (PIN_MIN <= len(pin) <= PIN_MAX):
        raise RuntimeError(f"PIN должен содержать от {PIN_MIN} до {PIN_MAX} символов")
    return pin


# --------------------------------------------------------------------------
# Работа с cookies / sessionKey
# --------------------------------------------------------------------------

def parse_cookie_string(cookie_str):
    """'a=1; b=2' -> [{"name":..., "value":..., ...}]"""
    out = []
    for part in str(cookie_str).split(";"):
        part = part.strip()
        if not part or "=" not in part:
            continue
        name, value = part.split("=", 1)
        out.append({"name": name.strip(), "value": value.strip(),
                    "domain": ".claude.ai", "path": "/", "secure": True})
    return out


def extract_session_key(cookies, cookie_str=""):
    """Находит sessionKey (sk-ant-sid...) среди cookies или в самой строке."""
    for c in cookies:
        if c.get("name") == "sessionKey" and c.get("value", "").startswith("sk-ant-sid"):
            return c["value"]
    # Допускаем, что строка — это сам sessionKey
    val = str(cookie_str or "").strip()
    if val.startswith("sk-ant-sid"):
        return val
    return ""


def _cookie_header(cookies):
    return "; ".join(f"{c['name']}={c['value']}" for c in cookies)


def _cookie_jar(cookies):
    cj = http.cookiejar.CookieJar()
    for c in cookies:
        try:
            cj.set_cookie(http.cookiejar.Cookie(
                version=0, name=c["name"], value=c["value"], port=None, port_specified=False,
                domain=c.get("domain", ".claude.ai"), domain_specified=True, domain_initial_dot=True,
                path=c.get("path", "/"), path_specified=True, secure=c.get("secure", True),
                expires=c.get("expires", 4102444800), discard=False, comment=None, comment_url=None,
                rest={}, rfc2109=False))
        except Exception:
            pass
    return cj


def do_login(email, password):
    """Вход на claude.ai по email/password. Возвращает список cookies."""
    body = json.dumps({"email": email, "password": password}).encode()
    last_err = None
    for path in LOGIN_PATHS:
        req = urllib.request.Request(
            ANTHROPIC_BASE + path, data=body, method="POST",
            headers={"Content-Type": "application/json",
                     "Origin": ANTHROPIC_BASE,
                     "Referer": ANTHROPIC_BASE + "/",
                     "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                                   "(KHTML, like Gecko) Chrome/120.0 Safari/537.36"})
        cj = http.cookiejar.CookieJar()
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
        try:
            resp = opener.open(req, timeout=30, context=_SSL)
            data = resp.read()
            err = None
            try:
                j = json.loads(data)
                err = j.get("error") or j.get("message")
            except Exception:
                pass
            if err and "auth" not in str(err).lower():
                raise urllib.error.HTTPError(resp.url, 200, str(err), resp.headers, None)
            return [{"name": c.name, "value": c.value, "domain": c.domain, "path": c.path,
                     "secure": bool(c.secure), "expires": int(c.expires or 4102444800)} for c in cj]
        except urllib.error.HTTPError as e:
            last_err = f"HTTP {e.code}: {e.reason}"
            if e.code == 401 or e.code == 403:
                last_err = "Неверный email или пароль"
            continue
        except Exception as e:
            last_err = str(e)
            continue
    raise RuntimeError(f"Не удалось войти в claude.ai: {last_err}")


# --------------------------------------------------------------------------
# Файлы
# --------------------------------------------------------------------------

def save_upload(name, mime, data_b64):
    fid = uuid.uuid4().hex[:12]
    data = base64.b64decode(data_b64)
    if len(data) > MAX_ATTACH_BYTES:
        raise RuntimeError(f"Файл больше {MAX_ATTACH_BYTES // (1024 * 1024)} МБ — снимите размер или разбейте файл")
    os.makedirs(UPLOAD_DIR, exist_ok=True)
    with open(os.path.join(UPLOAD_DIR, fid), "wb") as f:
        f.write(data)
    meta = {"id": fid, "name": name, "mime": mime or "application/octet-stream", "size": len(data)}
    with open(os.path.join(UPLOAD_DIR, fid + ".json"), "w", encoding="utf-8") as mf:
        json.dump(meta, mf, ensure_ascii=False)
    return meta


def attachment_block(att):
    """Content-block официального API для картинок и PDF."""
    fid = att.get("id")
    if not fid:
        return None
    path = os.path.join(UPLOAD_DIR, fid)
    if not os.path.exists(path):
        return None
    with open(path, "rb") as f:
        data = f.read()
    b64 = base64.b64encode(data).decode()
    mime = (att.get("mime") or "").lower()
    name = att.get("name", "").lower()
    if mime.startswith("image/"):
        return {"type": "image", "source": {"type": "base64", "media_type": mime, "data": b64}}
    if mime == "application/pdf" or name.endswith(".pdf"):
        return {"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": b64}}
    return None


def attachment_files(attachments):
    """Файлы для веб-API: список локальных путей, которые существуют."""
    files, sent, skipped = [], [], []
    for att in attachments:
        fid = att.get("id")
        path = os.path.join(UPLOAD_DIR, fid) if fid else None
        if path and os.path.exists(path):
            files.append(path)
            sent.append(att.get("name", "file"))
        else:
            skipped.append(att.get("name", "file"))
    return files, sent, skipped


# --------------------------------------------------------------------------
# Чат: web-сессия (claude-webapi) и API-ключ
# --------------------------------------------------------------------------

def build_prompt(messages, summary="", memory=None, system=""):
    """Строит единый промт из истории диалога (для веб-сессии, stateless).

    Контекст триммится: остаются последние MAX_CONTEXT_MESSAGES сообщений,
    и промт обрезается до MAX_CONTEXT_CHARS, чтобы длинный чат не перегружал
    запрос и модель не «забывала» ближайший контекст.

    summary — краткое резюме текущего/прошлого чата (перенос контекста).
    memory — список кратких итогов других чатов (общая память между чатами).
    system — пользовательский системный промт (стиль/роль/язык ответа).
    """
    msgs = messages[-MAX_CONTEXT_MESSAGES:]
    head = [system.strip() if system and system.strip() else "Ты — Claude, полезный помощник."]
    if memory:
        mem_lines = ["Вот краткие итоги других чатов (общая память) — используй их, когда уместно:"]
        for i, mem in enumerate(memory):
            mem_lines.append(f"[{i + 1}] {mem}")
        head.append("\n".join(mem_lines))
    if summary:
        head.append(f"Предыдущий разговор (сокращённо): {summary}")
    head.append("Вот текущий диалог:")
    lines = head
    for m in msgs:
        role = "Ты" if m.get("role") == "assistant" else "Пользователь"
        lines.append(f"{role}: {m.get('text', '')}")
    prompt = "\n".join(lines)
    if len(prompt) > MAX_CONTEXT_CHARS:
        # Обрезаем середину диалога, сохраняя head (память/резюме) и конец диалога.
        head_text = "\n".join(head)
        room = MAX_CONTEXT_CHARS - len(head_text) - 12
        if room > 200:
            tail = prompt[-room:]
            prompt = head_text + "\n…[контекст обрезан]…\n" + tail
        else:
            prompt = prompt[-MAX_CONTEXT_CHARS:]
    return prompt


def extract_text(obj):
    """Из SSE JSON-блока получить текст (поддерживает несколько форматов)."""
    if isinstance(obj, str):
        return obj
    if not isinstance(obj, dict):
        return None
    v = obj.get("text")
    if isinstance(v, str):
        return v
    if isinstance(v, list):
        parts = []
        for item in v:
            if isinstance(item, dict) and isinstance(item.get("text"), str):
                parts.append(item["text"])
            elif isinstance(item, str):
                parts.append(item)
        return "".join(parts) if parts else None
    d = obj.get("delta")
    if isinstance(d, dict):
        t = d.get("text")
        if isinstance(t, str):
            return t
        if isinstance(t, list):
            return "".join(x for x in t if isinstance(x, str))
    m = obj.get("message")
    if isinstance(m, dict):
        return extract_text(m)
    return None


async def stream_via_webapi(session_key, prompt, files, send_chunk, conv_id=None, parent_uuid=None, model=MODEL):
    """Стримит ответ Claude через claude-webapi (web-сессия).

    Файлы загружаются с корректным именем (с расширением) — claude-webapi
    отправляет filename=path.name, а без расширения Claude.ai не может
    определить тип изображения и «не видит» картинку.

    conv_id — UUID разговора в Claude. parent_uuid — uuid последнего сообщения
    в разговоре (для продолжения). Возвращает (used_conv, parent_uuid).
    """
    try:
        from claude_webapi import ClaudeClient
    except ImportError:
        raise RuntimeError(
            "Не установлена библиотека claude-webapi. Выполните: pip install claude-webapi"
        )
    client = ClaudeClient(session_key=session_key)
    tmp_files = []
    used_conv = conv_id or str(uuid.uuid4())
    last_parent = parent_uuid
    try:
        await client.init()
        # Копии файлов с расширением, чтобы Claude.ai распознавал типы.
        for path in files:
            base = os.path.basename(path)
            meta_path = os.path.join(UPLOAD_DIR, base + ".json")
            ext = ""
            try:
                with open(meta_path, "r", encoding="utf-8") as mf:
                    meta = json.load(mf)
                ext = mimetypes.guess_extension(meta.get("mime", "")) or ""
            except Exception:
                ext = ""
            tmp = os.path.join(tempfile.gettempdir(), f"cloudchat_{base}{ext}")
            shutil.copyfile(path, tmp)
            tmp_files.append(tmp)
        if conv_id:
            # Используем заданный id разговора (через внутренний поток).
            # Разговоры привязаны к org аккаунта: каждый аккаунт создаёт
            # свой разговор с тем же UUID в своей org. Поэтому всегда
            # вызываем ensure_conversation в org текущего аккаунта и
            # отправляем как продолжение (пустой разговор принимает root parent).
            await client.ensure_conversation(used_conv)
            last_err = None
            ok = False
            # Пробуем поставить сообщение в разговор. Нужны повторы: после
            # delete_conversation не сразу появляется возможность создать
            # разговор с тем же UUID (Claude отвечает Resource not found).
            for attempt in range(6):
                try:
                    streamer = client._send_stream(
                        conv_id=used_conv, prompt=prompt, files=tmp_files,
                        model=model, parent_uuid=parent_uuid or "00000000-0000-4000-8000-000000000000",
                        is_new_conversation=False,
                    )
                    async for chunk in streamer:
                        text = getattr(chunk, "text_delta", None)
                        if text:
                            send_chunk(f"data: {json.dumps({'text': text})}\n\n")
                        meta = getattr(chunk, "metadata", None)
                        if isinstance(meta, dict) and meta.get("parent_message_uuid"):
                            last_parent = meta["parent_message_uuid"]
                    ok = True
                    break
                except Exception as e:
                    msg = str(e)
                    low = msg.lower()
                    if "already exists" in low or "already_exists" in low or "could not be created" in low:
                        # ensure_conversation создаёт разговор, но комплект
                        # уже отдан разговором — пробуем продолжить с leaf.
                        try:
                            info = await client.get_conversation(used_conv)
                            leaf = (info or {}).get("current_leaf_message_uuid")
                        except Exception:
                            leaf = None
                        if leaf:
                            parent_uuid = leaf
                            last_err = e
                            await asyncio.sleep(0.5)
                            continue
                        # Недоступен — удаляем и создаём заново после паузы.
                        try:
                            await client.delete_conversation(used_conv)
                        except Exception:
                            pass
                        last_err = e
                        await asyncio.sleep(1.5)
                        continue
                    if "resource not found" in low:
                        # Разговор есть, но parent unknown/устарел —
                        # берём текущий leaf и пробуем продолжить с него.
                        try:
                            info = await client.get_conversation(used_conv)
                            leaf = (info or {}).get("current_leaf_message_uuid")
                        except Exception:
                            leaf = None
                        if leaf:
                            parent_uuid = leaf
                            last_err = e
                            continue
                        # Не удалось получить leaf — разговор недоступен,
                        # удаляем (игнорируя ошибки) и создаём заново после паузы.
                        try:
                            await client.delete_conversation(used_conv)
                        except Exception:
                            pass
                        last_err = e
                        await asyncio.sleep(1.5)
                        continue
                    raise
            if not ok:
                raise last_err or RuntimeError("Не удалось отправить запрос в Claude")
        else:
            async for chunk in client.generate_content_stream(prompt, files=tmp_files, model=model):
                text = getattr(chunk, "text_delta", None)
                if text:
                    send_chunk(f"data: {json.dumps({'text': text})}\n\n")
        return used_conv, last_parent
    finally:
        for tmp in tmp_files:
            try:
                os.remove(tmp)
            except OSError:
                pass
        try:
            await client.close()
        except Exception:
            pass


def chat_stream_api(api_key, messages, attachments, summary="", memory=None, model=MODEL, system=""):
    """Чат через официальный Anthropic Messages API. Возвращает (SSE-итератор, info)."""
    payload_messages = [dict(m) for m in messages]
    # Тримминг контекста: оставляем последние MAX_CONTEXT_MESSAGES сообщений,
    # чтобы длинный чат не перегружал запрос.
    if len(payload_messages) > MAX_CONTEXT_MESSAGES:
        payload_messages = payload_messages[-MAX_CONTEXT_MESSAGES:]
    payload = {"model": model, "max_tokens": MAX_TOKENS, "messages": payload_messages, "stream": True}
    # Общая память / резюме + пользовательский системный промт — как system-сообщение.
    mem_lines = []
    if system and system.strip():
        mem_lines.append(system.strip())
    if memory:
        mem_lines.append("Краткие итоги других чатов (общая память) — используй, когда уместно:")
        for i, mem in enumerate(memory):
            mem_lines.append(f"[{i + 1}] {mem}")
    if summary:
        mem_lines.append(f"Предыдущий разговор (сокращённо): {summary}")
    if mem_lines:
        payload["system"] = "\n".join(mem_lines)
    sent, skipped = [], []
    if attachments:
        for m in reversed(payload_messages):
            if m.get("role") == "user":
                blocks = [{"type": "text", "text": m.get("text", "")}]
                for att in attachments:
                    blk = attachment_block(att)
                    if blk is not None:
                        blocks.append(blk)
                        sent.append(att.get("name", "file"))
                    else:
                        skipped.append(att.get("name", "file"))
                m["content"] = blocks
                m.pop("text", None)
                break
    body = json.dumps(payload).encode()
    headers = {
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "x-api-key": api_key,
        "anthropic-version": ANTHROPIC_VERSION,
        "User-Agent": "cloud-chat/1.0",
    }
    req = urllib.request.Request(API_KEY_BASE + "/v1/messages", data=body, method="POST", headers=headers)
    resp = urllib.request.urlopen(req, timeout=180, context=_SSL)

    def gen():
        buf = b""
        try:
            while True:
                chunk = resp.read(1024)
                if not chunk:
                    break
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    line = line.decode("utf-8", "ignore").strip()
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if not data or data == "[DONE]":
                        continue
                    try:
                        j = json.loads(data)
                        text = extract_text(j)
                        if text:
                            yield text
                    except Exception:
                        pass
        finally:
            resp.close()
    return gen(), {"sent": sent, "skipped": skipped}


# --------------------------------------------------------------------------
# HTTP-сервер
# --------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _send_json(self, obj, code=200):
        data = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _read_body(self):
        n = int(self.headers.get("Content-Length", 0))
        return json.loads(self.rfile.read(n) or b"{}")

    def is_unlocked(self):
        """Приложение разблокировано: cookie unlock, валидный ?access= или ?pin=."""
        for part in self.headers.get("Cookie", "").split(";"):
            part = part.strip()
            if part.startswith("cloudchat_unlock="):
                return True
        qs = getattr(self, "_qs", "") or ""
        tok = get_access_token()
        lock = load_lock()
        for part in qs.split("&"):
            if part.startswith("access=") and tok and hmac.compare_digest(part[7:], tok):
                return True
            if part.startswith("pin=") and "hash" in lock and pin_matches(part[4:], lock):
                return True
        return False

    # Публичные API, доступные даже при активной защите (для экрана входа).
    OPEN_API = ("/api/health", "/api/lock")

    def _require_unlock(self):
        """Закрывает чувствительные API, если защита активна и приложение заблокировано.

        Возвращает True — запрос можно продолжить; False — уже отказал (401).
        """
        if not security_active():
            return True
        if self.path.startswith(self.OPEN_API):
            return True
        protected = (
            "/api/accounts", "/api/chats", "/api/chat", "/api/backup",
            "/api/sync", "/api/file", "/api/context",
        )
        if self.path.startswith(protected) and not self.is_unlocked():
            self._send_json({"error": "Требуется разблокировка (PIN или токен доступа)"}, 401)
            return False
        return True

    def _serve_static(self, rel):
        rel = rel.lstrip("/")
        if "/" in rel or rel.startswith("."):
            self._send_json({"error": "forbidden"}, 403)
            return
        path = os.path.join(STATIC_DIR, rel)
        ctype = mimetypes.guess_type(rel)[0] or "application/octet-stream"
        if rel == "index.html":
            ctype = "text/html; charset=utf-8"
        elif rel.endswith(".js"):
            ctype = "application/javascript"
        elif rel.endswith(".css"):
            ctype = "text/css"
        try:
            with open(path, "rb") as f:
                data = f.read()
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(data)
        except FileNotFoundError:
            self._send_json({"error": "not found"}, 404)

    def do_GET(self):
        # Игнорируем query-строки для маршрутизации (позволяет обходить кэш
        # браузера через ?v=... без 404), но сохраняем их для проверки токена.
        pure_path, _, _qs = self.path.partition("?")
        self._qs = _qs
        self.path = pure_path
        if not self._require_unlock():
            return
        if self.path in ("/", "/index.html"):
            self._serve_static("index.html")
        elif self.path in ("/app.js", "/style.css"):
            self._serve_static(self.path.lstrip("/"))
        elif self.path == "/api/accounts":
            accounts = load_accounts()
            safe = {k: {"email": v.get("email", "?"), "mode": v.get("mode", "session"),
                        "created": v.get("created", "")} for k, v in accounts.items()}
            self._send_json({"accounts": safe})
        elif self.path == "/api/context/config":
            cfg = load_ai_config()
            key = str(cfg.get("api_key", ""))
            self._send_json({
                "provider": cfg.get("provider", ""),
                "provider_name": AI_PROVIDERS.get(cfg.get("provider", ""), {}).get("name", cfg.get("provider", "")),
                "model": cfg.get("model", ""),
                "base_url": cfg.get("base_url", ""),
                "providers": {k: {"name": v["name"], "base_url": v["base_url"], "models": v["models"]}
                              for k, v in AI_PROVIDERS.items()},
                "api_key_set": bool(key),
                "api_key_masked": (key[:6] + "…" + key[-4:]) if len(key) > 10 else "",
            })
        elif self.path == "/api/chats":
            # Авторитетный список чатов программы.
            self._send_json({"chats": load_chats_store()})
        elif self.path == "/api/health":
            self._send_json({"ok": True})
        elif self.path == "/api/lock/status":
            self._send_json({"set": "hash" in load_lock()})
        elif self.path == "/api/backup/list":
            try:
                os.makedirs(BACKUP_DIR, exist_ok=True)
                files = sorted([f for f in os.listdir(BACKUP_DIR) if f.endswith(".json")], reverse=True)
                self._send_json({"files": files})
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif self.path.startswith("/api/backup/download"):
            pure_path, _, qs = self.path.partition("?")
            fname = pure_path.rsplit("/", 1)[-1]
            if not re.fullmatch(r"backup-[\d\-]+\.json", fname):
                self._send_json({"error": "bad name"}, 400)
                return
            path = os.path.join(BACKUP_DIR, fname)
            try:
                with open(path, "rb") as f:
                    data = f.read()
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Content-Disposition", f'attachment; filename="{fname}"')
                self.end_headers()
                self.wfile.write(data)
            except FileNotFoundError:
                self._send_json({"error": "бэкап не найден"}, 404)
        elif self.path == "/api/backup/sizes":
            # Размеры бэкапов для управления хранением.
            try:
                os.makedirs(BACKUP_DIR, exist_ok=True)
                out = []
                total = 0
                for f in sorted(os.listdir(BACKUP_DIR)):
                    if not f.endswith(".json"):
                        continue
                    p = os.path.join(BACKUP_DIR, f)
                    try:
                        sz = os.path.getsize(p)
                    except OSError:
                        sz = 0
                    total += sz
                    out.append({"name": f, "size": sz})
                self._send_json({"files": out, "total": total})
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif self.path == "/api/sync/status":
            try:
                sd = resolve_sync_dir()
                cfg = load_sync_config()
                exists = os.path.isdir(sd)
                files = []
                if exists:
                    try:
                        files = [f for f in os.listdir(sd) if f.endswith(".json")]
                    except OSError:
                        files = []
                self._send_json({"dir": sd, "exists": exists, "count": len(files), "configured": bool(cfg.get("dir", "").strip())})
            except Exception as e:
                self._send_json({"error": str(e)}, 500)
        elif self.path.startswith("/api/file/"):
            fid = self.path.rsplit("/", 1)[-1]
            if not re.fullmatch(r"[0-9a-f]{12}", fid):
                self._send_json({"error": "bad id"}, 400)
                return
            # Защита файлов PIN-кодом / токеном: файл отдаётся только при
            # разблокировке (cookie unlock, ?access= или ?pin=).
            if security_active():
                pin = ""
                for part in (self._qs or "").split("&"):
                    if part.startswith("pin="):
                        pin = part[4:]
                        break
                unlocked = False
                for part in self.headers.get("Cookie", "").split(";"):
                    part = part.strip()
                    if part.startswith("cloudchat_unlock="):
                        unlocked = True
                        break
                if not unlocked:
                    lock = load_lock()
                    if not pin_matches(pin, lock):
                        self._send_json({"error": "PIN/токен требуется для доступа к файлам"}, 401)
                        return
            path = os.path.join(UPLOAD_DIR, fid)
            meta_path = os.path.join(UPLOAD_DIR, fid + ".json")
            try:
                with open(path, "rb") as f:
                    data = f.read()
                mime = "application/octet-stream"
                filename = fid
                try:
                    with open(meta_path, "r", encoding="utf-8") as mf:
                        meta = json.load(mf)
                    mime = meta.get("mime", mime)
                    filename = meta.get("name", filename)
                except Exception:
                    pass
                safe_name = re.sub(r'["\r\n\\]', "_", filename)
                self.send_response(200)
                self.send_header("Content-Type", mime)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Content-Disposition", f"inline; filename=\"{safe_name}\"")
                self.send_header("Cache-Control", "private, max-age=3600")
                self.end_headers()
                self.wfile.write(data)
            except FileNotFoundError:
                self._send_json({"error": "файл не найден"}, 404)
        else:
            self._send_json({"error": "not found"}, 404)

    def do_POST(self):
        # Сохраняем query-строку для проверки токена доступа.
        _pure, _, _qs = self.path.partition("?")
        self._qs = _qs
        self.path = _pure
        if not self._require_unlock():
            return
        try:
            body = self._read_body()
        except Exception:
            self._send_json({"error": "bad body"}, 400)
            return

        if self.path == "/api/accounts":
            email = str(body.get("email", "")).strip()
            mode = body.get("mode", "password")
            try:
                acc_id = str(uuid.uuid4())[:8]
                accounts = load_accounts()
                if mode == "cookie":
                    cookie_str = body.get("cookie", "")
                    cookies = parse_cookie_string(cookie_str)
                    session_key = extract_session_key(cookies, cookie_str)
                    if not session_key:
                        raise RuntimeError(
                            "Cookie-строка не содержит sessionKey (sk-ant-sid...). "
                            "Скопируйте cookie sessionKey из браузера или вставьте строку sk-ant-sid..."
                        )
                    accounts[acc_id] = {"email": email or "ручная сессия", "mode": "cookie",
                                        "session_key": session_key, "cookies": cookies,
                                        "created": "cookie"}
                elif mode == "apikey":
                    key = str(body.get("api_key", "")).strip()
                    if not key.startswith("sk-ant-api"):
                        raise RuntimeError("API-ключ должен начинаться с sk-ant-api...")
                    accounts[acc_id] = {"email": email or "API-ключ", "mode": "apikey",
                                        "api_key": key, "created": "apikey"}
                else:
                    cookies = do_login(email, str(body.get("password", "")))
                    session_key = extract_session_key(cookies)
                    if not session_key:
                        raise RuntimeError("Не удалось получить sessionKey после входа по паролю")
                    accounts[acc_id] = {"email": email, "mode": "password",
                                        "session_key": session_key, "cookies": cookies,
                                        "created": "session"}
                save_accounts(accounts)
                self._send_json({"id": acc_id})
            except Exception as e:
                self._send_json({"error": str(e)}, 400)

        elif self.path == "/api/context/config":
            # Сохранение конфига внешнего ИИ (провайдер, ключ, модель, base_url).
            provider = str(body.get("provider", "")).strip()
            api_key = str(body.get("api_key", "")).strip()
            model = str(body.get("model", "")).strip()
            base_url = str(body.get("base_url", "")).strip()
            if provider and provider not in AI_PROVIDERS:
                self._send_json({"error": f"Неизвестный провайдер: {provider}"}, 400)
                return
            cfg = load_ai_config()
            if provider:
                cfg["provider"] = provider
            if api_key:
                cfg["api_key"] = api_key
            if model:
                cfg["model"] = model
            if base_url:
                cfg["base_url"] = base_url
            # Если provider выбран, но модель не задана — подставим первую из пресета.
            if cfg.get("provider") and not cfg.get("model"):
                presets = AI_PROVIDERS.get(cfg.get("provider"), {}).get("models") or []
                if presets:
                    cfg["model"] = presets[0]
            # При смене провайдера с полым ключом очистим старую модель, если она не подходит.
            save_ai_config(cfg)
            self._send_json({"ok": True})

        elif self.path == "/api/context/test":
            # Проверка ключ+провайдер+модель одним коротким запросом.
            provider = str(body.get("provider", "")).strip()
            api_key = str(body.get("api_key", "")).strip()
            model = str(body.get("model", "")).strip()
            base_url = str(body.get("base_url", "")).strip()
            cfg = load_ai_config()
            for k, v in (("provider", provider), ("api_key", api_key),
                         ("model", model), ("base_url", base_url)):
                if v:
                    cfg[k] = v
            if not cfg.get("provider") or not cfg.get("api_key"):
                self._send_json({"error": "Не указан провайдер или API-ключ."}, 400)
                return
            try:
                out = external_ai_chat(
                    [{"role": "user", "content": "Ответь только: OK"}], config=cfg)
                self._send_json({"ok": True, "reply": out})
            except Exception as e:
                self._send_json({"error": str(e)}, 400)

        elif self.path == "/api/context/boost":
            # Улучшение контекста: внешний ИИ делает качественный итог текста чата.
            text = str(body.get("text", "")).strip()
            if not text:
                self._send_json({"error": "Пустой текст для суммаризации."}, 400)
                return
            cfg = load_ai_config()
            if not cfg.get("provider") or not cfg.get("api_key"):
                self._send_json({"error": "Внешний ИИ не настроен. Откройте «🧠 ИИ-контекст» и добавьте API-ключ."}, 400)
                return
            prompt = (
                "Ты — помощник по работе с контекстом чата. Кратко и структурно подведи "
                "итог данного диалога, чтобы его можно было перенести в новый чат. Сохрани "
                "все ключевые факты, решения, числа, упоминаемые объекты и незавершённые "
                "задачи. Используй 4-8 предложений или короткий список. Не добавляй "
                "общие фразы, только факты из диалога.\n\n" + text
            )
            try:
                out = external_ai_chat([{"role": "user", "content": prompt}], config=cfg)
                if not out:
                    raise RuntimeError("Внешний ИИ вернул пустой итог.")
                self._send_json({"ok": True, "summary": out})
            except Exception as e:
                self._send_json({"error": str(e)}, 400)

        elif self.path == "/api/accounts/check":
            # Проверка, что сессия/API-ключ аккаунта всё ещё работоспособны.
            acc_id = str(body.get("account_id", "") or "")
            account = load_accounts().get(acc_id)
            if not account:
                self._send_json({"error": "аккаунт не найден"}, 404)
                return
            mode = account.get("mode")
            try:
                if mode == "apikey":
                    req = urllib.request.Request(
                        API_KEY_BASE + "/v1/messages",
                        data=json.dumps({"model": MODEL, "max_tokens": 1,
                                         "messages": [{"role": "user", "text": "ok"}]}).encode(),
                        method="POST",
                        headers={"Content-Type": "application/json", "x-api-key": account.get("api_key", ""),
                                 "anthropic-version": ANTHROPIC_VERSION, "User-Agent": "cloud-chat/1.0"})
                    urllib.request.urlopen(req, timeout=30, context=_SSL).close()
                    self._send_json({"ok": True})
                else:
                    async def _check():
                        from claude_webapi import ClaudeClient
                        client = ClaudeClient(session_key=account.get("session_key", ""))
                        try:
                            await client.init()
                            # Минимальный запрос, чтобы убедиться, что сессия живая.
                            async for _ in client.generate_content_stream("ok", model=MODEL):
                                break
                            return True
                        finally:
                            try:
                                await client.close()
                            except Exception:
                                pass
                    asyncio.run(_check())
                    self._send_json({"ok": True})
            except Exception as e:
                self._send_json({"error": str(e)})

        elif self.path == "/api/upload":
            try:
                meta = save_upload(body.get("name", "file"), body.get("mime", "application/octet-stream"),
                                   body.get("data", ""))
                self._send_json(meta)
            except Exception as e:
                self._send_json({"error": str(e)}, 400)

        elif self.path == "/api/chat":
            acc_id = body.get("account_id", "")
            account = load_accounts().get(acc_id)
            if not account:
                self._send_json({"error": "аккаунт не найден"}, 404)
                return
            messages = body.get("messages", [])
            attachments = body.get("attachments", []) or []
            summary = str(body.get("summary", "") or "")
            memory = body.get("memory") or []
            chat_id = str(body.get("chat_id", "") or "")
            model = str(body.get("model", "") or "").strip()
            if model not in MODELS.values():
                model = MODEL
            system = str(body.get("system", "") or "")
            try:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()

                def send_chunk(s):
                    b = s.encode()
                    self.wfile.write(f"{len(b):X}\r\n".encode() + b + b"\r\n")
                    self.wfile.flush()

                def end_chunks():
                    # Корректный терминатор chunked-ответа (не через send_chunk,
                    # иначе он добавляет лишний заголовок чанка и поток не завершается).
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()

                mode = account.get("mode")
                if mode == "apikey":
                    # Создание запроса (urlopen) может бросить ошибку авторизации/сети
                    # (например 401 при плохом ключе) — передаём её как SSE-ошибку,
                    # чтобы клиент мог отметить аккаунт в лимите и перейти к следующему.
                    try:
                        streamer, info = chat_stream_api(account.get("api_key", ""), messages, attachments, summary, memory, model=model, system=system)
                    except Exception as e:
                        send_chunk(f"data: {json.dumps({'error': str(e)})}\n\n")
                        end_chunks()
                        return
                    meta_event = json.dumps({"meta": info}).replace("\n", "")
                    send_chunk(f"data: {meta_event}\n\n")
                    try:
                        for piece in streamer:
                            send_chunk(f"data: {json.dumps({'text': piece})}\n\n")
                        send_chunk("data: [DONE]\n\n")
                    except Exception as e:
                        send_chunk(f"data: {json.dumps({'error': str(e)})}\n\n")
                    end_chunks()
                else:
                    # web-сессия через claude-webapi
                    files, sent, skipped = attachment_files(attachments)
                    prompt = build_prompt(messages, summary, memory, system=system)
                    meta_event = json.dumps({"meta": {"sent": sent, "skipped": skipped}}).replace("\n", "")
                    send_chunk(f"data: {meta_event}\n\n")
                    # Один разговор в Claude на чат программы (id стабильный) —
                    # чтобы при удалении чата можно было удалить разговор в Claude.
                    conv_id = ""
                    parent_uuid = None
                    if chat_id:
                        conv_id = str(uuid.uuid5(uuid.NAMESPACE_URL, "cloudchat:" + chat_id))
                        # Сохранённый parent-uuid для продолжения разговора.
                        convs = load_chat_convs().get(chat_id, {})
                        parent_uuid = convs.get(acc_id, {}).get("parent")
                    try:
                        used_conv, new_parent = asyncio.run(stream_via_webapi(
                            account.get("session_key", ""), prompt, files, send_chunk,
                            conv_id=conv_id or None, parent_uuid=parent_uuid, model=model))
                        if chat_id and used_conv:
                            record_chat_conv(chat_id, acc_id, used_conv, new_parent)
                        send_chunk("data: [DONE]\n\n")
                    except Exception as e:
                        send_chunk(f"data: {json.dumps({'error': str(e)})}\n\n")
                    end_chunks()
            except Exception as e:
                self._send_json({"error": str(e)}, 500)

        elif self.path == "/api/chat/delete":
            # Удаление чата программы — вместе с разговорами в Claude.
            chat_id = str(body.get("chat_id", "") or "")
            if not chat_id:
                self._send_json({"error": "chat_id не задан"}, 400)
                return
            data = load_chat_convs()
            entry = data.get(chat_id)
            if not entry:
                self._send_json({"ok": True, "deleted": 0})
                return
            deleted = 0
            errors = []
            for acc_id, info in entry.items():
                conv_ids = info.get("convs", []) if isinstance(info, dict) else []
                account = load_accounts().get(acc_id)
                if not account or account.get("mode") == "apikey":
                    continue
                try:
                    async def _del_convs(acc=account, convs=conv_ids):
                        nonlocal deleted
                        from claude_webapi import ClaudeClient
                        client = ClaudeClient(session_key=acc.get("session_key", ""))
                        try:
                            await client.init()
                            for cid in convs:
                                try:
                                    await client.delete_conversation(cid)
                                    deleted += 1
                                except Exception as e:
                                    errors.append(f"{cid[:8]}: {e}")
                        finally:
                            try:
                                await client.close()
                            except Exception:
                                pass
                    asyncio.run(_del_convs())
                except Exception as e:
                    errors.append(f"аккаунт {acc_id}: {e}")
            del data[chat_id]
            save_chat_convs(data)
            self._send_json({"ok": True, "deleted": deleted, "errors": errors})

        elif self.path == "/api/lock":
            action = body.get("action", "")
            try:
                if action == "setup":
                    pin = validate_pin(body.get("pin"))
                    save_lock(hash_pin(pin))
                    self._send_json({"ok": True})
                elif action == "unlock":
                    # Проверка PIN + cookie разблокировки для файлов /api/file
                    lock = load_lock()
                    if "hash" not in lock:
                        self._send_json({"error": "PIN не задан"}, 400)
                        return
                    allowed, wait = _pin_attempt_allowed(self)
                    if not allowed:
                        self._send_json({"error": f"Слишком много попыток. Подождите {wait} сек."}, 429)
                        return
                    ok = pin_matches(body.get("pin", ""), lock)
                    _record_pin_attempt(self, ok)
                    if not ok:
                        self._send_json({"error": "Неверный PIN"}, 401)
                        return
                    data = json.dumps({"ok": True}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Set-Cookie", "cloudchat_unlock=1; Path=/; HttpOnly; SameSite=Lax")
                    self.end_headers()
                    self.wfile.write(data)
                elif action == "check":
                    lock = load_lock()
                    allowed, wait = _pin_attempt_allowed(self)
                    if not allowed:
                        self._send_json({"error": f"Слишком много попыток. Подождите {wait} сек."}, 429)
                        return
                    ok = pin_matches(body.get("pin", ""), lock)
                    _record_pin_attempt(self, ok)
                    if ok:
                        self._send_json({"ok": True})
                    else:
                        self._send_json({"error": "Неверный PIN"}, 401)
                elif action == "unlock_access":
                    # Разблокировка по секретному токену доступа (share-link).
                    token = str(body.get("token", "")).strip()
                    if not token:
                        self._send_json({"error": "Токен не задан"}, 400)
                        return
                    if not get_access_token() or not hmac.compare_digest(token, get_access_token()):
                        self._send_json({"error": "Неверный токен доступа"}, 401)
                        return
                    data = json.dumps({"ok": True}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Set-Cookie", "cloudchat_unlock=1; Path=/; HttpOnly; SameSite=Lax")
                    self.end_headers()
                    self.wfile.write(data)
                elif action == "change":
                    lock = load_lock()
                    if "hash" not in lock:
                        self._send_json({"error": "PIN ещё не задан"}, 400)
                        return
                    if not pin_matches(body.get("old_pin", ""), lock):
                        self._send_json({"error": "Текущий PIN неверный"}, 401)
                        return
                    pin = validate_pin(body.get("new_pin"))
                    new_lock = hash_pin(pin)
                    # Сохраняем токен доступа, если он был задан.
                    if "access" in lock:
                        new_lock["access"] = lock["access"]
                    save_lock(new_lock)
                    self._send_json({"ok": True})
                elif action == "access":
                    # Просмотр/создание/перегенерация секретного токена доступа.
                    # Требует разблокированное приложение (через cookie/?access=).
                    if not self.is_unlocked():
                        self._send_json({"error": "Разблокируйте приложение, чтобы управлять токеном"}, 401)
                        return
                    mode = body.get("mode", "view")
                    token = get_access_token()
                    if mode == "generate":
                        token = generate_access_token()
                        set_access_token(token)
                        self._send_json({"ok": True, "token": token})
                    elif mode == "revoke":
                        lk = load_lock()
                        lk.pop("access", None)
                        save_lock(lk)
                        self._send_json({"ok": True, "token": ""})
                    else:
                        self._send_json({"ok": True, "token": token})
                else:
                    self._send_json({"error": "неизвестное действие"}, 400)
            except RuntimeError as e:
                self._send_json({"error": str(e)}, 400)
            except Exception as e:
                self._send_json({"error": str(e)}, 500)

        elif self.path == "/api/chats":
            # Сохранить полный список чатов в авторитетное хранилище сервера.
            chats = body.get("chats")
            if not isinstance(chats, list):
                self._send_json({"error": "chats не задан"}, 400)
                return
            try:
                clean = []
                seen = set()
                for c in chats:
                    if not isinstance(c, dict) or not c.get("id"):
                        continue
                    cid = str(c.get("id"))
                    if cid in seen:
                        continue
                    seen.add(cid)
                    clean.append(c)
                save_chats_store(clean)
                self._send_json({"ok": True, "count": len(clean)})
            except Exception as e:
                self._send_json({"error": str(e)}, 500)

        elif self.path == "/api/backup":
            # Сохранить чаты в файл на сервере (авто-бэкап).
            chats = body.get("chats")
            if not isinstance(chats, list):
                self._send_json({"error": "chats не задан"}, 400)
                return
            try:
                os.makedirs(BACKUP_DIR, exist_ok=True)
                ts = datetime.now().strftime("%Y%m%d-%H%M%S")
                fname = f"backup-{ts}.json"
                with open(os.path.join(BACKUP_DIR, fname), "w", encoding="utf-8") as f:
                    json.dump({"chats": chats, "ts": ts}, f, ensure_ascii=False)
                self._send_json({"ok": True, "file": fname})
            except Exception as e:
                self._send_json({"error": str(e)}, 500)

        elif self.path == "/api/sync/config":
            # Установить/посмотреть путь к папке синхронизации.
            new_dir = str(body.get("dir", "") or "").strip()
            try:
                cfg = load_sync_config()
                if new_dir:
                    d = os.path.expanduser(new_dir)
                    if not os.path.isabs(d):
                        d = os.path.join(BASE_DIR, d)
                    os.makedirs(d, exist_ok=True)
                    cfg["dir"] = d
                    save_sync_config(cfg)
                self._send_json({"ok": True, "dir": cfg.get("dir", "")})
            except Exception as e:
                self._send_json({"error": str(e)}, 500)

        elif self.path == "/api/sync/push":
            # Выгрузить чаты в папку синхронизации (для облачной синхронизации).
            chats = body.get("chats")
            if not isinstance(chats, list):
                self._send_json({"error": "chats не задан"}, 400)
                return
            try:
                sd = resolve_sync_dir()
                os.makedirs(sd, exist_ok=True)
                ts = datetime.now().strftime("%Y%m%d-%H%M%S")
                fname = f"sync-{ts}.json"
                with open(os.path.join(sd, fname), "w", encoding="utf-8") as f:
                    json.dump({"chats": chats, "ts": ts}, f, ensure_ascii=False)
                self._send_json({"ok": True, "file": fname, "dir": sd})
            except Exception as e:
                self._send_json({"error": str(e)}, 500)

        elif self.path == "/api/sync/pull":
            # Импортировать чаты из папки синхронизации (новые бэкапы).
            try:
                sd = resolve_sync_dir()
                if not os.path.isdir(sd):
                    self._send_json({"error": "папка синхронизации не найдена"}, 400)
                    return
                chats = []
                for f in sorted(os.listdir(sd)):
                    if not f.endswith(".json"):
                        continue
                    try:
                        with open(os.path.join(sd, f), "r", encoding="utf-8") as jf:
                            data = json.load(jf)
                        if isinstance(data, dict) and isinstance(data.get("chats"), list):
                            chats.extend(data["chats"])
                    except Exception:
                        continue
                self._send_json({"chats": chats})
            except Exception as e:
                self._send_json({"error": str(e)}, 500)

        elif self.path == "/api/backup/delete":
            # Удалить один бэкап.
            fname = str(body.get("file", "") or "")
            if not re.fullmatch(r"backup-[\d\-]+\.json", fname):
                self._send_json({"error": "bad name"}, 400)
                return
            try:
                os.remove(os.path.join(BACKUP_DIR, fname))
                self._send_json({"ok": True})
            except FileNotFoundError:
                self._send_json({"error": "бэкап не найден"}, 404)
            except Exception as e:
                self._send_json({"error": str(e)}, 500)

        elif self.path == "/api/backup/clean":
            # Удалить старые бэкапы, оставив BACKUP_KEEP последних.
            try:
                os.makedirs(BACKUP_DIR, exist_ok=True)
                files = sorted([f for f in os.listdir(BACKUP_DIR) if f.endswith(".json")])
                removed = []
                for f in files[:-BACKUP_KEEP] if len(files) > BACKUP_KEEP else []:
                    os.remove(os.path.join(BACKUP_DIR, f))
                    removed.append(f)
                self._send_json({"ok": True, "removed": removed})
            except Exception as e:
                self._send_json({"error": str(e)}, 500)

        else:
            self._send_json({"error": "not found"}, 404)

    def do_DELETE(self):
        acc_id = self.path.rsplit("/", 1)[-1]
        accounts = load_accounts()
        if acc_id in accounts:
            del accounts[acc_id]
            save_accounts(accounts)
            self._send_json({"ok": True})
        else:
            self._send_json({"error": "аккаунт не найден"}, 404)


def setup_logging():
    """Логирование в server.log (работает даже при запуске без консоли — pythonw)."""
    logger = logging.getLogger("cloudchat")
    if logger.handlers:
        return logger
    logger.setLevel(logging.INFO)
    try:
        fh = logging.FileHandler(LOG_FILE, encoding="utf-8")
        fh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
        logger.addHandler(fh)
    except Exception:
        pass
    # Также пишем в stdout, если он доступен (обычный запуск в консоли).
    try:
        sh = logging.StreamHandler()
        sh.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(message)s"))
        logger.addHandler(sh)
    except Exception:
        pass
    return logger


def write_pid():
    try:
        with open(PID_FILE, "w", encoding="utf-8") as f:
            f.write(str(os.getpid()))
    except Exception:
        pass


def remove_pid():
    try:
        if os.path.exists(PID_FILE):
            os.remove(PID_FILE)
    except Exception:
        pass


def main():
    logger = setup_logging()
    os.makedirs(STATIC_DIR, exist_ok=True)
    os.makedirs(UPLOAD_DIR, exist_ok=True)
    write_pid()
    # Удаляем PID-файл при выходе (Ctrl+C, SIGTERM, закрытие).
    atexit.register(remove_pid)

    def _stop(signum, frame):
        logger.info("Получен сигнал остановки (%s).", signum)
        raise SystemExit(0)

    try:
        signal.signal(signal.SIGINT, _stop)
        signal.signal(signal.SIGTERM, _stop)
    except Exception:
        pass

    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    logger.info("Cloud chat запущен: http://localhost:%d", PORT)
    logger.info("PID: %d", os.getpid())
    try:
        srv.serve_forever()
    except (KeyboardInterrupt, SystemExit):
        logger.info("Сервер остановлен.")
    finally:
        remove_pid()


if __name__ == "__main__":
    main()
