#!/bin/zsh
cd "${0:A:h}"
if [ ! -d .venv ]; then
  python3 -m venv .venv || exit 1
fi
if [ ! -f .venv/.ready ]; then
  .venv/bin/python -m pip install -r requirements.txt || exit 1
  touch .venv/.ready
fi
.venv/bin/python run.py
