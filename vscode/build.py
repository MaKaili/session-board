"""Bundle only the board modules needed by the extension. No logs or web assets."""

from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

here = Path(__file__).resolve().parent
board = here.parent / "scripts/session_board/board"

with ZipFile(here / "board.pyz", "w", ZIP_DEFLATED) as bundle:
    bundle.write(here / "bridge.py", "__main__.py")
    for name in ("__init__.py", "groups.py", "reader.py", "server.py"):
        bundle.write(board / name, f"board/{name}")
