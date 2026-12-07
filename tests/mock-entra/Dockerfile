# Mock Entra ID, generic OIDC provider and Microsoft Graph (owned by T09). Build context: tests/mock-entra.
# Compose's healthcheck uses `wget`.
FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends wget && rm -rf /var/lib/apt/lists/*
WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py .
EXPOSE 8080
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8080"]
