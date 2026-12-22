"""Recording stub for testkit.py: one program standing in for yt-dlp, rsync, git, gh, ssh, curl and
the notification tools. Usage: testkit_stub.py <tool> <args...>. Never touches the network."""
import json
import os
import shutil
import sys
import wave

tool, argv, S = None, [], {}


def opt(name, default=None):
    return argv[argv.index(name) + 1] if name in argv and argv.index(name) + 1 < len(argv) else default


def tiny(path):
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(8000); w.writeframes(b"\0\0" * 800)


def upload_time(vid, title):
    """yt-dlp's "timestamp" (the upload time): the scenario's uploads[vid] (epoch seconds), else 6 pm
    New York on the title's MM/DD/YYYY (or MM/DD/YY) date, else none (as for a video yt-dlp cannot date)."""
    import re
    ts = S.get("uploads", {}).get(vid)
    if ts is None:
        m = re.search(r"\b(\d{1,2})/(\d{1,2})/(\d{4}|\d{2})\b", title)
        if not m:
            return {}
        from zoneinfo import ZoneInfo
        import datetime as dt
        year = int(m[3]) + (2000 if len(m[3]) == 2 else 0)
        ts = int(dt.datetime(year, int(m[1]), int(m[2]), 18, tzinfo=ZoneInfo("America/New_York")).timestamp())
    return {"timestamp": ts}


def main():
    global tool, argv, S
    tool, argv = sys.argv[1], sys.argv[2:]
    with open(os.environ["STUB_CALLS"], "a") as f:
        f.write(json.dumps({"tool": tool, "argv": argv, "cwd": os.getcwd()}) + "\n")
    try:
        S = json.load(open(os.environ["STUB_SCENARIO"]))
    except (OSError, ValueError, KeyError):
        S = {}

    if tool == "yt-dlp":
        if "--flat-playlist" in argv:
            rows = S.get("listing", [])
            start = int(opt("--playlist-start", 1))
            end = int(opt("--playlist-end", len(rows) or 1))
            rows = rows[start - 1:end]
            fail = S.get("listing_fail", "")
            if fail.startswith("partial:"):
                for vid, title in rows[: int(fail.split(":")[1])]:
                    print(f"NA\t{vid}\t{title}" if "%(playlist_count)s" in (opt("--print", "") or "") else f"{vid}\t{title}")
                print("ERROR: Read timed out", file=sys.stderr)
                sys.exit(1)
            if fail == "timeout":
                print("ERROR: Unable to download API page: timed out", file=sys.stderr)
                sys.exit(1)
            if fail == "bot":
                print("ERROR: Sign in to confirm you're not a bot", file=sys.stderr)
                sys.exit(1)
            # yt-dlp reports the entry count only when the walk reached the channel's end, else NA
            n = len(S.get("listing", []))
            count = S.get("listing_count", n if "--playlist-end" not in argv or end >= n else "NA")
            with_count = "%(playlist_count)s" in (opt("--print", "") or "")
            for vid, title in rows:
                print(f"{count}\t{vid}\t{title}" if with_count else f"{vid}\t{title}")
            sys.exit(0)
        url = argv[-1]
        vid = url.split("=")[-1]
        what = S.get("download", {}).get(vid, "ok")
        if what == "timeout":
            print(f"ERROR: [youtube] {vid}: Read timed out"); sys.exit(1)
        if what == "bot":
            print(f"ERROR: [youtube] {vid}: Sign in to confirm you're not a bot"); sys.exit(1)
        if what == "later":   # YouTube's rate-limit wording
            print(f"ERROR: [youtube] {vid}: Video unavailable. This content isn't available, try again later."); sys.exit(1)
        if what == "unavailable":
            print(f"ERROR: [youtube] {vid}: Video unavailable"); sys.exit(1)
        if what == "removed":
            print(f"ERROR: [youtube] {vid}: Video unavailable. This video has been removed by the uploader"); sys.exit(1)
        if what.startswith("say:"):   # any YouTube error message, word for word
            print(f"ERROR: [youtube] {vid}: {what[4:]}"); sys.exit(1)
        if what == "private":
            print(f"ERROR: [youtube] {vid}: Private video. Sign in if you've been granted access"); sys.exit(1)
        tiny(f"{vid}.m4a")
        title = S.get("titles", {}).get(vid, f"Senate Session {vid}")
        json.dump({"id": vid, "title": title, "duration": 3600, **upload_time(vid, title)}, open(f"{vid}.info.json", "w"))
        archive = opt("--download-archive")
        if archive:
            with open(archive, "a") as f:
                f.write(f"youtube {vid}\n")
        print(f"[download] {vid} ok")
        sys.exit(0)

    if tool == "rsync":
        code = int(S.get("rsync", 0))
        if code:
            print("rsync: connection unexpectedly closed (stub)", file=sys.stderr)
            sys.exit(code)
        files = [a for a in argv if not a.startswith("-")]
        dest = files.pop() if files else ""
        if dest and ":" not in dest:
            os.makedirs(dest, exist_ok=True)
            for f in files:
                shutil.copy(f, dest)
        sys.exit(0)

    if tool == "git":
        if argv[:1] == ["clone"]:
            os.makedirs(os.path.join(argv[-1], ".git"), exist_ok=True)
        sys.exit(0)

    if tool in ("gh", "osascript", "terminal-notifier"):
        sys.exit(0)

    # ssh, scp, curl: no network in tests
    print(f"{tool}: network is not available in tests (stub)", file=sys.stderr)
    sys.exit(255 if tool in ("ssh", "scp") else 7)


if __name__ == "__main__":
    main()
