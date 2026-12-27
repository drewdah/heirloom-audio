FROM python:3.11-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY worker.py .

# Run as non-root user
RUN useradd --create-home --shell /bin/bash whisper
USER whisper

# Model cache, mounted as a volume in docker-compose.yml. A new volume copies this
# directory's ownership, which is what lets the non-root user write to it.
RUN mkdir -p /home/whisper/.cache/huggingface

CMD ["python", "-u", "worker.py"]
