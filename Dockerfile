# Multi-stage build for Walkthrough AI
FROM node:20-slim AS frontend-builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json vite.config.ts index.html ./
COPY src/ ./src/
RUN npm run build

# Runtime Stage
FROM python:3.11-slim
WORKDIR /app

# Install system dependencies: ffmpeg is strictly required
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Verify ffmpeg installation
RUN ffmpeg -version && ffprobe -version

# Install Python dependencies
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Copy application source
COPY app/ ./app/
COPY providers/ ./providers/
COPY services/ ./services/
COPY workers/ ./workers/
COPY pytest.ini ./

# Copy built frontend assets
COPY --from=frontend-builder /app/dist ./dist

# Create storage directory
RUN mkdir -p storage

ENV VIDEO_PROVIDER=ffmpeg
ENV STORAGE_DIR=storage
ENV DATABASE_URL=sqlite:///./storage/walkthrough.db
ENV PORT=8000

EXPOSE 8000

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
