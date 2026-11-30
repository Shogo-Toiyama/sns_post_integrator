FROM python:3.12-slim
WORKDIR /app
# yt-dlp needs a JavaScript runtime to read YouTube.
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno
# Video analysis: frames and audio are cut with ffmpeg (single static files, nothing else installed).
COPY --from=mwader/static-ffmpeg:9.0.2-1 /ffmpeg /ffprobe /usr/local/bin/
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY enrich.py analyze.py probe.py ./
USER 1000:1000
ENV HOME=/tmp PYTHONUNBUFFERED=1
CMD ["python", "enrich.py"]
