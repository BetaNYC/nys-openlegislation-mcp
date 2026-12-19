#!/bin/zsh
# Office-mac: download 2025 Senate audio with the BetaNYC YouTube cookie file, paced per
# platform/runbooks/youtube-channel-archive.md (random 5-10 min between videos), then copy
# each file to home-hearth ~/senate-audio/2025/ and mark it done there.
set -u
cd ~/senate-audio-office/2025
CK=~/.config/betanyc/youtube-cookies.txt
blocks=0
for url in $(cat urls.txt); do
  id=${url##*=}
  grep -q " $id\$" done.txt 2>/dev/null && continue
  ssh home-hearth "grep -q ' $id\$' ~/senate-audio/2025/done.txt 2>/dev/null" && { echo "youtube $id" >> done.txt; continue; }
  echo "$(date +%F\ %T) get $id"
  /opt/homebrew/bin/yt-dlp --cookies $CK \
    -f "bestaudio[ext=m4a]/bestaudio" --download-archive done.txt --no-overwrites \
    -o "%(id)s.%(ext)s" --write-info-json "$url" > last.log 2>&1
  if grep -q "not a bot" last.log; then
    blocks=$((blocks+1)); echo "$(date +%F\ %T) bot check ($blocks); waiting 1h"; sleep 3600
    [[ $blocks -ge 3 ]] && { echo "$(date +%F\ %T) stopping after 3 bot checks"; exit 1; }
    continue
  fi
  if grep -q " $id\$" done.txt; then
    blocks=0
    scp -q $id.m4a $id.info.json home-hearth:senate-audio/2025/ && \
      ssh home-hearth "echo 'youtube $id' >> ~/senate-audio/2025/done.txt" && echo "$(date +%F\ %T) ok $id -> home-hearth"
  else
    echo "$(date +%F\ %T) error $id: $(grep ERROR last.log | head -1 | cut -c1-200)"
  fi
  g=$((300 + RANDOM % 301)); echo "$(date +%F\ %T) sleep ${g}s"; sleep $g
done
echo "$(date +%F\ %T) office 2025 done"
