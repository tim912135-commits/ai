# Cloud Chat — Always-running deployment (Docker)
FROM python:3.11-slim

# UTF-8 (русские тексты в чатах/названиях) и параметры для работы в фоне.
ENV PYTHONUNBUFFERED=1 \
    PYTHONIOENCODING=utf-8 \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    PORT=8000 \
    DATA_DIR=/app/data

WORKDIR /app

# Минимальные системные пакеты (ssl/сети).
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Зависимости Python (claude-webapi для веб-сессий Claude).
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Приложение (сервер + статические файлы).
COPY server.py ./
COPY static ./static

# Папка с данными (аккаунты, чаты, сессии, бэкапы, вложения).
RUN mkdir -p /app/data
VOLUME ["/app/data"]

EXPOSE 8000

# Запуск сервера. PORT и DATA_DIR берутся из окружения.
CMD ["python", "server.py"]
