#!/usr/bin/env python3
"""Deterministically build the alias word list for the gflow MCP server.

Pipeline (no LLM, no network at runtime):
  1. Frequency-ranked English words (wordfreq).
  2. Keep 4-8 letter lowercase alphabetic words.
  3. Keep low-imagery words (Brysbaert et al. 2014 concreteness norms, scale 1-5, 5 = concrete).
  4. WordNet sense filter: must be a noun; no noun sense in a concrete lexical category;
     no verb sense of a visual/physical kind; must be the base form (no plurals/inflections).
  5. Drop blacklisted visual / stylistic / Flow-UI / unsafe vocabulary.
  6. De-duplicate by lemma, keep the most frequent N, then seeded-shuffle.

Usage: python3 scripts/build_wordlist.py [--size 3000] [--max-conc 2.6] [--min-zipf 3.3]
Outputs src/mcp/wordlist.ts (static, committed) and scripts/wordlist_report.txt.
"""
import argparse, csv, hashlib, os, random, sys, urllib.request
from pathlib import Path

from wordfreq import top_n_list, zipf_frequency
from nltk.corpus import wordnet as wn
from nltk.sentiment.vader import SentimentIntensityAnalyzer

sys.path.insert(0, str(Path(__file__).parent))
from wordlist_blacklist import BLACKLIST  # noqa: E402

CONC_URL = "https://raw.githubusercontent.com/ArtsEngine/concreteness/master/Concreteness_ratings_Brysbaert_et_al_BRM.txt"
SEED = "gflow-mcp-aliases-v1"

CONCRETE_NOUN = {
    "noun.animal", "noun.plant", "noun.food", "noun.artifact", "noun.body", "noun.person",
    "noun.location", "noun.substance", "noun.object", "noun.phenomenon", "noun.shape", "noun.feeling",
}
# Sensitive / specialist WordNet topic domains: medical, legal, religious, political, military, sexual.
BAD_DOMAINS = {
    "medicine", "pathology", "psychiatry", "law", "religion", "christianity", "islam", "politics",
    "military", "sexuality", "drug", "biology", "chemistry", "anatomy", "genetics",
}
BAD_SUFFIXES = ("ism", "ist", "ists", "phobia", "itis", "osis", "emia", "cide")
VADER = SentimentIntensityAnalyzer().lexicon  # word -> valence (-4..4)

# Dominant-sense ancestors that make a word a poor alias: actions/events (visual verbs-in-disguise),
# and medical / criminal / violent / sexual concepts.
BAD_ANCESTORS = {
    "event.n.01", "act.n.02", "disease.n.01", "symptom.n.01", "ill_health.n.01", "crime.n.01",
    "violence.n.03", "sexual_activity.n.01", "pain.n.01", "disorder.n.01", "wrongdoing.n.02",
}

VISUAL_VERB = {
    "verb.motion", "verb.contact", "verb.creation", "verb.body", "verb.perception",
    "verb.weather", "verb.consumption", "verb.emotion",
}


def load_concreteness(cache: Path) -> dict[str, float]:
    if not cache.exists():
        cache.parent.mkdir(parents=True, exist_ok=True)
        urllib.request.urlretrieve(CONC_URL, cache)
    out: dict[str, float] = {}
    with open(cache, encoding="utf-8", errors="replace", newline="") as fh:
        for row in csv.DictReader(fh, delimiter="\t"):
            if row["Bigram"] == "0":
                try:
                    out[row["Word"].lower()] = float(row["Conc.M"])
                except ValueError:
                    pass
    return out


def _lemma_count(word: str, pos: str) -> int:
    total = 0
    for syn in wn.synsets(word, pos=pos):
        for lem in syn.lemmas():
            if lem.name().lower() == word:
                total += lem.count()
    return total


def wordnet_ok(word: str) -> bool:
    nouns = wn.synsets(word, pos="n")
    if not nouns:
        return False
    # Must be dominantly a noun: skip function/adverb/adjective words with an obscure noun sense
    # ("over", "then", "much", "while"), which read as ordinary prose rather than as an ID.
    other = sum(_lemma_count(word, p) for p in ("v", "a", "s", "r"))
    if _lemma_count(word, "n") < other or (other and not wn.synsets(word)[0].pos() == "n"):
        return False
    # Dominant (first-listed) sense decides; a stray minor physical sense is tolerated because the
    # concreteness norm already reflects the word's overall dominant meaning.
    if nouns[0].lexname() in CONCRETE_NOUN:
        return False
    ancestors = {x.name() for path in nouns[0].hypernym_paths() for x in path}
    if ancestors & BAD_ANCESTORS:
        return False
    verbs = wn.synsets(word, pos="v")
    if verbs and verbs[0].lexname() in VISUAL_VERB:
        return False
    for syn in nouns:
        if any(d.lemma_names()[0] in BAD_DOMAINS for d in syn.topic_domains()):
            return False
    # emotionally loaded words prime the model's tone; keep aliases affectively flat
    if abs(VADER.get(word, 0.0)) >= 1.0:
        return False
    if word.endswith(BAD_SUFFIXES):
        return False
    # base form only: reject plurals / inflections ("ideas", "wishes")
    base = wn.morphy(word, wn.NOUN)
    return base == word


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--size", type=int, default=2000)
    ap.add_argument("--max-conc", type=float, default=3.6)
    ap.add_argument("--min-zipf", type=float, default=2.3)
    ap.add_argument("--max-zipf", type=float, default=4.8,
                    help="skip everyday words ('idea', 'reason') that blend into prose and make poor IDs")
    ap.add_argument("--cache", default=str(Path.home() / ".cache" / "gflow" / "concreteness.tsv"))
    args = ap.parse_args()

    conc = load_concreteness(Path(args.cache))
    kept, stats = [], {"pool": 0, "shape": 0, "freq": 0, "conc": 0, "wordnet": 0, "blacklist": 0}
    seen_lemmas: set[str] = set()

    for w in top_n_list("en", 120000):
        stats["pool"] += 1
        if not (w.isascii() and w.isalpha() and w.islower() and 4 <= len(w) <= 9):
            continue
        stats["shape"] += 1
        z = zipf_frequency(w, "en")
        if z < args.min_zipf or z > args.max_zipf:
            continue
        if w.endswith(("ism", "ist", "ity", "ness", "tion", "sion", "ment")) and z < 3.4:
            pass  # keep: abstract suffixes are fine at moderate frequency
        stats["freq"] += 1
        c = conc.get(w)
        if c is None or c > args.max_conc:
            continue
        stats["conc"] += 1
        if not wordnet_ok(w):
            continue
        stats["wordnet"] += 1
        if w in BLACKLIST:
            continue
        lemma = wn.morphy(w) or w
        if lemma in seen_lemmas:
            continue
        seen_lemmas.add(lemma)
        stats["blacklist"] += 1
        kept.append((w, z, c))

    kept.sort(key=lambda t: (-t[1], t[0]))
    chosen = [w for w, _, _ in kept[: args.size]]
    rng = random.Random(int(hashlib.sha256(SEED.encode()).hexdigest(), 16))
    shuffled = chosen[:]
    rng.shuffle(shuffled)

    root = Path(__file__).resolve().parent.parent
    ts = root / "src" / "mcp" / "wordlist.ts"
    ts.parent.mkdir(parents=True, exist_ok=True)
    body = ",\n".join(f'  "{w}"' for w in shuffled)
    ts.write_text(
        "// GENERATED by scripts/build_wordlist.py — do not edit by hand.\n"
        f"// {len(shuffled)} low-imagery single-word aliases, seeded shuffle ({SEED}).\n"
        f"export const ALIAS_WORDS: readonly string[] = [\n{body}\n];\n",
        encoding="utf-8",
    )
    report = root / "scripts" / "wordlist_report.txt"
    report.write_text(
        "stages: " + ", ".join(f"{k}={v}" for k, v in stats.items()) + f"\navailable after filters: {len(kept)}\nchosen: {len(chosen)}\n"
        "\nfirst 120 by frequency:\n" + " ".join(w for w, _, _ in kept[:120]) + "\n"
        "\nlast 120 chosen (least frequent):\n" + " ".join(chosen[-120:]) + "\n",
        encoding="utf-8",
    )
    print(report.read_text())


if __name__ == "__main__":
    main()
