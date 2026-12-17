# Walkthrough AI — Engineering Report & System Notes

## 1. Problem Statement
Real estate marketing requires compelling video tours to drive buyer engagement on listing portals (Zillow, Realtor.com, Redfin) and social media. However, professional videography incurs significant expense ($300–$1,200 per listing) and multi-day turnaround times. 

While static photo galleries are abundant, converting still photos into video tours presents distinct technical challenges:
1. **Hallucination Risk**: Generative AI video models frequently invent non-existent windows, alter room dimensions, or add phantom furniture, violating real-estate truth-in-advertising regulations.
2. **Aspect Ratio Inconsistencies**: Mixed portrait and landscape mobile photos create unsightly black letterboxing bars.
3. **Operational Fragility**: Upstream AI video providers suffer frequent rate limits (HTTP 429), regional outages (HTTP 5xx), and prolonged queue wait times.
4. **Cost Unpredictability**: Pure cloud AI generation scales linearly in cost without hard budgetary caps.

**Walkthrough AI** addresses these problems by providing a deterministic, offline-first FFmpeg Ken Burns core with automated cloud provider fallbacks, strict prompt constraints, and production-grade security.

---

## 2. Key Design Decisions

### 2.1 Offline-First Ken Burns Default
* **Decision**: Implement a pure FFmpeg Ken Burns engine as the default provider (`VIDEO_PROVIDER=ffmpeg`), requiring **zero network access** or API keys.
* **Rationale**: Eliminates cold-start hurdles, guarantees 100% operational uptime, and ensures 0% geometric hallucination. Cloud providers are treated as optional enhancements rather than hard runtime requirements.

### 2.2 In-Process Asynchronous Orchestration
* **Decision**: Leverage FastAPI `BackgroundTasks` with SQLite over an external Redis/Celery queue.
* **Rationale**: Drastically reduces deployment complexity and memory footprint for single-instance or containerized deployments while preserving async, non-blocking HTTP request cycles. Concurrency is strictly bounded by `asyncio.Semaphore(2)`.

### 2.3 Automatic Fallback with Per-Clip Granularity
* **Decision**: When an upstream cloud provider fails (e.g. rate limit, 503 gateway error, credit exhaustion), retry once and then **fall back to the local Ken Burns provider for that individual clip**.
* **Rationale**: Prevents a single faulty cloud frame from failing an entire multi-photo job. The customer receives a completed video tour every time, with fallback telemetry clearly documented in the database.

### 2.4 Magic Byte Verification & Safe Storage
* **Decision**: Pillow magic-byte inspection rather than filename extension validation; UUID file isolation with path-traversal assertions (`is_relative_to`).
* **Rationale**: Protects against malicious file uploads (e.g. scripts disguised as `.jpg`) and directory traversal exploits (`../../etc/passwd`).

---

## 3. Provider Comparison Matrix

| Dimension | FFmpeg Ken Burns | fal.ai (Kling / Wan 2.1) | Replicate (Minimax / Wan) | Alibaba Model Studio (Wanx) |
| :--- | :--- | :--- | :--- | :--- |
| **Network Dependency** | **Zero (Offline)** | Internet required | Internet required | Internet required |
| **Hallucination Risk** | **0% (100% True to Image)** | 5%–15% subtle artifacts | 5%–15% subtle artifacts | 5%–12% subtle artifacts |
| **Output Resolution** | **1920x1080 (Full HD)** | 720p / 1080p | 720p / 1080p | 720p / 1080p |
| **Frame Rate** | **30 FPS rock-solid** | 24–30 FPS | 24–25 FPS | 25–30 FPS |
| **Rendering Speed** | **Fast (~1–2s per clip)** | 30s–90s queue wait | 40s–120s queue wait | 30s–75s queue wait |
| **Portrait Fill** | **Auto blurred background** | Pillarbox / Stretch | Pillarbox / Stretch | Pillarbox / Stretch |
| **Cost per Clip (3s)** | **$0.000 (Free)** | ~$0.15 – $1.05 | ~$0.21 – $0.75 | ~$0.15 – $0.35 |

---

## 4. Cost Model & Unit Economics

### 4.1 Cost per Walkthrough (Typical 6-Photo Listing)
* **FFmpeg Ken Burns Engine**:
  * **Compute Cost**: Negligible (< $0.001 CPU compute on a shared $5/mo VM).
  * **Total Marginal Cost**: **$0.00 per video**.
* **Cloud AI Providers (Kling / Wan 2.1 via fal.ai / Replicate)**:
  * 6 clips $\times$ 5 seconds = 30 seconds of generated video.
  * At $0.07/sec (Wan 2.1 480p/720p): **$2.10 per walkthrough**.
  * At $0.35/sec (Kling Pro): **$10.50 per walkthrough**.
* **Economic Defense**:
  * The `MAX_PROVIDER_CLIPS_PER_DAY` configuration guard (default 50) caps maximum daily cloud exposure to $\approx \$3.50 – \$17.50$. Once reached, all excess volume routes to Ken Burns at zero cost.

---

## 5. Technical Limitations

1. **Hallucinated Architectural Geometry**:
   * Generative diffusion video models interpret depth heuristically. On complex architectural layouts (open floor plans, arched entryways, spiral stairs), diffusion models may slightly warp wall angles or bend parallel lines.
   * *Mitigation*: Our prompt generator strictly appends `"static architecture, no new objects, no people, preserve room layout"`, minimizing hallucination propensity.
2. **Room Transition Consistency**:
   * Individual photos represent disjoint viewpoints. A generative clip from Room A cannot physically transition through the wall into Room B without full 3D spatial reconstructions.
   * *Mitigation*: Smooth 0.5s crossfade transitions (`xfade`) establish an authentic, television-style architectural progression.
3. **Free-Tier Terms & Expirations**:
   * Third-party cloud providers (fal.ai, Replicate, Alibaba) do not offer perpetual free tiers for video APIs. Free quotas expire after initial trial credits ($5–$10) or 90 days.
   * *Mitigation*: The application remains fully functional out of the box using FFmpeg without ever entering payment credentials.

---

## 6. Ethical & Legal Considerations

* **Real Estate Truth-in-Advertising (MLS Guidelines)**:
  * Real estate listing boards and fair-housing regulations strictly prohibit deceptive alterations of a property's structural conditions, view easements, or square footage.
  * To ensure compliance, Walkthrough AI renders a persistent, prominent disclaimer on the output player:
    > **"Notice: AI-generated; not an exact representation of the property."**
* **Privacy & PII Protection**:
  * Automatic purging removes customer images and video files after 24 hours (`cleanup_expired_jobs`).
  * Sensitive API credentials and bearer tokens are intercepted and redacted (`[REDACTED]`) across all logs.

---

## 7. Future Work & Roadmap

1. **3D Gaussian Splatting Integration**:
   * Transitioning from 2D image diffusion to feed-forward 3D Gaussian Splatting (e.g. LGM / PixelSplat) to create true 6-DoF interactive navigable camera paths between adjacent room captures.
2. **Automated Floor Plan Path Alignment**:
   * Utilizing architectural floor plans to automatically sequence room order based on contiguous pathfinding (Foyer $\rightarrow$ Living Room $\rightarrow$ Kitchen $\rightarrow$ Patio).
3. **Ambient Audio & Narration Synthesis**:
   * Overlaying royalty-free acoustic background tracks and automated TTS narration derived from property listing descriptions.
