from typing import Dict, List, Optional

DEFAULT_NEGATIVE_PROMPT: str = (
    "blurry, warped walls, bent doorframes, distorted architecture, flickering furniture, "
    "hallucinated objects, sudden camera cuts, artificial oversaturation, jitter, people, text watermark"
)

GLOBAL_WALKTHROUGH_STYLE: str = (
    "photorealistic architectural real estate cinematography, steady gimbal stabilization, "
    "natural balanced interior/exterior lighting, preserve exact room geometry, walls, windows, "
    "flooring, and furniture layout with no morphing or added objects"
)

REAL_ESTATE_PRESETS: List[Dict[str, str]] = [
    {
        "id": "luxury_room_reveal",
        "name": "Luxury Room Reveal",
        "description": "Slow zoom-in with subtle horizontal movement unveiling architectural depth.",
        "motion_prompt": "smooth cinematic luxury room reveal gliding gently inward with subtle horizontal sweep",
    },
    {
        "id": "elegant_interior_showcase",
        "name": "Elegant Interior Showcase",
        "description": "Gentle zoom-out revealing more of the room layout and composition.",
        "motion_prompt": "elegant interior showcase camera pulling smoothly back to reveal full room proportions and finishes",
    },
    {
        "id": "architectural_focus",
        "name": "Architectural Focus",
        "description": "Controlled upward movement emphasizing ceiling lines and structural details.",
        "motion_prompt": "controlled architectural showcase gliding steadily upward and inward across structural details",
    },
    {
        "id": "living_room_cinematic",
        "name": "Living Room Cinematic",
        "description": "Slow diagonal movement with subtle zoom across seating and sightlines.",
        "motion_prompt": "slow diagonal Steadicam living room glide with subtle forward zoom and natural lighting",
    },
    {
        "id": "kitchen_showcase",
        "name": "Kitchen Showcase",
        "description": "Gentle horizontal pan highlighting islands, cabinetry, and countertops.",
        "motion_prompt": "silky horizontal kitchen pan gliding smoothly across islands, appliances, and cabinetry",
    },
    {
        "id": "bedroom_showcase",
        "name": "Bedroom Showcase",
        "description": "Slow zoom-in with calm, stable framing centered on the primary suite.",
        "motion_prompt": "calm slow forward dolly into primary bedroom preserving balanced natural composition",
    },
    {
        "id": "exterior_property_reveal",
        "name": "Exterior Property Reveal",
        "description": "Smooth zoom-out emphasizing the full building facade and curb appeal.",
        "motion_prompt": "composed exterior real estate reveal pulling back smoothly to showcase facade and architecture",
    },
    {
        "id": "garden_landscape",
        "name": "Garden & Landscape",
        "description": "Gentle pan across outdoor landscaping, patios, pools, and foliage.",
        "motion_prompt": "tranquil outdoor garden and landscape pan drifting gently across greenery and patio spaces",
    },
    {
        "id": "static_cinematic",
        "name": "Static Cinematic",
        "description": "Minimal tripod-like movement with a very subtle breathing zoom.",
        "motion_prompt": "tripod-stabilized framing with subtle minimal atmospheric zoom and zero geometry drift",
    },
    {
        "id": "custom_movement",
        "name": "Custom Movement",
        "description": "User-controlled zoom direction, intensity, pan path, speed, and framing.",
        "motion_prompt": "smooth architectural camera motion following custom configured pan and zoom trajectory",
    },
]

_PRESET_MAP: Dict[str, Dict[str, str]] = {p["id"]: p for p in REAL_ESTATE_PRESETS}
_LEGACY_PRESET_ALIASES: Dict[str, str] = {
    "cinematic_room_reveal": "luxury_room_reveal",
    "luxury_property_showcase": "luxury_room_reveal",
    "slow_dolly_in": "bedroom_showcase",
    "smooth_pan": "kitchen_showcase",
    "architectural_walkthrough": "architectural_focus",
    "exterior_reveal": "exterior_property_reveal",
    "garden_landscape_reveal": "garden_landscape",
    "static_cinematic_motion": "static_cinematic",
}


def list_real_estate_presets() -> List[Dict[str, str]]:
    """Returns all supported real estate motion presets."""
    return [dict(p) for p in REAL_ESTATE_PRESETS]


def get_preset_by_id(preset_id: Optional[str]) -> Dict[str, str]:
    """Resolves a preset dictionary by ID (or legacy alias), defaulting to luxury_room_reveal."""
    if preset_id:
        mapped = _LEGACY_PRESET_ALIASES.get(preset_id, preset_id)
        if mapped in _PRESET_MAP:
            return _PRESET_MAP[mapped]
    return REAL_ESTATE_PRESETS[0]


def get_camera_motion_by_index(index: int) -> str:
    """Returns a continuous camera motion description by scene index."""
    return REAL_ESTATE_PRESETS[index % len(REAL_ESTATE_PRESETS)]["motion_prompt"]


def enhance_real_estate_prompt(
    preset_id: Optional[str] = None,
    custom_prompt: Optional[str] = None,
    scene_index: int = 0,
    total_scenes: int = 1,
) -> str:
    """
    Real Estate Prompt Enhancement Layer:
    Combines the selected motion preset, optional user instructions, scene continuity index,
    and strict architectural fidelity rules tailored for DeAPI image-to-video generation.
    """
    mapped_id = _LEGACY_PRESET_ALIASES.get(preset_id, preset_id) if preset_id else None
    preset = _PRESET_MAP.get(mapped_id) if mapped_id else None
    motion_instruction = preset["motion_prompt"] if preset else get_camera_motion_by_index(scene_index)

    parts: List[str] = [
        f"Real estate tour scene {scene_index + 1} of {max(1, total_scenes)}: {motion_instruction}."
    ]
    if custom_prompt and custom_prompt.strip():
        parts.append(f"Scene direction: {custom_prompt.strip().rstrip('.')}.")
    parts.append(f"{GLOBAL_WALKTHROUGH_STYLE}.")
    return " ".join(parts)


def build_clip_prompt(
    index: int,
    total_images: int = 1,
    motion_hint: Optional[str] = None,
    preset_id: Optional[str] = None,
    custom_prompt: Optional[str] = None,
) -> str:
    """
    Backward-compatible wrapper that produces a coherent, architectural-preserving prompt
    from either preset/custom_prompt or legacy motion_hint.
    """
    effective_custom = custom_prompt if (custom_prompt and custom_prompt.strip()) else motion_hint
    return enhance_real_estate_prompt(
        preset_id=preset_id,
        custom_prompt=effective_custom,
        scene_index=index,
        total_scenes=total_images,
    )
