# Walkthrough AI — REST API Documentation

Base URL: `https://<your-vercel-app>/api` (single-domain Vercel Serverless) or `http://localhost:3000/api` (Vite/Express proxy). Both `/api/*` and bare `/*` paths are supported.

---

## 1. System & Discovery Endpoints

### `GET /api/health`
Verifies backend service health, runtime (`vercel-serverless` or `python-fastapi`), `capabilities` (`multi_clip_stitching`, `offline_kenburns`, `serverless`, `max_upload_mb`), and whether `DEAPI_API_KEY` is configured.

### `GET /api/providers`
Lists available video generation engines:
- `deapi`: DeAPI AI Image-to-Video (`POST https://api.deapi.ai/api/v2/videos/animations`)
- `ffmpeg`: Offline Ken Burns via FFmpeg (available in Python/Docker runtime; marked unavailable in serverless)

### `GET /api/models?refresh=false`
Queries DeAPI `GET /api/v2/models?limit=50&filter[inference_types]=img2video` when `DEAPI_API_KEY` is configured (returning HTTP 200 and `is_live: true`). Returns HTTP `503` (or the upstream DeAPI HTTP status) with `models: []` when `DEAPI_API_KEY` is missing or invalid.

### `GET /api/presets`
Returns the 8 real-estate camera motion presets (`cinematic_room_reveal`, `slow_dolly_in`, `smooth_pan`, `luxury_property_showcase`, `architectural_walkthrough`, `exterior_reveal`, `garden_landscape_reveal`, `static_cinematic_motion`) and `default_negative_prompt`.

---

## 2. Job Lifecycle Endpoints

### `POST /jobs`
Creates a walkthrough job (`multipart/form-data`), validates uploaded images, saves normalized JPEGs, and enqueues clip generation + stitching.

* **Form Parameters**:
  * `files` (required): 1 to 50 image files (`image/jpeg`, `image/png`, `image/webp`)
  * `provider`: `deapi` or `ffmpeg`
  * `model`: DeAPI model slug (e.g. `Ltx2_5_22B_Dist_INT8`)
  * `aspect_ratio`, `width`, `height`, `frames`, `fps`, `duration_s`, `steps`, `guidance`, `negative_prompt`
  * `preset`: Real estate motion preset ID
  * `custom_prompt`: Custom real estate prompt enhancement text
  * `scene_settings_json`: Optional JSON array of per-scene `{preset, custom_prompt}` overrides

### `GET /jobs/{job_id}`
Returns job status (`queued`, `processing`, `completed`, `failed`), chosen `model`, `settings`, `output_url`, ordered `images`, and `per_clip_progress` (including real `remote_request_id` and `remote_progress`).

### `PUT /jobs/{job_id}/order`
Reorders uploaded scene images while the job is `queued`.

### `POST /jobs/{job_id}/retry`
Resets failed clips and re-enqueues a failed or queued job.

### `GET /jobs/{job_id}/video`
Streams the stitched `1920x1080` H.264 MP4 walkthrough video.
