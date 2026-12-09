@echo off
REM ============================================================
REM  Cloud Chat - запуск в фоне (без консоли, без Docker)
REM  Запустит сервер раз и навсегда: работает даже после закрытия
REM  этой консоли, перезапускается автоматически при сбоях.
REM  Остановить: удалить файл server.pid или в Task Manager
REM  найти python и завершить процесс (или запустить stop.bat).
REM ============================================================
setlocal
cd /d "%~dp0"

REM Убедимся, что claude-webapi установлен.
python -c "import claude_webapi" 2>nul
if errorlevel 1 (
    echo Устанавливаю зависимость claude-webapi...
    python -m pip install -q claude-webapi
)

REM Запускаем сервер в фоне скрытым окном (pythonw - без консоли).
REM logs/pid пишутся в server.log / server.pid рядом с сервером.
start "CloudChatBG" /min pythonw server.py

echo.
echo Cloud Chat запущен в фоне. Откройте в браузере:
echo    http://localhost:8000
echo.
echo Чтобы остановить: запустите stop.bat
endlocal
