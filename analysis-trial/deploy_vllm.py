"""Modal deployment: Gemma 4 12B served by vLLM (separate app from deploy.py, which stays as the baseline).

Deploy:   modal deploy deploy_vllm.py
Whisper is NOT included: keep using the one from deploy.py (see trial.py --skip-whisper / WHISPER_URL).

Why vLLM: it batches requests continuously, so several 30-second clips (from one video or from
several videos at once) are generated together for about the cost of one.

Settings (environment variables read at deploy time):
  GEMMA_MODEL   default google/gemma-4-12B-it-qat-w4a16-ct   (4-bit, about 6.7 GB of weights)
  GEMMA_GPU     default A10
  MAX_INPUTS    default 16   (requests handled at once by one container)
  FRAME_HEIGHT  default 360
"""
import asyncio
import base64
import json
import math
import os

import modal
from fastapi import File, Form, HTTPException, Request, UploadFile

APP_NAME = os.environ.get("VLLM_APP", "sns-video-trial-vllm")
MODEL = os.environ.get("GEMMA_MODEL", "google/gemma-4-12B-it-qat-w4a16-ct")
GPU = os.environ.get("GEMMA_GPU", "A10")
MAX_INPUTS = int(os.environ.get("MAX_INPUTS", "16"))
FRAME_HEIGHT = int(os.environ.get("FRAME_HEIGHT", "360"))
CLIP_SECONDS = 30
SCALEDOWN_SECONDS = 2
PORT = 8000

app = modal.App(APP_NAME)
token_secret = modal.Secret.from_name("sns-video-trial-token")

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg")
    .pip_install("httpx", "huggingface_hub", "fastapi[standard]", "python-multipart")
    # The released vLLM cannot load Gemma 4 12B yet (per-layer head_dim), so use the nightly build.
    # Pinned to the nightly build this was tested with (the nightly index only keeps the latest
    # build, so install from that commit's own wheel index).
    .run_commands(
        'pip install "vllm==0.34.1rc1.dev348+g8aceb9705" '
        "--extra-index-url https://wheels.vllm.ai/8aceb9705f305981c03048e14afb458f2e94eb12"
    )
    .pip_install("transformers==5.24.1")  # Gemma 4 12B needs Transformers v5; tested version
    .env({"PYTHONUNBUFFERED": "1", "GEMMA_MODEL": MODEL})
    .run_commands(f"python -c \"from huggingface_hub import snapshot_download; snapshot_download('{MODEL}')\"")
)

PROMPT = """この動画（1秒ごとのフレームを、時刻の印とともに並べたもの）を分析して、次のJSONだけを出力してください（前後に説明文やコードブロックは付けない）。
{
  "summary": "動画全体の要約（日本語、2〜3文）",
  "topics": ["主なトピックやテーマ（日本語、最大5個）"],
  "on_screen_text": ["画面に映る文字（読めるもの）"],
  "scenes": [
    {"start": 0, "end": __N__, "description": "この区間で映っていること・起きていること（日本語、1文）"}
  ]
}
scenes は動画の最初から最後まで、約__N__秒ごとの区間で書いてください。start と end は動画内の秒数です。"""


def check_token(request: Request) -> None:
    import hmac

    given = request.headers.get("authorization", "").removeprefix("Bearer ").strip()
    if not hmac.compare_digest(given, os.environ["TRIAL_TOKEN"]):
        raise HTTPException(status_code=401, detail="invalid token")


def parse(text: str):
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = cleaned.strip("`").removeprefix("json").strip()
    try:
        return json.loads(cleaned)
    except ValueError:
        cut = cleaned.rfind("},")  # output cut off at the token limit: keep completed scenes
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


@app.cls(
    image=image,
    gpu=GPU,
    secrets=[token_secret],
    scaledown_window=SCALEDOWN_SECONDS,
    timeout=1200,
    max_containers=1,
)
@modal.concurrent(max_inputs=MAX_INPUTS)
class GemmaVllm:
    @modal.enter()
    def start_server(self):
        import subprocess
        import time

        import httpx

        began = time.time()
        self.proc = subprocess.Popen([
            "vllm", "serve", MODEL, "--served-model-name", "gemma", "--port", str(PORT),
            "--max-model-len", "32768",
            "--limit-mm-per-prompt", json.dumps({"image": 64}),
            "--gpu-memory-utilization", "0.90",
            "--max-num-seqs", str(MAX_INPUTS),
        ])
        while True:
            if self.proc.poll() is not None:
                raise RuntimeError(f"vllm exited with code {self.proc.returncode}")
            try:
                if httpx.get(f"http://127.0.0.1:{PORT}/health", timeout=2).status_code == 200:
                    break
            except Exception:
                pass
            if time.time() - began > 900:
                raise RuntimeError("vllm did not become ready in 15 minutes")
            time.sleep(2)
        self.startup_seconds = round(time.time() - began, 1)
        print(f"vllm ready in {self.startup_seconds}s")

    @modal.exit()
    def stop_server(self):
        self.proc.terminate()

    @staticmethod
    def _frames(src: str, folder: str, index: int, offset: float) -> list[str]:
        import glob
        import subprocess

        pattern = os.path.join(folder, f"p{index}_%03d.jpg")
        subprocess.run(
            ["ffmpeg", "-y", "-ss", str(offset), "-t", str(CLIP_SECONDS), "-i", src, "-an",
             "-vf", f"fps=1,scale=-2:'min({FRAME_HEIGHT},ih)'", "-q:v", "4", pattern],
            capture_output=True, check=True,
        )
        return sorted(glob.glob(os.path.join(folder, f"p{index}_*.jpg")))

    async def _ask(self, frames: list[str], prompt: str, max_new_tokens: int) -> dict:
        import time

        import httpx

        content = []
        for second, path in enumerate(frames):
            with open(path, "rb") as handle:
                data = base64.b64encode(handle.read()).decode()
            content.append({"type": "text", "text": f"{second // 60}:{second % 60:02d}"})
            content.append({"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{data}"}})
        content.append({"type": "text", "text": prompt})
        started = time.time()
        async with httpx.AsyncClient(timeout=900) as client:
            response = await client.post(
                f"http://127.0.0.1:{PORT}/v1/chat/completions",
                json={"model": "gemma", "messages": [{"role": "user", "content": content}],
                      "max_tokens": max_new_tokens, "temperature": 0},
            )
        if response.status_code != 200:
            raise HTTPException(status_code=502, detail=f"vllm: {response.text[:400]}")
        body = response.json()
        text = body["choices"][0]["message"]["content"].strip()
        return {
            "text": text,
            "input_tokens": body["usage"]["prompt_tokens"],
            "output_tokens": body["usage"]["completion_tokens"],
            "generate_seconds": round(time.time() - started, 2),
            "parsed": parse(text),
        }

    @modal.fastapi_endpoint(method="POST")
    async def analyze(self, request: Request, file: UploadFile = File(...), max_new_tokens: int = Form(1500),
                      scene_seconds: int = Form(5)):
        import subprocess
        import tempfile
        import time

        check_token(request)
        prompt = PROMPT.replace("__N__", str(min(15, max(2, scene_seconds))))
        started = time.time()
        data = await file.read()
        with tempfile.TemporaryDirectory() as folder:
            src = os.path.join(folder, "input.mp4")
            with open(src, "wb") as handle:
                handle.write(data)
            probe = await asyncio.to_thread(
                subprocess.run,
                ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of",
                 "default=noprint_wrappers=1:nokey=1", src],
                capture_output=True, text=True, check=True,
            )
            duration = float(probe.stdout.strip() or 0)
            # A leftover under 1 s is too short to use.
            pieces = max(1, math.ceil((duration - 1.0) / CLIP_SECONDS))
            offsets = [i * CLIP_SECONDS for i in range(pieces)]
            frame_lists = await asyncio.gather(
                *[asyncio.to_thread(self._frames, src, folder, i, off) for i, off in enumerate(offsets)]
            )
            results = await asyncio.gather(*[self._ask(frames, prompt, max_new_tokens) for frames in frame_lists])
        for offset, frames, result in zip(offsets, frame_lists, results):
            result["offset"] = offset
            result["frames"] = len(frames)
        return {
            "filename": file.filename,
            "model": MODEL,
            "gpu": GPU,
            "engine": "vllm",
            "scene_seconds": scene_seconds,
            "duration": duration,
            "pieces": list(results),
            "container_startup_seconds": self.startup_seconds,
            "peak_gpu_gb": None,
            "processing_time_seconds": round(time.time() - started, 2),
        }
