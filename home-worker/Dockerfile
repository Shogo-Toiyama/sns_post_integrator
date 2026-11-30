FROM python:3.12-slim
WORKDIR /app
# yt-dlp needs a JavaScript runtime to read YouTube.
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY enrich.py probe.py ./
USER 1000:1000
ENV HOME=/tmp PYTHONUNBUFFERED=1
CMD ["python", "enrich.py"]
