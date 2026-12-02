"""The image-generation tool exposed to local chat models."""
from __future__ import annotations

import json
import math
from typing import Any


CHAT_IMAGE_SIZE = 512
IMAGE_MODEL_PRIORITY = ("sana-sprint", "moss-hades", "z-image-turbo", "4b", "4b-lora", "9b", "9b-lora", "kromoss-opd-dmd2", "klein-4b-mlx")
IMAGE_TOOL = {
    "type": "function",
    "function": {
        "name": "generate_image",
        "description": (
            "Create an image and attach it to this chat. Call this when the user asks to make a picture, "
            "illustration, or other visual. Apply details established earlier in the conversation. "
            "Answer normally when the user is discussing an image or asks for a text response."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "prompt": {"type": "string", "description": "A concrete, self-contained visual description of the image."},
            },
            "required": ["prompt"],
            "additionalProperties": False,
        },
    },
}

INSPECT_IMAGE_TOOL = {
    "type": "function",
    "function": {
        "name": "inspect_image",
        "description": (
            "View an image from this conversation using vision. Call this ONLY when the user "
            "explicitly asks to look at, critique, describe, or answer questions about an image "
            "generated or shared in this chat. Do not call this automatically after generating an image."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "image_name": {
                    "type": "string",
                    "description": "Optional filename of a specific image from the chat. Omit to inspect the most recent image.",
                },
            },
            "additionalProperties": False,
        },
    },
}


def chat_image_overrides(settings: Any) -> dict[str, Any]:
    if settings is None:
        return {}
    if not isinstance(settings, dict) or set(settings) - {
        "width", "height", "steps", "guidance", "seed", "batchSize", "loras", "referenceImages", "useMessageImage", "promptSuffix",
    }:
        raise ValueError("Choose valid image settings for this chat.")
    for key, value in settings.items():
        if key == "promptSuffix":
            if not isinstance(value, str) or len(value) > 2000:
                raise ValueError("Image prompt additions must contain at most 2,000 characters.")
        elif key == "loras":
            if not isinstance(value, list) or len(value) > 4:
                raise ValueError("Choose up to four image adapters.")
        elif key == "referenceImages":
            if not isinstance(value, list) or len(value) > 4 or any(not isinstance(name, str) for name in value):
                raise ValueError("Choose up to four saved reference images.")
        elif key == "useMessageImage":
            if type(value) is not bool:
                raise ValueError("Choose whether to use the image attached to the message.")
        elif key == "batchSize":
            if type(value) is not int or not 1 <= value <= 4:
                raise ValueError("Choose between one and four images per render.")
        elif key == "guidance":
            if type(value) not in (int, float) or not 0 <= value <= 20 or not math.isfinite(value):
                raise ValueError("Image guidance must be a valid number.")
        elif type(value) is not int or not (0 if key == "seed" else 1) <= value <= 2_147_483_647:
            raise ValueError(f"Image {key} must be a valid whole number.")
    if len(settings.get("referenceImages", [])) + int(settings.get("useMessageImage", False)) > 4:
        raise ValueError("Choose up to four reference images in total.")
    return settings


def image_tool_prompt(calls: list[dict[str, Any]]) -> str:
    if len(calls) != 1 or calls[0].get("type") != "function":
        raise ValueError("Chat can start one image render per response. Set the batch size in Chat settings to generate more images.")
    function = calls[0]["function"]
    if function.get("name") != IMAGE_TOOL["function"]["name"]:
        raise ValueError("The chat model requested an unavailable tool.")
    try:
        args = json.loads(function["arguments"])
    except (KeyError, TypeError, ValueError) as error:
        raise ValueError("The chat model sent incomplete image instructions. Retry the response.") from error
    if not isinstance(args, dict) or set(args) - {"prompt"}:
        raise ValueError("The chat model sent unsupported image instructions.")
    prompt = args.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 2000:
        raise ValueError("The image description must contain between 1 and 2,000 characters.")
    return prompt.strip()


def inspect_image_tool_name(calls: list[dict[str, Any]]) -> str | None:
    for call in calls:
        if call.get("type") != "function":
            continue
        function = call.get("function") or {}
        if function.get("name") != INSPECT_IMAGE_TOOL["function"]["name"]:
            continue
        try:
            args = json.loads(function.get("arguments") or "{}")
        except (TypeError, ValueError):
            args = {}
        name = args.get("image_name") if isinstance(args, dict) else None
        return name.strip() if isinstance(name, str) and name.strip() else ""
    return None
