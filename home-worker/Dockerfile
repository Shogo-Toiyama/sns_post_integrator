FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY enrich.py .
USER 1000:1000
ENV HOME=/tmp PYTHONUNBUFFERED=1
CMD ["python", "enrich.py"]
