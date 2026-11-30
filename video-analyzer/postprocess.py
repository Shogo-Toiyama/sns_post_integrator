"""Clean-up of the Gemma answer, done by the caller (not deployed), so it can change freely.

    merge(result["pieces"]) ->
      summary         the whole-video summary (with guessed names)       -> vector index + keyword match
      scenes          scenes with the (guesses), repeats removed         -> vector index
      scenes_plain    the same without the (guesses)                     -> keyword match / display
      on_screen_text  caption lines in reading order, repeats removed
      on_screen_joined  the caption lines joined into one text           -> vector index
"""
import re

GUESS = re.compile(r"（[^（）]*）|\([^()]*\)")


def plain(sentence: str) -> str:
    """The sentence without the (guess) parts."""
    return re.sub(r"\s{2,}", " ", GUESS.sub("", sentence)).strip()


def _key(sentence: str) -> str:
    return re.sub(r"[\s。、，,.！!？?]", "", plain(sentence))


def merge(pieces: list[dict]) -> dict:
    summaries, scenes, texts = [], [], []
    for piece in sorted(pieces, key=lambda p: p["offset"]):
        data = piece.get("parsed") or {}
        if data.get("summary"):
            summaries.append(data["summary"].strip())
        for sentence in data.get("scenes", []):
            # The model sometimes repeats a scene word for word: keep the first one in a row.
            if not scenes or _key(sentence) != _key(scenes[-1]):
                scenes.append(sentence)
        for line in data.get("on_screen_text", []):
            line = line.strip()
            if line and line not in texts[-3:]:  # a caption can be read again across a piece boundary
                texts.append(line)
    return {
        "summary": "\n".join(summaries),
        "scenes": scenes,
        "scenes_plain": [plain(x) for x in scenes],
        "on_screen_text": texts,
        "on_screen_joined": " ".join(texts),
    }
