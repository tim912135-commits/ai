@echo off
REM ============================================================
REM  Cloud Chat - остановка сервера
REM  Останавливает фоновый сервер и (по желанию) задачу автозапуска.
REM ============================================================
setlocal
cd /d "%~dp0"

echo Останавливаю сервер Cloud Chat...
REM Найдем и завершим процессы python, запущенные через server.py.
taskkill /fi "WINDOWTITLE eq CloudChatBG*" /f 2>nul
taskkill /im pythonw.exe /fi "WINDOWTITLE eq CloudChatBG*" /f 2>nul

REM По умолчанию сервер останавливается по SIGTERM (см. server.py).
REM Если не закрылся - принудительно ищем pid из server.pid.
if exist server.pid (
    for /f "usebackq tokens=*" %%p in ("server.pid") do (
        taskkill /pid %%p /f 2>nul
    )
    del server.pid 2>nul
)

echo Сервер остановлен.
echo.
echo Если хотите убрать автозапуск (планировщик):
echo    schtasks /delete /tn CloudChatAutoStart /f
endlocal
