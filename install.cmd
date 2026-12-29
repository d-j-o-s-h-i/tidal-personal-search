@echo off
rem Close TIDAL first. Installs / updates the TIDAL Personal Search hook.
python "%~dp0apply_patch.py" %*
pause
