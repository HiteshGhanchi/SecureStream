FROM python:3.12-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app

EXPOSE 8001

# The gateway writes its own JSON access log and resolves client IPs itself (TRUSTED_PROXIES).
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8001", \
     "--no-access-log", "--no-server-header", "--no-proxy-headers", \
     "--h11-max-incomplete-event-size", "16384"]
