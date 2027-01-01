"""Step 3: cluster voices, attach words, NAME the clusters, and score against the
official floor transcript when one exists.

Usage:
  name.py <id> --session 2027 --thr 0.6 [--emb titanet] [--steno work/steno_DATE.txt]
          [--save-lib lib.npz] [--use-lib lib.npz] [--deepgram]
Naming methods:
  a) cues   : "Senator X" at the end of a turn -> next voice is X; "Thank you, Senator X"
              at the start of a turn -> previous voice was X; role phrases -> PRESIDING / SECRETARY / CHAIR / CLERK.
  b) steno  : align our words to the stenographer's text (names in caps) -> every word gets a name.
  c) voiceprint library: compare each voice cluster's average embedding to saved voiceprints. Only
     voiceprints of one voice model can be compared: a library made with another model than this video's
     is not used (result "voice_library" says so), and --save-lib will not add to it. Files from before
     the model was recorded (2026) were all made with the TitaNet model in OLD_MODEL and count as that.
Who is a senator is read from work/senators.json (senators.py), for the video's own session (--session). No
session (a video with no stated date) or no usable list: no senator is named, and the result says "senators": 0.
Two senators with one last name ("Senator Murray" in 2027) get a name only when the first name is said too,
or the voice is in the library as one of the two; otherwise it stays empty. A voiceprint of someone who is not a senator of that session names nobody.
An "[unclear]" marker is nobody's speech. Between two words of one voice, and close to one of them, a short
one stays in the text there; any other is a turn of its own with no voice and no name.
"""
import argparse, collections, difflib, hashlib, json, os, re, sys, unicodedata
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import folders
import senators
folders.require()
import numpy as np
from scipy.cluster.hierarchy import linkage, fcluster
H = folders.diarize_home()
ap = argparse.ArgumentParser()
ap.add_argument("id"); ap.add_argument("--thr", type=float, default=0.6); ap.add_argument("--emb", default="titanet")
ap.add_argument("--session", type=int)
ap.add_argument("--steno"); ap.add_argument("--save-lib"); ap.add_argument("--use-lib"); ap.add_argument("--deepgram", action="store_true")
ap.add_argument("--lib-thr", type=float, default=0.55); ap.add_argument("--quiet", action="store_true")
A = ap.parse_args()
if A.save_lib and not A.session: sys.exit("--save-lib needs --session: the names in a library are of one session")

OLD_MODEL = "d51abcf31717ef28162f26acb9d44dd4127c3d44c9b8624f699f3425daca8e77"     # nemo_en_titanet_large.onnx
def load_lib(path):
    """(name -> [voiceprint, count], the voice model it was made with, the session its names are from)."""
    lib = dict(np.load(path, allow_pickle=True)); model = lib.pop("_model", None); session = lib.pop("_session", None)
    return lib, OLD_MODEL if model is None else str(model), 2025 if session is None else int(session)

asr_bytes = open(f"{H}/out/{A.id}.asr.json", "rb").read(); asr = json.loads(asr_bytes); W = asr["words"]
seg = json.load(open(f"{H}/out/{A.id}.{A.emb}.seg.json")); V = np.load(f"{H}/out/{A.id}.{A.emb}.emb.npy")
wins = seg["windows"]
if seg.get("npy_sha256") not in (None, hashlib.sha256(open(f"{H}/out/{A.id}.{A.emb}.emb.npy", "rb").read()).hexdigest()):
    sys.exit(f"{A.id}: the voiceprint file is not the one its .seg.json was written with; make both again")
MODEL = seg.get("model_sha256") or (OLD_MODEL if A.emb.startswith("titanet") else f"not recorded ({A.emb})")
everyone = senators.load()
members = [m for m in everyone if m["session"] == A.session]

# ---------- 1. cluster the voice windows ----------
# linkage needs two; a file of nothing but markers has none
lab = fcluster(linkage(V, method="average", metric="cosine"), t=A.thr, criterion="distance") - 1 if len(V) > 1 else np.zeros(len(V), dtype=int)
starts = np.array([w[0] for w in wins]); ends = np.array([w[1] for w in wins])
# absorb: voices with < ABSORB seconds of windows join the nearest voice with >= 30 s
ABS = float(os.environ.get("ABSORB", 10))
if ABS:
    wd = np.array([w[1] - w[0] for w in wins]); tot = collections.Counter()
    for j, c in enumerate(lab): tot[c] += wd[j]
    big = [c for c in tot if tot[c] >= 30]
    C = {c: V[lab == c].mean(0) for c in tot}
    for c in tot:
        if tot[c] < ABS and big:
            sims = [(float(C[c] @ C[b]) / np.linalg.norm(C[c]) / np.linalg.norm(C[b]), b) for b in big]
            sm, b = max(sims)
            if sm > float(os.environ.get("ABSORB_SIM", 0.3)): lab[lab == c] = b

def win_at(t):
    i = np.searchsorted(starts, t, side="right") - 1
    if i >= 0 and ends[i] >= t: return i
    # nearest window within 1.5 s
    c = [j for j in (i, i + 1) if 0 <= j < len(wins)]
    d = [(min(abs(starts[j] - t), abs(ends[j] - t)), j) for j in c]
    d = [x for x in d if x[0] <= 1.5]
    return min(d)[1] if d else None

for w in W:
    j = None if w.get("gap") else win_at((w["s"] + w["e"]) / 2); w["c"] = int(lab[j]) if j is not None else -1
    w["d"] = min(max(w["e"] - w["s"], 0.05), 2.0)
holes = []      # markers that are nobody's
for i, w in enumerate(W):
    if not w.get("gap"): continue
    a = next((x for x in reversed(W[:i]) if not x.get("gap")), None); b = next((x for x in W[i+1:] if not x.get("gap")), None)
    # 3 s: the pause that starts a new turn. A marker with one on each side would be a turn of its own.
    if a and b and a["c"] == b["c"] >= 0 and w["e"] - w["s"] < 3 and min(w["s"] - a["e"], b["s"] - w["e"]) < 3: w["c"] = a["c"]
    else: holes.append(w)

# ---------- 2. turns ----------
turns = []
for w in W:
    if w["c"] < 0: continue
    if turns and turns[-1]["c"] == w["c"] and w["s"] - turns[-1]["e"] < 3: turns[-1]["w"].append(w); turns[-1]["e"] = w["e"]
    else: turns.append({"c": w["c"], "s": w["s"], "e": w["e"], "w": [w]})
for t in turns: t["text"] = " ".join(x["w"] for x in t["w"])

# ---------- name matching ----------
def norm(s): return re.sub(r"[^a-z0-9]", "", unicodedata.normalize("NFKD", s).lower())      # Sepúlveda -> sepulveda
def surname(m): return re.sub(r" [A-Z]$", "", m["short"])       # "RYAN C" -> "RYAN"
def first(m): return norm(m["full"].split()[0])
LAST = collections.defaultdict(list)                            # last name -> everyone who has it
for m in members: LAST[norm(surname(m))].append(m)
PART = collections.defaultdict(set)                             # Fitzpatrick, Spanton, Cousins; never another senator's whole name
for m in members:
    for p in re.split(r"[- ]", surname(m)):
        if len(p) >= 5 and norm(p) not in LAST: PART[norm(p)].add(m["short"])
def have_name(tok):
    """Everyone this can be the last name of. Under four letters nothing is guessed: "and" is not Rand, "many" not May."""
    t = norm(tok)
    if t in LAST or len(t) < 4: return LAST.get(t, [])
    m = difflib.get_close_matches(t, [k for k in LAST if len(k) >= 4], n=1, cutoff=0.82)
    return LAST[m[0]] if m else []
def one(ms):
    """The short name; "?MURRAY" for two senators of one last name (decide() may find out which)."""
    return ms[0]["short"] if len(ms) == 1 else "?" + surname(ms[0]) if ms else None
def match_name(tok): return one(have_name(tok)) if len(norm(tok)) >= 3 else None
def match_full(given, tok):
    """The one senator with this first name (or its short form: Chris, never a longer one: Deandre is not Dean) and last name."""
    g = norm(given)
    return one([m for m in have_name(tok) if len(g) >= 3 and first(m).startswith(g)])
def names_after_senator(ws):
    out = []
    for i, w in enumerate(ws[:-1]):
        # a name comes right after: not "Senator. And", "Senator, may I", "the senator may proceed"
        if norm(w["w"]) in ("senator", "senators", "sen") and not (w["w"].strip()[-1] in ",.?!;:" and norm(w["w"]) != "sen") \
                and not (len(ws[i+1]["w"]) < 5 and ws[i+1]["w"].strip().islower()):
            # hyphenated names come out as one or two tokens
            nxt = ws[i+2]["w"] if i + 2 < len(ws) else ""
            # the full name before the next word alone: "Senator Zellnor Myrie" is not Senator Zellner
            n = (match_name(ws[i+1]["w"] + nxt) or match_full(ws[i+1]["w"], nxt) if nxt else None) or match_name(ws[i+1]["w"])
            if not n and ws[i+1]["w"].strip(".,?! ") == "He": n = one(LAST.get("he", []))
            if not n:   # garbled first half of a hyphenated name: "Kenton Harry Fitzpatrick"
                for x in ws[i+2:i+4]:
                    if len(PART.get(norm(x["w"]), ())) == 1: n = next(iter(PART[norm(x["w"])])); break
            if n: out.append((i, n))
    return out

ROLE = {
  "PRESIDING": ["will come to order", "secretary will read", "read the last section", "call the roll", "announce the results",
                "the bill is passed", "without objection", "why do you rise", "the senator yields", "so ordered", "the resolution is adopted",
                "there is a substitution", "the senate will stand", "stands adjourned", "senator to explain"],
  "SECRETARY": ["last section", "this act shall take effect", "calendar number", "in relation to", "an act to amend", "ayes", "nays",
                "senate print", "assembly bill", "substituted"],
  "CHAIR": ["committee will come to order", "we have a quorum", "move to report", "motion to report", "the bill is reported",
            "reported to", "next bill", "any questions"],
}
def role_votes(text):
    t = text.lower(); return {r: sum(t.count(p) for p in ps) for r, ps in ROLE.items()}

# ---------- 3a. cue naming ----------
votes = collections.defaultdict(collections.Counter)
dur = collections.Counter()
for t in turns: dur[t["c"]] += t["e"] - t["s"]
for k, t in enumerate(turns):
    found = names_after_senator(t["w"])
    rollcall = len(found) >= 3
    n_words = len(t["w"])
    last_call = max([i for i, _ in found if i >= n_words - 10], default=None)   # only the last name called
    for i, n in found:
        if rollcall: continue
        if i == last_call and k + 1 < len(turns):            # call-on cue at end of turn
            nx = turns[k+1]
            if nx["c"] != t["c"] and nx["e"] - nx["s"] > 3: votes[nx["c"]][n] += 1
        if i <= 8 and k > 0:                                     # "thank you, Senator X" at start
            head = " ".join(norm(x["w"]) for x in t["w"][:i])
            pv = turns[k-1]
            if "thank" in head and pv["c"] != t["c"] and pv["e"] - pv["s"] > 3: votes[pv["c"]][n] += 1
    for r, v in role_votes(t["text"]).items():
        if v: votes[t["c"]]["~" + r] += v * 0.25
    if rollcall: votes[t["c"]]["~CLERK"] += 1

# --- cues for people who are not senators (witnesses, nominees) and for self-introductions ---
INTRO = [r"next on the list is(?: judge| justice)?", r"(?:go|move) to(?: judge| justice)", r"(?:proceed|go|start|begin|continue)(?: now)? with(?: judge| justice| mr\.?| ms\.?| mrs\.?| dr\.?| commissioner)?",
         r"next(?: up)?(?: we have| is| will be)?(?: judge| justice| mr\.?| ms\.?| dr\.?)?", r"(?:please )?welcome(?: judge| justice)?",
         r"call(?: up| on)?(?: judge| justice)?"]
SELF = r"(?:my name is|i am|i'm)(?: judge| justice| state senator| senator| assemblymember| commissioner)?"
def grab_name(text_after):
    toks = []
    for x in text_after.split()[:4]:
        c = re.sub(r"[^A-Za-z'\-]", "", x)
        if c and c[0].isupper() and c.lower() not in ("i", "the", "and", "thank", "good", "senator", "judge", "chair", "mr", "ms", "of"):
            toks.append(c)
            if x[-1:] in ",.?!": break
        else: break
    return " ".join(toks) if toks else None
def guest_key(name):
    """A senator's short name ("?MURRAY": one of two), "GUEST ..." for anyone else."""
    p = name.split()
    if len(p) == 1: m = one(LAST.get(norm(p[0]), []))         # "I'm Randy" is not Rand
    else:
        g, like = norm(p[0]), have_name(p[-1])      # misheard, "Kristi" for Kristen, "Leah" for Lea; but Deanna is not Dean,
        like = [x for x in like if len(like) == 1 and difflib.SequenceMatcher(None, g, first(x)).ratio() > 0.7      # nor guessed between two
                and not (g.startswith(first(x)) and len(g) - len(first(x)) > 1)]
        m = match_full(p[0], p[-1]) or match_full(p[0], "".join(p[1:])) or one(like)
    return m or "GUEST " + " ".join(p[:2])    # "Danielle Eady Alin" and "Danielle Eady" vote together
for k, t in enumerate(turns):
    txt = t["text"]
    for m in re.finditer(SELF, txt, flags=re.I):
        nm = grab_name(txt[m.end():])
        if nm and len(nm) > 3: votes[t["c"]][guest_key(nm)] += 2
    if k + 1 < len(turns):
        tail = " ".join(txt.split()[-14:])
        hits = [m for p in INTRO for m in re.finditer(p, tail, flags=re.I)]
        if hits:
            m = max(hits, key=lambda m: m.end()); nm = grab_name(tail[m.end():])
            nx = turns[k+1]
            if nm and len(nm.split()) >= 2 and nx["c"] != t["c"] and nx["e"] - nx["s"] > 3: votes[nx["c"]][guest_key(nm)] += 1

def decide(vc, min_votes=int(os.environ.get("MINV", 1)), share=0.6):
    people = {k: v for k, v in vc.items() if not k.startswith("~")}
    for k in [k for k in people if k.startswith("?")]:       # "Senator Murray", and once "Senator Dean Murray"
        full = [m["short"] for m in LAST[norm(k)] if m["short"] in people]
        if len(full) == 1: people[full[0]] += people.pop(k)
    roles = {k: v for k, v in vc.items() if k.startswith("~")}
    if roles and max(roles.values()) >= 3 and max(roles.values()) > 2 * sum(people.values()):
        return max(roles.items(), key=lambda x: x[1])[0][1:]
    if people:
        top, tv = max(people.items(), key=lambda x: x[1])
        if tv >= min_votes and tv / sum(people.values()) >= share: return top
    if roles:
        top, tv = max(roles.items(), key=lambda x: x[1])
        if tv >= 2: return top[1:]
    return None
cue_name = {c: decide(votes[c]) for c in dur}
# tie-break: for undecided voices, drop names that a decided voice already holds
taken = {n for n in cue_name.values() if n and not n.startswith("?")}
for c in dur:
    if cue_name.get(c) is None and votes[c]:
        vc = collections.Counter({n: v for n, v in votes[c].items() if n not in taken})
        cue_name[c] = decide(vc)

# "?MURRAY" is a clue, never a name: only a voice in the library can still settle it, and only for someone this voice was called
cue_name = {c: None if n and n.startswith("?") else n for c, n in cue_name.items()}
unclear = {c: {m["short"] for n in votes[c] if n[0] == "?" for m in LAST[norm(n)]} | set(votes[c]) for c in dur if any(n[0] == "?" for n in votes[c])}

# ---------- 3b. steno alignment (truth for floor sessions) ----------
def parse_steno(path):
    toks = []; cur = None
    for line in open(path).read().splitlines():
        if re.fullmatch(r"\s*\d+\s*", line) or not line.strip(): continue
        line = re.sub(r"^\s*\d{1,2}\s", "", line)
        m = re.match(r"\s*([A-Z][A-Z.'\- ]{2,60}?):\s+(.*)", line)
        if m: cur = m.group(1).strip(); line = m.group(2)
        line = re.sub(r"\([^)]*\)?", " ", line)
        for x in line.split():
            n = norm(x)
            if n: toks.append((n, cur))
    return toks
def person(label):
    if not label: return None
    for p in ("ACTING PRESIDENT ", "SENATOR ", "PRESIDENT "):
        if label.startswith(p): return label[len(p):].split()[0] if p != "SENATOR " else label[len(p):]
    return {"THE SECRETARY": "SECRETARY", "THE PRESIDENT": "PRESIDENT"}.get(label, label)

truth = None
if A.steno:
    st = parse_steno(f"{H}/{A.steno}")
    a = [norm(w["w"]) for w in W]; b = [x[0] for x in st]
    sm = difflib.SequenceMatcher(None, a, b, autojunk=False)
    lab_w = [None] * len(W); matched = 0
    for blk in sm.get_matching_blocks():
        if blk.size < 2: continue
        for o in range(blk.size): lab_w[blk.a + o] = st[blk.b + o][1]; matched += 1
    # fill gaps whose two neighbors agree
    last = None; gap = []
    for i, l in enumerate(lab_w):
        if l is None: gap.append(i); continue
        if gap and last is not None and lab_w[last] == l:
            for g in gap: lab_w[g] = l
        gap = []; last = i
    for w, l in zip(W, lab_w): w["raw"] = l; w["t"] = person(l)
    truth = [w for w in W if w.get("t")]

def report_partition(name, key):
    """purity / coverage of a speaker partition vs steno truth (word-duration weighted)."""
    cl = collections.defaultdict(collections.Counter); tr = collections.defaultdict(collections.Counter)
    for w in truth:
        k = key(w)
        if k is None: continue
        cl[k][w["t"]] += w["d"]; tr[w["t"]][k] += w["d"]
    tot = sum(sum(c.values()) for c in cl.values())
    pur = sum(max(c.values()) for c in cl.values()) / tot
    cov = sum(max(c.values()) for c in tr.values()) / tot
    big = sum(1 for c in cl.values() if sum(c.values()) > 15)
    return {"system": name, "clusters": len(cl), "clusters_over_15s": big, "purity": round(pur, 3), "coverage": round(cov, 3)}

res = {"id": A.id, "session": A.session, "senators": len(members), "thr": A.thr, "emb": A.emb, "audio_min": seg["audio_min"], "asr_seconds": asr["asr_seconds"],
       "diar_seconds": seg["total_seconds"], "clusters": int(lab.max() + 1) if len(lab) else 0,
       "clusters_over_15s_speech": sum(1 for c, d in dur.items() if d > 15), "sherpa_builtin_speakers": seg["sherpa_speakers"]}

def score_names(pred):
    """pred: cluster->name. correct if same person, or PRESIDING vs an ACTING PRESIDENT line, SECRETARY vs THE SECRETARY."""
    tot = named = ok = 0.0
    for w in truth:
        tot += w["d"]; p = pred.get(w["c"])
        if not p: continue
        named += w["d"]
        raw = w["raw"] or ""
        if p == w["t"] or (p == "PRESIDING" and ("PRESIDENT" in raw)) or (p in ("RYAN C", "RYAN S") and w["t"].startswith("RYAN")):
            ok += w["d"]
    return {"named_share": round(named / tot, 3), "correct_of_named": round(ok / named, 3) if named else None, "correct_share": round(ok / tot, 3)}

if truth:
    res["steno_words_matched_share"] = round(sum(1 for w in W if w.get("raw")) / len(W), 3)
    tdur = collections.Counter()
    for w in truth: tdur[w["t"]] += w["d"]
    res["truth_speakers"] = len(tdur); res["truth_speakers_over_15s"] = sum(1 for v in tdur.values() if v > 15)
    res["local_partition"] = report_partition("local", lambda w: w["c"] if w["c"] >= 0 else None)
    res["cue_naming"] = score_names(cue_name)
    # oracle: best possible naming of these clusters (upper bound for any naming method)
    oracle = {}
    agg = collections.defaultdict(collections.Counter)
    for w in truth: agg[w["c"]][w["t"]] += w["d"]
    for c, cc in agg.items(): oracle[c] = cc.most_common(1)[0][0]
    res["oracle_naming_upper_bound"] = score_names(oracle)
    if A.deepgram:
        p = os.path.join(folders.audio_root(), "transcripts", f"{A.id}.json")
        if os.path.exists(p):
            U = json.load(open(p))["results"]["utterances"]; us = np.array([u["start"] for u in U])
            def dg(w):
                m = (w["s"] + w["e"]) / 2; i = np.searchsorted(us, m, side="right") - 1
                return U[i]["speaker"] if i >= 0 and U[i]["end"] + 0.5 >= m else None
            res["deepgram_partition"] = report_partition("deepgram", dg)
            res["deepgram_speakers"] = len({u["speaker"] for u in U})
        else: res["deepgram_partition"] = "no Deepgram file yet"

# ---------- 3c. voiceprint library ----------
cent = {}
for c in set(lab.tolist()):
    idx = np.where(lab == c)[0]; v = V[idx].mean(0); cent[c] = v / np.linalg.norm(v)
if A.save_lib and os.path.exists(A.save_lib) and load_lib(A.save_lib)[1:] != (MODEL, A.session):
    sys.exit(f"{A.save_lib} holds voiceprints of another voice model or session; save these to a new file")
if A.save_lib and not truth:
    # no official transcript: learn voiceprints from cue-named senators (not guests or roles)
    old = load_lib(A.save_lib)[0] if os.path.exists(A.save_lib) else {}
    saved = {}
    for c, nm in cue_name.items():
        if not nm or nm.startswith("GUEST") or nm in ROLE or nm in ("CLERK", "PRESIDING", "SECRETARY", "CHAIR"): continue
        js = np.where(lab == c)[0]
        if len(js) < 5: continue
        v = V[js].sum(0); n = len(js)
        if nm in old: v = v + old[nm][0] * old[nm][1]; n += int(old[nm][1])
        old[nm] = np.array([v / n, n], dtype=object); saved[nm] = len(js)
    np.savez(A.save_lib, _model=np.array(MODEL), _session=np.array(A.session), **old); res["library_saved_from_cues"] = saved
if A.save_lib and truth:
    # windows whose words are >=80% one truth person -> that person's voiceprint
    per = collections.defaultdict(list)
    for j, (s, e, _) in enumerate(wins):
        ws = [w for w in truth if s <= (w["s"] + w["e"]) / 2 <= e]
        if len(ws) < 4: continue
        top, n = collections.Counter(w["t"] for w in ws).most_common(1)[0]
        if n / len(ws) >= 0.8: per[top].append(j)
    old = load_lib(A.save_lib)[0] if os.path.exists(A.save_lib) else {}
    for k, js in per.items():
        v = V[js].sum(0); n = len(js)
        if k in old: v = v + old[k][0] * old[k][1]; n += int(old[k][1])
        old[k] = np.array([v / n, n], dtype=object)
    np.savez(A.save_lib, _model=np.array(MODEL), _session=np.array(A.session), **old)
    res["library_saved"] = {k: len(v) for k, v in per.items()}
if A.use_lib:
    L, lib_model, lib_session = load_lib(A.use_lib); keys = list(L)
    def who(key):
        """Whose voiceprint this is, by this session's name for them; None for one who is not a senator now,
        or a last name two senators had. Those stay in the comparison: a voice most like theirs is nobody's."""
        if key in ROLE: return key
        then = [m for m in everyone if m["session"] == lib_session and key in (m["short"], surname(m))]
        return next((m["short"] for m in members if m["id"] == then[0]["id"]), None) if len({m["id"] for m in then}) == 1 else None
    lib_name = {}
    if lib_model != MODEL: res["voice_library"] = "not used: made with another voice model"
    elif keys:
        M = np.stack([L[k][0] / np.linalg.norm(L[k][0]) for k in keys]).astype(np.float32)
        for c, v in cent.items():
            sims = M @ v; o = np.argsort(-sims); second = sims[o[1]] if len(o) > 1 else -1.0
            if sims[o[0]] >= A.lib_thr and sims[o[0]] - second >= 0.05:
                n = who(keys[o[0]])
                if n and n in unclear.get(c, {n}): lib_name[c] = n
    if truth: res["voiceprint_naming"] = score_names(lib_name)
    # combined: cue name if any, else voiceprint
    comb = {c: cue_name.get(c) or lib_name.get(c) for c in dur}
    if truth: res["cue_plus_voiceprint"] = score_names(comb)
    res["voiceprint_names"] = {str(c): lib_name.get(c) for c, d in dur.items() if d > 15}

# ---------- output ----------
named_turns = []
for t in turns:
    nm = cue_name.get(t["c"]); src = "cue" if nm else None
    if A.use_lib and not nm:
        nm = lib_name.get(t["c"]); src = "voiceprint" if nm else None
    # GUEST names are heard, not checked: verify_guests.py checks them against official lists
    named_turns.append({"s": round(t["s"], 1), "e": round(t["e"], 1), "voice": t["c"], "name": nm, "name_source": src, "text": t["text"]})
named_turns += [{"s": round(w["s"], 1), "e": round(w["e"], 1), "voice": None, "name": None, "name_source": None, "text": w["w"]} for w in holes]
named_turns.sort(key=lambda t: t["s"])
json.dump({"result": res, "asr_sha256": hashlib.sha256(asr_bytes).hexdigest(), "turns": named_turns}, open(f"{H}/out/{A.id}.named.thr{A.thr}.json", "w"), indent=0)
res["cue_names_big_clusters"] = {str(c): [cue_name.get(c), round(d)] for c, d in sorted(dur.items(), key=lambda x: -x[1]) if d > 15}
print(json.dumps(res, indent=1 if not A.quiet else None))
if os.environ.get("DEBUG"):
    agg = collections.defaultdict(collections.Counter)
    for w in (truth or []): agg[w["c"]][w["t"]] += w["d"]
    for c, d in sorted(dur.items(), key=lambda x: -x[1]):
        if d < 15: continue
        print(c, round(d), "cue=", cue_name.get(c), "votes=", dict(votes[c].most_common(4)), "truth=", [(k, round(v)) for k, v in agg[c].most_common(3)])
