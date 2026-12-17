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
        "id": "cinematic_room_reveal",
        "name": "Cinematic Room Reveal",
        "description": "Gentle forward-and-side reveal opening up the full room depth and focal features.",
        "motion_prompt": "smooth cinematic room reveal gliding gently inward while unveiling architectural sightlines and depth",
    },
    {
        "id": "slow_dolly_in",
        "name": "Slow Dolly In",
        "description": "Steady linear forward push drawing viewers naturally toward the centerpiece of the room.",
        "motion_prompt": "slow controlled forward Steadicam dolly moving steadily into the space toward the focal area",
    },
    {
        "id": "smooth_pan",
        "name": "Smooth Pan",
        "description": "Graceful horizontal pan sweeping across wide open living spaces, kitchens, or views.",
        "motion_prompt": "silky horizontal panoramic camera pan smoothly sweeping across the breadth of the space",
    },
    {
        "id": "luxury_property_showcase",
        "name": "Luxury Property Showcase",
        "description": "Refined editorial glide highlighting natural textures, finishes, and ambient lighting.",
        "motion_prompt": "refined luxury property showcase camera glide highlighting architectural finishes, fixtures, and natural light",
    },
    {
        "id": "architectural_walkthrough",
        "name": "Architectural Walkthrough",
        "description": "Continuous eye-level tour motion connecting hallways, doorways, and open floor plans.",
        "motion_prompt": "continuous eye-level architectural walkthrough tour gliding smoothly through the floor plan",
    },
    {
        "id": "exterior_reveal",
        "name": "Exterior Reveal",
        "description": "Elevated, composed curb-appeal approach showcasing facade lines, roofing, and entryway.",
        "motion_prompt": "composed exterior real estate reveal approaching the property facade smoothly to showcase architecture and curb appeal",
    },
    {
        "id": "garden_landscape_reveal",
        "name": "Garden & Landscape Reveal",
        "description": "Breezy, tranquil outdoor glide revealing patios, pools, landscaping, and foliage.",
        "motion_prompt": "tranquil outdoor landscape reveal drifting gently across garden greenery, patio seating, and natural surroundings",
    },
    {
        "id": "static_cinematic_motion",
        "name": "Static Cinematic Motion",
        "description": "Minimal, tripod-like micro-drift with subtle ambient light shimmer and zero geometry shift.",
        "motion_prompt": "virtually locked-off tripod cinematic framing with subtle atmospheric micro-motion and soft natural light shimmer",
    },
]

_PRESET_MAP: Dict[str, Dict[str, str]] = {p["id"]: p for p in REAL_ESTATE_PRESETS}


def list_real_estate_presets() -> List[Dict[str, str]]:
    """Returns all supported real estate motion presets."""
    return [dict(p) for p in REAL_ESTATE_PRESETS]


def get_preset_by_id(preset_id: Optional[str]) -> Dict[str, str]:
    """Resolves a preset dictionary by ID, defaulting to cinematic_room_reveal."""
    if preset_id and preset_id in _PRESET_MAP:
        return _PRESET_MAP[preset_id]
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
    preset = _PRESET_MAP.get(preset_id) if preset_id else None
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
