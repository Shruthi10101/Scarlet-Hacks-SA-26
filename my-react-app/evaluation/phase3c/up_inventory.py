"""HEAD-only preflight. Never downloads images or modifies the locked inventory."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from html import unescape
import json
from pathlib import Path
import re
import subprocess
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1] / ".local"
SOURCE = "https://sites.google.com/up.edu.mx/har-up/p%C3%A1gina-principal"


def check(entry):
    url = entry.pop("url")
    if urlsplit(url).hostname != "drive.google.com" or urlsplit(url).scheme != "https":
        raise ValueError("Unexpected source")
    headers = subprocess.run(
        ["curl", "-sSIL", "--max-time", "25", "--proto-redir", "=https", url],
        text=True, capture_output=True, check=True
    ).stdout.strip().split("\n\n")[-1]
    size = re.search(r"(?im)^content-length: *(\d+)", headers)
    mime = re.search(r"(?im)^content-type: *([^;\n]+)", headers)
    return {**entry, "urlSha256": sha256(url.encode()).hexdigest(),
            "status": int(headers.split()[1]), "bytes": int(size[1]) if size else None,
            "type": mime[1] if mime else None}


if __name__ == "__main__":
    index = unescape(subprocess.check_output(
        ["curl", "-fsSL", "--max-filesize", "2500000", SOURCE], text=True))
    rows = []
    for person in (6, 9, 13, 17):
        for activity in (1, 8):
            section = index.split(f'id="Subject{person}Activity{activity}Trial1"')[1].split('</div>')[0]
            url, = re.findall(r'href="([^"]+)">Camera1<', section)
            rows.append(dict(subject=person, activity=activity, trial=1, camera=1, url=url))
    with ThreadPoolExecutor(2) as pool:
        result = list(pool.map(check, rows))
    print(json.dumps({"source":SOURCE, "records":result}, indent=2))
