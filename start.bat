@echo off
title Cloud Chat
cd /d "%~dp0"
echo ==========================================
echo    Cloud Chat - запускается...
echo   Откройте в браузере: http://localhost:8000
echo   Остановить: нажмите Ctrl + C в этом окне
echo ==========================================
echo.
python -c "import claude_webapi" 2>nul || (
    echo  installing claude-webapi...
    python -m pip install claude-webapi
)
python server.py
echo.
echo Сервер остановлен.
pause
