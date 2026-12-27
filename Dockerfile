# DuckMux. See README.md.
FROM python:3.12-slim@sha256:a6e34c598f2467ed0e9a8d349809fcd8b5c603269512df273a0bb1784edc11b1
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-client \
 && rm -rf /var/lib/apt/lists/*
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir --require-hashes -r /app/requirements.txt
# ssh refuses to run for a uid without a passwd entry. A new volume on /data gets its owner.
RUN useradd --uid 1000 --user-group --no-create-home --home-dir /tmp app \
 && install -d -o app -g app -m 700 /data \
 && printf '#!/bin/sh\nexec python /app/setup.py "$@"\n' > /usr/local/bin/setup \
 && chmod +x /usr/local/bin/setup
COPY app/ /app/
COPY host/ /host/
USER app
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 HOME=/tmp
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["python", "-c", "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:' + os.environ.get('DUCKMUX_PORT', '8000') + '/health', timeout=4)"]
CMD ["python", "/app/server.py"]
