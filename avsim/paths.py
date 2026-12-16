"""Project-wide filesystem locations."""
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODELS_DIR = ROOT / "models"
MODEL_PATH = MODELS_DIR / "best.pt"
REPORTS_DIR = ROOT / "reports"
RECORDINGS_DIR = ROOT / "recordings"
WEB_DIST_DIR = ROOT / "web" / "dist"
