@echo off
REM ============================================================
REM  Cloud Chat - ПОСТОЯННЫЙ автозапуск (без Docker, без ручного старта)
REM  Создает задачу планировщика Windows "CloudChatAutoStart", которая
REM  запускает сервер при входе в Windows и перезапускает его, если
REM  он died. Запустите ОДИН раз — после этого сайт всегда в сети.
REM ============================================================
setlocal
cd /d "%~dp0"

set TASK_NAME=CloudChatAutoStart
set SCRIPT="%cd%\server.py"
set PY=pythonw

REM Зависимость.
python -c "import claude_webapi" 2>nul
if errorlevel 1 (
    echo Устанавливаю зависимость claude-webapi...
    python -m pip install -q claude-webapi
)

echo Регистрирую задачу автозапуска: %TASK_NAME% ...
schtasks /create /tn "%TASK_NAME%" /tr "%PY% %SCRIPT%" /sc onstart /rl highest /f
if errorlevel 1 (
    echo.
    echo Ошибка создания задачи. Администраторские права могут понадобиться
    echo при запуске данного батника (ПКМ -> Запустить от имени администратора).
    exit /b 1
)

echo.
echo Готово! Сервер будет запускаться автоматически при включении ПК
echo и перезапускаться при сбоях.
echo.
echo Откройте в браузере:  http://localhost:8000
echo.
echo Остановить автозапуск:  schtasks /delete /tn "%TASK_NAME%" /f
echo Срочно остановить сервер: run stop.bat
endlocal
