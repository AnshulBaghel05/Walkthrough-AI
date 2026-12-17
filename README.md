# Walkthrough AI

Real estate photo-to-walkthrough video generator powered by **DeAPI AI** (`https://docs.deapi.ai/quickstart`) and **FFmpeg** crossfade stitching, with an offline Ken Burns rendering mode.

---

## Prerequisites

- **Python**: 3.11+
- **FFmpeg**: Installed and accessible in `PATH`
- **Node.js / Bun**: 18+ (for React + Vite + Express server on port `3000`)

---

## Environment Configuration (`.env`)

```bash
cp .env.example .env
```

Key environment variables:
- `DEAPI_API_KEY`: Your DeAPI personal access token (server-side only; required for `deapi` AI video generation).
- `DEAPI_BASE_URL`: Defaults to `https://api.deapi.ai`.
- `DEAPI_DEFAULT_MODEL`: Default DeAPI `img2video` model slug (e.g. `Ltx2_5_22B_Dist_INT8`).
- `VIDEO_PROVIDER`: `deapi` or `ffmpeg` (offline Ken Burns).
- `MAX_UPLOAD_MB`: Upload size limit per image (default `25`; DeAPI receives <= 10MB validated uploads).
- `MAX_IMAGES`: Max photos per walkthrough (default `50`).

---

## Running Locally

```bash
# 1. Install Python dependencies in virtual environment
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# 2. Install frontend dependencies & start full-stack server on port 3000
npm install
npm run dev
```

---

## Running Tests

```bash
.venv/bin/pytest -v
```
