"""Modal deployment for the video-analysis trial (Whisper + Gemma 4 12B).

Deploy:   modal deploy deploy.py
Endpoints (both POST a video file, protected by a bearer token):
  - Whisper: transcript with timestamps          (T4, same setup as leFture)
  - Gemma:   summary + scene descriptions        (L40S, bf16 by default)

The trial client is separate: see trial.py.

Settings you may want to change (environment variables read at deploy time):
  GEMMA_MODEL   default google/gemma-4-12B-it           (bf16, about 24 GB of weights)
  GEMMA_GPU     default L40S
  The 4-bit build (google/gemma-4-12B-it-qat-w4a16-ct) on an A10 loads (8.3 GB) but ran out of
  memory during generation with Transformers, so it is not the default.
"""
import asyncio
import json
import math
import os

import modal
from fastapi import File, Form, HTTPException, Request, UploadFile

APP_NAME = "sns-video-trial"
GEMMA_MODEL = os.environ.get("GEMMA_MODEL", "google/gemma-4-12B-it")
GEMMA_GPU = os.environ.get("GEMMA_GPU", "L40S")
WHISPER_MODEL = "deepdml/faster-whisper-large-v3-turbo-ct2"
SCALEDOWN_SECONDS = 2  # shut down quickly so idle time costs nothing
# Requests sent at the same time start separate containers (GPUs), up to this many each.
# Modal Starter allows 10 GPUs at once in total.
MAX_CONTAINERS = int(os.environ.get("MAX_CONTAINERS", "10"))
CLIP_SECONDS = 30      # Gemma 4 reads video as 1 frame per second (max 60 s); 30 s pieces keep an A10 within memory
FRAME_HEIGHT = 320     # frames are shrunk so the vision part stays small

app = modal.App(APP_NAME)

# Bearer token for the endpoints. Create once with:
#   modal secret create sns-video-trial-token TRIAL_TOKEN=<random string>
token_secret = modal.Secret.from_name("sns-video-trial-token")


def check_token(request: Request) -> None:
    import hmac

    expected = os.environ["TRIAL_TOKEN"]
    given = request.headers.get("authorization", "").removeprefix("Bearer ").strip()
    if not hmac.compare_digest(given, expected):
        raise HTTPException(status_code=401, detail="invalid token")


def probe(path: str) -> dict:
    """Duration and whether the file has audio / video streams."""
    import subprocess

    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type",
         "-of", "json", path],
        capture_output=True, text=True, check=True,
    )
    data = json.loads(out.stdout)
    kinds = {s.get("codec_type") for s in data.get("streams", [])}
    return {
        "duration": float(data.get("format", {}).get("duration") or 0),
        "has_audio": "audio" in kinds,
        "has_video": "video" in kinds,
    }


# ==========================================
# Whisper (same recipe as leFture's whisper_deploy_api.py, which is known to work)
# ==========================================
whisper_image = (
    modal.Image.from_registry("nvidia/cuda:12.2.2-cudnn8-runtime-ubuntu22.04", add_python="3.11")
    .apt_install("ffmpeg")
    .pip_install("faster-whisper", "fastapi[standard]", "python-multipart")
    .run_commands(
        f"python -c 'from faster_whisper import WhisperModel; WhisperModel(\"{WHISPER_MODEL}\")'"
    )
    .env({"PYTHONUNBUFFERED": "1"})
)


@app.cls(
    image=whisper_image,
    gpu="T4",
    secrets=[token_secret],
    scaledown_window=SCALEDOWN_SECONDS,
    enable_memory_snapshot=True,
    experimental_options={"enable_gpu_snapshot": True},
    timeout=600,
    max_containers=MAX_CONTAINERS,
)
class Whisper:
    @modal.enter(snap=True)
    def load_model(self):
        from faster_whisper import WhisperModel

        self.model = WhisperModel(WHISPER_MODEL, device="cuda", compute_type="float16")

    def _clip(self, path: str, offset: float, seconds: float = 30.0):
        import subprocess
        import tempfile

        from faster_whisper.audio import decode_audio

        with tempfile.NamedTemporaryFile(suffix=".wav") as tmp:
            subprocess.run(
                ["ffmpeg", "-y", "-ss", str(max(0.0, offset)), "-t", str(seconds), "-i", path,
                 "-vn", "-ar", "16000", "-ac", "1", "-f", "wav", tmp.name],
                capture_output=True, check=True,
            )
            return decode_audio(tmp.name)

    def _detect_language(self, path: str, duration: float, hint: str | None) -> tuple[str, float]:
        """Sample a few places in the audio and pick the language with the best total score."""
        sums: dict[str, float] = {}
        counts: dict[str, int] = {}
        points = (0.30,) if hint else (0.10, 0.30, 0.50, 0.70, 0.90)
        for pct in points:
            # Short clips: a 30 s window from the start is all there is.
            offset = 0.0 if duration <= 30 else duration * pct
            lang, prob, _ = self.model.detect_language(audio=self._clip(path, offset))
            if hint and lang == hint and prob >= 0.5:
                return lang, prob
            sums[lang] = sums.get(lang, 0.0) + prob
            counts[lang] = counts.get(lang, 0) + 1
        best = max(sums, key=sums.get)
        return best, sums[best] / counts[best]

    @modal.fastapi_endpoint(method="POST")
    async def transcribe(self, request: Request, file: UploadFile = File(...), language: str | None = Form(None)):
        import tempfile
        import time

        check_token(request)
        start = time.time()
        data = await file.read()
        try:
            with tempfile.NamedTemporaryFile(suffix=".mp4") as tmp:
                tmp.write(data)
                tmp.flush()
                info = probe(tmp.name)
                if not info["has_audio"]:
                    return {"filename": file.filename, "has_audio": False, "duration": info["duration"],
                            "language": None, "segments": [], "processing_time_seconds": round(time.time() - start, 2)}
                lang, prob = self._detect_language(tmp.name, info["duration"], language or None)
                segments, _ = self.model.transcribe(
                    tmp.name, beam_size=5, language=lang, condition_on_previous_text=False, vad_filter=True,
                )
                # The generator reads the file lazily: consume it before the temp file is removed.
                out = [
                    {"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip(),
                     "confidence": round(math.exp(s.avg_logprob), 4)}
                    for s in segments
                ]
        except asyncio.CancelledError:
            print(f"cancelled after {time.time() - start:.1f}s: {file.filename}")
            raise
        return {
            "filename": file.filename,
            "has_audio": True,
            "duration": info["duration"],
            "language": lang,
            "language_probability": round(prob, 4),
            "segments": out,
            "scene_seconds": scene_seconds,
            "processing_time_seconds": round(time.time() - start, 2),
        }


# ==========================================
# Gemma 4 12B (video understanding)
# ==========================================
gemma_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg")
    .pip_install(
        "torch", "torchvision", "torchcodec", "accelerate", "av", "opencv-python-headless", "compressed-tensors",
        "huggingface_hub", "fastapi[standard]", "python-multipart",
    )
    .pip_install("transformers>=5.10.1")
    .env({"PYTHONUNBUFFERED": "1", "GEMMA_MODEL": GEMMA_MODEL, "PYTORCH_CUDA_ALLOC_CONF": "expandable_segments:True"})
    .run_commands(f"python -c \"from huggingface_hub import snapshot_download; snapshot_download('{GEMMA_MODEL}')\"")
)

PROMPT = """この動画を分析して、次のJSONだけを出力してください（前後に説明文やコードブロックは付けない）。
{
  "summary": "動画全体の要約（日本語、2〜3文）",
  "topics": ["主なトピックやテーマ（日本語、最大5個）"],
  "on_screen_text": ["画面に映る文字（読めるもの）"],
  "scenes": [
    {"start": 0, "end": __N__, "description": "この区間で映っていること・起きていること（日本語、1文）"}
  ]
}
scenes は動画の最初から最後まで、約__N__秒ごとの区間で書いてください。start と end は動画内の秒数です。"""


@app.cls(
    image=gemma_image,
    gpu=GEMMA_GPU,
    secrets=[token_secret],
    scaledown_window=SCALEDOWN_SECONDS,
    timeout=900,
    max_containers=MAX_CONTAINERS,
)
class Gemma:
    @modal.enter()
    def load_model(self):
        import time

        import torch
        from transformers import AutoModelForMultimodalLM, AutoProcessor

        start = time.time()
        self.processor = AutoProcessor.from_pretrained(GEMMA_MODEL)
        self.model = AutoModelForMultimodalLM.from_pretrained(GEMMA_MODEL, dtype="auto", device_map="auto")
        self.load_seconds = round(time.time() - start, 1)
        self.torch = torch
        print(f"model loaded in {self.load_seconds}s, {torch.cuda.memory_allocated() / 1e9:.1f} GB on GPU")

    def _prepare_clip(self, src: str, dst: str, start: float, seconds: float) -> None:
        """1 frame per second, small, silent: this fixes how many frames the model gets."""
        import subprocess

        subprocess.run(
            ["ffmpeg", "-y", "-ss", str(start), "-t", str(seconds), "-i", src,
             "-vf", f"fps=1,scale=-2:'min({FRAME_HEIGHT},ih)'", "-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", dst],
            capture_output=True, check=True,
        )

    @staticmethod
    def _count_frames(path: str) -> int:
        import subprocess

        out = subprocess.run(
            ["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0",
             "-show_entries", "stream=nb_read_frames", "-of", "default=noprint_wrappers=1:nokey=1", path],
            capture_output=True, text=True, check=True,
        )
        return max(1, int(out.stdout.strip() or 1))

    def _run(self, clip_path: str, prompt: str, max_new_tokens: int) -> dict:
        import time

        messages = [{"role": "user", "content": [
            {"type": "video", "video": clip_path},
            {"type": "text", "text": prompt},
        ]}]
        inputs = self.processor.apply_chat_template(
            messages, tokenize=True, return_dict=True, return_tensors="pt", add_generation_prompt=True,
            # The clip is already 1 frame per second: hand the model every frame it has (max 60).
            num_frames=min(60, self._count_frames(clip_path)),
        ).to(self.model.device)
        input_tokens = int(inputs["input_ids"].shape[-1])
        start = time.time()
        with self.torch.inference_mode():
            output = self.model.generate(**inputs, max_new_tokens=max_new_tokens, do_sample=False)
        seconds = time.time() - start
        generated = output[0][input_tokens:]
        text = self.processor.decode(generated, skip_special_tokens=True).strip()
        return {"text": text, "input_tokens": input_tokens, "output_tokens": int(generated.shape[-1]),
                "generate_seconds": round(seconds, 2)}

    @staticmethod
    def _parse(text: str):
        cleaned = text.strip()
        if cleaned.startswith("```"):
            cleaned = cleaned.strip("`").removeprefix("json").strip()
        try:
            return json.loads(cleaned)
        except ValueError:
            # Output cut off at the token limit: keep the scenes that were completed.
            cut = cleaned.rfind("},")
            if cut > 0:
                try:
                    repaired = json.loads(cleaned[:cut + 1] + "]}")
                    repaired["truncated"] = True
                    return repaired
                except ValueError:
                    pass
            start, end = cleaned.find("{"), cleaned.rfind("}")
            if start >= 0 and end > start:
                try:
                    return json.loads(cleaned[start:end + 1])
                except ValueError:
                    return None
            return None

    @modal.fastapi_endpoint(method="POST")
    async def analyze(self, request: Request, file: UploadFile = File(...), max_new_tokens: int = Form(1500),
                      scene_seconds: int = Form(5)):
        import tempfile
        import time

        check_token(request)
        prompt = PROMPT.replace("__N__", str(min(15, max(2, scene_seconds))))
        start = time.time()
        data = await file.read()
        results = []
        with tempfile.TemporaryDirectory() as folder:
            src = os.path.join(folder, "input.mp4")
            with open(src, "wb") as handle:
                handle.write(data)
            info = probe(src)
            if not info["has_video"]:
                return {"filename": file.filename, "error": "no video stream"}
            # Gemma reads up to 60 s at a time, so longer videos go through in 60 s pieces.
            # A leftover of under 1 s (e.g. 30.03 s) is dropped: it is too short to decode.
            pieces = max(1, math.ceil((info["duration"] - 1.0) / CLIP_SECONDS))
            for index in range(pieces):
                offset = index * CLIP_SECONDS
                clip = os.path.join(folder, f"clip{index}.mp4")
                self._prepare_clip(src, clip, offset, CLIP_SECONDS)
                run = self._run(clip, prompt, max_new_tokens)
                run["offset"] = offset
                run["parsed"] = self._parse(run["text"])
                results.append(run)
        return {
            "filename": file.filename,
            "model": GEMMA_MODEL,
            "gpu": GEMMA_GPU,
            "duration": info["duration"],
            "pieces": results,
            "model_load_seconds_at_startup": self.load_seconds,
            "peak_gpu_gb": round(self.torch.cuda.max_memory_allocated() / 1e9, 2),
            "scene_seconds": scene_seconds,
            "processing_time_seconds": round(time.time() - start, 2),
        }
