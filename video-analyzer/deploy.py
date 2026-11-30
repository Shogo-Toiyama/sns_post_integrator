"""Production deployment: video analysis for the SNS link book (Modal).

Deploy:   modal deploy deploy.py

Two services in one app, both started from memory snapshots so cold starts are short:
  - Whisper (T4):  transcript with timestamps                (faster-whisper large-v3-turbo)
  - Gemma   (A10): looks at a video and answers YOUR prompt     (Gemma 4 12B 4-bit, served by vLLM)
                   The prompt/schema are sent with each request, not deployed (see prompts/).

Each service has:
  GET  .../health    returns {} once the container is ready (use it to wake a container first)
  POST .../transcribe  or  .../analyze   (multipart "file"; bearer token required)

Notes
  - One Gemma container takes 2 videos at once (vLLM generates them together); a 3rd request
    starts another container, restored from the snapshot.
  - Snapshots are made on the first few cold starts after a deploy (Modal: 2-3 per GPU type).
    Call /health a few times, one at a time, before relying on fast starts. See test.py --prime.
  - Containers stop 2 seconds after the last request.
"""
import asyncio
import base64
import json
import math
import os

import modal
from fastapi import File, Form, HTTPException, Request, UploadFile

APP_NAME = "sns-video-analyzer"
GEMMA_MODEL = "google/gemma-4-12B-it-qat-w4a16-ct"
WHISPER_MODEL = "deepdml/faster-whisper-large-v3-turbo-ct2"
SCALEDOWN_SECONDS = 2
MAX_CONTAINERS = 10          # Modal Starter: 10 GPUs at once in total
VIDEOS_PER_GEMMA = 2         # videos one Gemma container works on at the same time
MAX_FRAMES = 30              # whole video in one vLLM request: 1 frame/s up to 30 s, then 30 frames spread evenly
FRAME_HEIGHT = 720           # source frames; the model reduces each image to about 280 tokens anyway
VLLM_PORT = 8000

app = modal.App(APP_NAME)
# modal secret create sns-video-analyzer-token ANALYZER_TOKEN=<random string>
token_secret = modal.Secret.from_name("sns-video-analyzer-token")


def check_token(request: Request) -> None:
    import hmac

    given = request.headers.get("authorization", "").removeprefix("Bearer ").strip()
    if not hmac.compare_digest(given, os.environ["ANALYZER_TOKEN"]):
        raise HTTPException(status_code=401, detail="invalid token")


def probe(path: str) -> dict:
    import subprocess

    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", path],
        capture_output=True, text=True, check=True,
    )
    data = json.loads(out.stdout)
    kinds = {s.get("codec_type") for s in data.get("streams", [])}
    return {"duration": float(data.get("format", {}).get("duration") or 0),
            "has_audio": "audio" in kinds, "has_video": "video" in kinds}


# ==========================================
# Whisper (same recipe as leFture's whisper_deploy_api.py)
# ==========================================
whisper_image = (
    modal.Image.from_registry("nvidia/cuda:12.2.2-cudnn8-runtime-ubuntu22.04", add_python="3.11")
    .apt_install("ffmpeg")
    .pip_install("faster-whisper", "fastapi[standard]", "python-multipart")
    .run_commands(f"python -c 'from faster_whisper import WhisperModel; WhisperModel(\"{WHISPER_MODEL}\")'")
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
@modal.concurrent(max_inputs=VIDEOS_PER_GEMMA)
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
        sums: dict[str, float] = {}
        counts: dict[str, int] = {}
        for pct in ((0.30,) if hint else (0.10, 0.30, 0.50, 0.70, 0.90)):
            offset = 0.0 if duration <= 30 else duration * pct
            lang, prob, _ = self.model.detect_language(audio=self._clip(path, offset))
            if hint and lang == hint and prob >= 0.5:
                return lang, prob
            sums[lang] = sums.get(lang, 0.0) + prob
            counts[lang] = counts.get(lang, 0) + 1
        best = max(sums, key=sums.get)
        return best, sums[best] / counts[best]

    def _transcribe_file(self, path: str, language: str | None) -> dict:
        info = probe(path)
        if not info["has_audio"]:
            return {"has_audio": False, "duration": info["duration"], "language": None, "segments": []}
        lang, prob = self._detect_language(path, info["duration"], language)
        segments, _ = self.model.transcribe(
            path, beam_size=5, language=lang, condition_on_previous_text=False, vad_filter=True,
        )
        out = [{"start": round(s.start, 2), "end": round(s.end, 2), "text": s.text.strip(),
                "confidence": round(math.exp(s.avg_logprob), 4)} for s in segments]
        return {"has_audio": True, "duration": info["duration"], "language": lang,
                "language_probability": round(prob, 4), "segments": out}

    @modal.fastapi_endpoint(method="GET")
    def health(self, request: Request):
        check_token(request)  # waking a GPU costs money, so this needs the token too
        return {}

    @modal.fastapi_endpoint(method="POST")
    async def transcribe(self, request: Request, file: UploadFile = File(...), language: str | None = Form(None)):
        import tempfile
        import time

        check_token(request)
        started = time.time()
        data = await file.read()
        with tempfile.NamedTemporaryFile(suffix=".mp4") as tmp:
            tmp.write(data)
            tmp.flush()
            # The model is shared by both inputs of this container; run it off the event loop.
            result = await asyncio.to_thread(self._transcribe_file, tmp.name, language or None)
        result.update(filename=file.filename, processing_time_seconds=round(time.time() - started, 2))
        return result


# ==========================================
# Gemma 4 12B on vLLM, restored from a GPU snapshot
# ==========================================
gemma_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg")
    .pip_install("httpx", "huggingface_hub", "fastapi[standard]", "python-multipart")
    # Released vLLM cannot load Gemma 4 12B yet (per-layer head_dim); the nightly build can.
    # Pinned to the nightly build this was tested with (the nightly index only keeps the latest
    # build, so install from that commit's own wheel index).
    .run_commands(
        'pip install "vllm==0.34.1rc1.dev348+g8aceb9705" '
        "--extra-index-url https://wheels.vllm.ai/8aceb9705f305981c03048e14afb458f2e94eb12"
    )
    .pip_install("transformers==5.24.1")  # Gemma 4 12B needs Transformers v5; tested version
    .run_commands("python -c 'import vllm, transformers; print(\"vllm\", vllm.__version__, \"transformers\", transformers.__version__)'")
    .env({
        "PYTHONUNBUFFERED": "1",
        "VLLM_SERVER_DEV_MODE": "1",          # enables /sleep and /wake_up (needed for the snapshot)
        "TORCHINDUCTOR_COMPILE_THREADS": "1",  # Modal: compile threads can break snapshot creation
    })
    .run_commands(f"python -c \"from huggingface_hub import snapshot_download; snapshot_download('{GEMMA_MODEL}')\"")
)

# The prompt and the output schema are NOT part of this deployment: the caller sends them with
# every request (see prompts/ and test.py), so they can change without redeploying or rebuilding
# the snapshot. This tiny pair is only used to warm vLLM up before the snapshot is taken.
WARMUP_PROMPT = "この画像に見えているものを、JSONで答えてください。"
WARMUP_SCHEMA = {
    "type": "object",
    "properties": {"items": {"type": "array", "maxItems": 3, "items": {"type": "string", "maxLength": 40}}},
    "required": ["items"],
    "additionalProperties": False,
}
LIMITS = {"prompt_chars": 20000, "schema_chars": 20000, "max_new_tokens": 4000}


def response_format(schema: dict | None):
    if not schema:
        return None
    return {"type": "json_schema", "json_schema": {"name": "result", "strict": True, "schema": schema}}


def parse(text: str):
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = cleaned.strip("`").removeprefix("json").strip()
    try:
        return json.loads(cleaned)
    except ValueError:
        cut = cleaned.rfind("},")  # cut off at the token limit: keep the completed scenes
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


def wait_ready(proc, timeout: float = 900) -> None:
    import time

    import httpx

    began = time.time()
    while True:
        if proc.poll() is not None:
            raise RuntimeError(f"vllm exited with code {proc.returncode}")
        try:
            if httpx.get(f"http://127.0.0.1:{VLLM_PORT}/health", timeout=2).status_code == 200:
                return
        except Exception:
            pass
        if time.time() - began > timeout:
            raise RuntimeError("vllm did not become ready")
        time.sleep(1)


def tiny_jpeg() -> str:
    import subprocess

    out = subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=1", "-frames:v", "1",
         "-f", "image2", "-c:v", "mjpeg", "pipe:1"],
        capture_output=True, check=True,
    )
    return base64.b64encode(out.stdout).decode()


@app.cls(
    image=gemma_image,
    gpu="A10",
    secrets=[token_secret],
    scaledown_window=SCALEDOWN_SECONDS,
    timeout=1200,
    max_containers=MAX_CONTAINERS,
    enable_memory_snapshot=True,
    experimental_options={"enable_gpu_snapshot": True},
)
@modal.concurrent(max_inputs=VIDEOS_PER_GEMMA)
class Gemma:
    @modal.enter(snap=True)
    def start_and_snapshot(self):
        """Runs once before the snapshot: start vLLM, warm it up, then put it to sleep."""
        import subprocess
        import time

        import httpx

        began = time.time()
        self.proc = subprocess.Popen([
            "vllm", "serve", GEMMA_MODEL, "--served-model-name", "gemma",
            "--host", "127.0.0.1", "--port", str(VLLM_PORT),
            "--enable-sleep-mode",
            "--max-model-len", "16384",
            "--limit-mm-per-prompt", json.dumps({"image": 32}),
            "--gpu-memory-utilization", "0.90",
            "--max-num-seqs", "8",
            # Splits Gemma 4's thinking from the answer; the JSON schema is then applied only to the answer.
            "--reasoning-parser", "gemma4",
        ])
        wait_ready(self.proc)
        # Warm up the image path so its compiled kernels are in the snapshot.
        image = tiny_jpeg()
        for _ in range(2):
            httpx.post(f"http://127.0.0.1:{VLLM_PORT}/v1/chat/completions", timeout=300, json={
                "model": "gemma", "max_tokens": 64, "temperature": 0, "response_format": response_format(WARMUP_SCHEMA),
                "messages": [{"role": "user", "content": [
                    {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{image}"}},
                    {"type": "text", "text": WARMUP_PROMPT},
                ]}],
            }).raise_for_status()
        # Level 1: weights move to CPU memory and the KV cache is dropped, so the snapshot is small.
        httpx.post(f"http://127.0.0.1:{VLLM_PORT}/sleep?level=1", timeout=300).raise_for_status()
        print(f"vllm started, warmed up and asleep in {time.time() - began:.1f}s (snapshot is taken now)")

    @modal.enter(snap=False)
    def wake(self):
        """Runs after every start (restored or not): put the weights back on the GPU."""
        import time

        import httpx

        began = time.time()
        httpx.post(f"http://127.0.0.1:{VLLM_PORT}/wake_up", timeout=300).raise_for_status()
        wait_ready(self.proc)
        self.wake_seconds = round(time.time() - began, 1)
        print(f"vllm awake in {self.wake_seconds}s")

    @modal.exit()
    def stop(self):
        self.proc.terminate()

    @staticmethod
    def _frame(src: str, folder: str, index: int, at: float) -> str | None:
        """One JPEG at `at` seconds (None when ffmpeg finds no frame there)."""
        import subprocess

        path = os.path.join(folder, f"f{index:03d}.jpg")
        subprocess.run(
            ["ffmpeg", "-y", "-ss", f"{at:.3f}", "-i", src, "-an", "-frames:v", "1",
             "-vf", f"scale=-2:'min({FRAME_HEIGHT},ih)'", "-q:v", "4", path],
            capture_output=True,
        )
        return path if os.path.exists(path) and os.path.getsize(path) > 0 else None

    async def _ask(self, frames: list[tuple[float, str]], prompt: str, options: dict) -> dict:
        import time

        import httpx

        content = []
        for at, path in frames:
            with open(path, "rb") as handle:
                data = base64.b64encode(handle.read()).decode()
            second = int(at)
            content.append({"type": "text", "text": f"{second // 60}:{second % 60:02d}"})
            content.append({"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{data}"}})
        content.append({"type": "text", "text": prompt})
        payload = {"model": "gemma", "messages": [{"role": "user", "content": content}], **options}
        started = time.time()
        async with httpx.AsyncClient(timeout=900) as client:
            response = await client.post(f"http://127.0.0.1:{VLLM_PORT}/v1/chat/completions", json=payload)
        if response.status_code != 200:
            raise HTTPException(status_code=502, detail=f"vllm: {response.text[:400]}")
        body = response.json()
        message = body["choices"][0]["message"]
        text = (message.get("content") or "").strip()
        thinking = message.get("reasoning_content") or message.get("reasoning") or ""
        return {"text": text, "parsed": parse(text), "thinking": thinking,
                "input_tokens": body["usage"]["prompt_tokens"], "output_tokens": body["usage"]["completion_tokens"],
                "generate_seconds": round(time.time() - started, 2)}

    @modal.fastapi_endpoint(method="GET")
    def health(self, request: Request):
        check_token(request)  # waking a GPU costs money, so this needs the token too
        return {}

    @modal.fastapi_endpoint(method="POST")
    async def analyze(
        self,
        request: Request,
        file: UploadFile = File(...),
        prompt: str = Form(...),
        schema: str | None = Form(None),
        max_new_tokens: int = Form(1000),
        temperature: float = Form(0.0),
        presence_penalty: float = Form(0.0),
        max_frames: int = Form(MAX_FRAMES),
        thinking: bool = Form(False),
    ):
        """Look at the whole video at once (up to `max_frames` frames) and answer `prompt`.

        Frames: 1 per second while the video is no longer than max_frames seconds,
        otherwise max_frames frames spread evenly over the video.

        schema: optional JSON Schema (as a string). When given, vLLM forces the answer to fit it.
        thinking: let Gemma 4 think before answering (the thinking text is returned as "thinking").
        """
        import subprocess
        import tempfile
        import time

        check_token(request)
        if not prompt.strip() or len(prompt) > LIMITS["prompt_chars"]:
            raise HTTPException(status_code=422, detail="prompt must be 1-20000 characters")
        schema_obj = None
        if schema:
            if len(schema) > LIMITS["schema_chars"]:
                raise HTTPException(status_code=422, detail="schema is too long")
            try:
                schema_obj = json.loads(schema)
            except ValueError:
                raise HTTPException(status_code=422, detail="schema is not valid JSON")
            if not isinstance(schema_obj, dict):
                raise HTTPException(status_code=422, detail="schema must be a JSON object")
        if not (1 <= max_new_tokens <= LIMITS["max_new_tokens"]):
            raise HTTPException(status_code=422, detail=f"max_new_tokens must be 1-{LIMITS['max_new_tokens']}")
        if not (0.0 <= temperature <= 1.5) or not (0.0 <= presence_penalty <= 2.0):
            raise HTTPException(status_code=422, detail="temperature 0-1.5, presence_penalty 0-2")
        if not (1 <= max_frames <= MAX_FRAMES):
            raise HTTPException(status_code=422, detail=f"max_frames must be 1-{MAX_FRAMES}")
        options = {"max_tokens": max_new_tokens, "temperature": temperature, "presence_penalty": presence_penalty,
                   # max_tokens covers the thinking and the answer together.
                   "chat_template_kwargs": {"enable_thinking": thinking}}
        if schema_obj:
            options["response_format"] = response_format(schema_obj)

        started = time.time()
        data = await file.read()
        with tempfile.TemporaryDirectory() as folder:
            src = os.path.join(folder, "input.mp4")
            with open(src, "wb") as handle:
                handle.write(data)
            info = await asyncio.to_thread(probe, src)
            if not info["has_video"]:
                return {"filename": file.filename, "error": "no video stream"}
            duration = max(float(info["duration"] or 0.0), 0.0)
            count = max(1, min(max_frames, math.floor(duration)))
            step = duration / count if duration > 0 else 0.0
            times = [round((i + 0.5) * step, 2) for i in range(count)]  # middle of each slot
            paths = await asyncio.gather(
                *[asyncio.to_thread(self._frame, src, folder, i, at) for i, at in enumerate(times)]
            )
            frames = [(at, path) for at, path in zip(times, paths) if path]
            if not frames:
                return {"filename": file.filename, "error": "no frames could be read"}
            result = await self._ask(frames, prompt, options)
        # Kept as a one-item "pieces" list so callers written for the old 30 s pieces still work.
        result.update(offset=0, frames=len(frames), frame_times=[at for at, _ in frames],
                      interval_seconds=round(step, 2))
        return {
            "filename": file.filename, "model": GEMMA_MODEL, "gpu": "A10", "engine": "vllm",
            "duration": info["duration"], "pieces": [result],
            "wake_seconds": self.wake_seconds,
            "processing_time_seconds": round(time.time() - started, 2),
        }
