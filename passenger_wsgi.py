"""WSGI entry point for Z.com (DirectAdmin Setup Python App / Passenger)."""
import os
import sys
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

os.environ.setdefault("WEB_HOST_MODE", "1")
os.environ.setdefault("CANE_DATA_DIR", str(APP_DIR.parent / "billoiy_data"))

from app.server import create_app

application = create_app()
