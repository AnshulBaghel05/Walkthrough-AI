# Walkthrough AI — System Architecture

Walkthrough AI is a real estate photo-to-video walkthrough pipeline powered by **DeAPI (`https://api.deapi.ai/api/v2/...`)** for AI image-to-video animation and **FFmpeg** for local crossfade stitching and offline Ken Burns rendering.

---

## 1. High-Level Architecture

```mermaid
graph TD
    Client[React + Vite Frontend] -->|Multipart POST /jobs| APIGateway[FastAPI Backend]
    Client -->|GET /models, /presets, /providers| APIGateway
    Client -->|Polling GET /jobs/:id| APIGateway
    Client -->|Stream GET /jobs/:id/video| APIGateway

    subgraph Security & Validation
        APIGateway --> Security[Rate Limiter, Size Guard & Secret Scrubbing]
        Security --> Validation[Pillow Magic-Byte & Dimension Validator]
        Validation --> Storage[UUID-Isolated Storage]
    end

    subgraph Orchestration & Prompts
        APIGateway -->|SQLite + BackgroundTasks| Pipeline[Walkthrough Pipeline]
        Pipeline --> PromptLayer[Real Estate Prompt Enhancer + 8 Presets]
        PromptLayer --> ProviderRegistry[Provider Registry]
    end

    subgraph Video Generation
        ProviderRegistry -->|Primary Cloud AI| DeAPI[DeAPI v2 Client /api/v2/videos/animations]
        ProviderRegistry -->|Offline / Fallback| KenBurns[FFmpeg Ken Burns Engine]
        DeAPI -->|Transient 5xx/Timeout| KenBurns
    end

    subgraph Stitching
        DeAPI --> Clips[Clip MP4 Storage]
        KenBurns --> Clips
        Clips --> Stitcher[FFmpeg Crossfade Stitcher]
        Stitcher --> FinalMP4[1080p FastStart MP4]
    end
```

---

## 2. DeAPI Integration Design
- **Authentication**: Reads `DEAPI_API_KEY` on the server only (`Authorization: Bearer <token>`). Never exposed to browser clients or logs.
- **Model Discovery (`providers/deapi_client.py`)**: Queries `GET /api/v2/models?limit=50&filter[inference_types]=img2video` with pagination and TTL caching, dynamically reading `info.limits`, `info.features`, and `info.defaults`.
- **Parameter Snapping**: Clamps `width`/`height` to `dimension_multiple`/`resolution_step`, `max_pixels`, and `max_ratio`; clamps `frames`, `fps`, `steps`, and `guidance` strictly to model bounds; drops unsupported fields automatically.
- **Real Estate Prompt Layer (`services/prompts.py`)**: Applies 8 architectural presets (`Cinematic Room Reveal`, `Slow Dolly In`, `Smooth Pan`, `Luxury Property Showcase`, `Architectural Walkthrough`, `Exterior Reveal`, `Garden & Landscape Reveal`, `Static Cinematic Motion`) plus structural geometry preservation constraints.
- **Polling & Error Handling**: Polls `GET /api/v2/jobs/{request_id}`, persists real `remote_request_id` and `remote_progress` to SQLite, handles `401/402/403/404/413/422` (`insufficient_balance` + field errors), automatically retries `410 model_retired` using `replacement` when provided, honors `429` rate-limit headers (`X-RateLimit-Type`, `Retry-After`), and streams finished MP4s locally before remote URL expiration.
