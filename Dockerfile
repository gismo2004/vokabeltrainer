FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    DATA_DIR=/data

# Hunspell dictionaries for the spell check of uploaded word lists.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libenchant-2-2 \
       hunspell-en-gb hunspell-en-us hunspell-de-at hunspell-de-de \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app

USER 568:568
EXPOSE 8080
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8080", "--proxy-headers", "--forwarded-allow-ips", "*"]
