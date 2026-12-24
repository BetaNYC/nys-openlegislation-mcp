"""Is a saved captions.vtt really captions? Shared by the archive, merge_holding.py and
seed_ledger.py. The site has answered 200 with "Failed to connect to database" in place of
captions, so a file being there, or its size, proves nothing."""
import re

BAD_NAME = "captions-not-valid.txt"  # where a saved error message is moved, never deleted
CUE = re.compile(rb"\d\d:\d\d\.\d{3}[ \t]+-->[ \t]+\d\d:")


def is_vtt(body):
    return body.removeprefix(b"\xef\xbb\xbf").startswith(b"WEBVTT")


def has_cues(body):
    """A clip without captions gets a WebVTT header and no timed lines."""
    return is_vtt(body) and CUE.search(body) is not None


def state(folder):
    """"ok", "missing", "bad" (read, and not WebVTT with timed lines) or "unknown" (could not be read just now,
    e.g. a network share hiccup: never a reason to move or replace the file)."""
    try:
        with open(folder / "captions.vtt", "rb") as f:
            body = f.read(4096)  # the first timed line is near the top: no need for the whole file
            if is_vtt(body) and not has_cues(body):
                body += f.read()
            return "ok" if has_cues(body) else "bad"
    except FileNotFoundError:
        return "missing"
    except OSError:
        return "unknown"
