# Walkthrough AI

Real estate photo-to-walkthrough video generator powered by **DeAPI AI** (`https://docs.deapi.ai/quickstart`) and **FFmpeg** crossfade stitching, with both **Vercel Serverless** and **Docker/Local FastAPI** deployment support.

---

## Prerequisites

- **Node.js**: 20+ (Frontend + Express dev server + Vercel Serverless API)
- **Python**: 3.11+ & **FFmpeg** (only required when running the local/Docker FastAPI stitching worker)

---

## Environment Configuration (`.env`)

```bash
cp .env.example .env
```

Key environment variables:
- `DEAPI_API_KEY`: Your DeAPI personal access token (server-side only; never expose as `VITE_*`).
- `DEAPI_BASE_URL`: Defaults to `https://api.deapi.ai`.
- `DEAPI_DEFAULT_MODEL`: Default DeAPI `img2video` model slug (e.g. `Ltx2_5_22B_Dist_INT8`).
- `JOB_TOKEN_SECRET`: Optional HMAC-SHA256 signing secret for stateless Vercel serverless job tokens (defaults to an HMAC derived from `DEAPI_API_KEY`).
- `VITE_API_URL`: Optional external Python+FFmpeg backend base URL (leave unset on single-domain Vercel deployment).
- `VIDEO_PROVIDER`: `deapi` or `ffmpeg` (local/Docker only).
- `MAX_UPLOAD_MB`: Upload size limit per image (default `25`; DeAPI receives <= 10MB validated uploads).
- `MAX_IMAGES`: Max photos per walkthrough (default `50`).

---

## Deploying to Vercel

1. Connect the repository to Vercel (`vercel.json` is pre-configured for Vite static output `dist/` + `/api/index.ts` Node.js Serverless Function).
2. In **Vercel Project Settings -> Environment Variables**, add:
   - `DEAPI_API_KEY` = your DeAPI token
   - Optional: `JOB_TOKEN_SECRET` (random 32+ char secret)
   - Optional: `VITE_API_URL` (only if pointing the Vercel frontend to a separate external Python+FFmpeg server on Railway/Fly/Render instead of the built-in `/api/*` serverless handlers)
3. Deploy / redeploy so the new serverless functions and environment variables take effect.

---

## Running Locally (Full Python + FFmpeg Stack)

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
npx tsx --test tests/test_vercel_api.ts
```
