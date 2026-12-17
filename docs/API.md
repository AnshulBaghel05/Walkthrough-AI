# Walkthrough AI — REST API Documentation

Base URL: `http://localhost:8000` (or `http://localhost:3000` via Vite/Express proxy)

---

## 1. System & Discovery Endpoints

### `GET /health`
Verifies backend service health, FFmpeg availability, and whether `DEAPI_API_KEY` is configured.

### `GET /providers`
Lists available video generation engines:
- `deapi`: DeAPI AI Image-to-Video (`POST https://api.deapi.ai/api/v2/videos/animations`)
- `ffmpeg`: Offline Ken Burns via FFmpeg (zero network access, deterministic 1080p MP4)

### `GET /models?refresh=false`
Queries DeAPI `GET /api/v2/models?limit=50&filter[inference_types]=img2video` when `DEAPI_API_KEY` is configured (returning `is_live: true`) and falls back to documented DeAPI reference schemas (`is_live: false`) when unauthenticated.

### `GET /presets`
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
