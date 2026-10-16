@echo off
rem Start the native voice agent by hand (the old supervisor.py is gone/stopped). Needs these env vars or main.py crashes with FileNotFoundError.
cd /d C:\Users\Welcome\OneDrive\Desktop\galaxy-crm\voice-server
set DATA_DIR=C:\Users\Welcome\OneDrive\Desktop\galaxy-crm\voice-server\data
set FIREBASE_SERVICE_ACCOUNT_FILE=C:\Users\Welcome\.galaxy-voice\firebase.json
set PYTHONUNBUFFERED=1
.venv-native\Scripts\python.exe main.py >> data\native_out.log 2>&1
