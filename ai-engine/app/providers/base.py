import asyncio
import json
from typing import Protocol

import httpx
from pydantic import ConfigDict, JsonValue, TypeAdapter, ValidationError, create_model


class ProviderError(Exception):
    """Safe message suitable for a job response."""


class LLMProvider(Protocol):
    async def label_frames(self, frames: list[bytes], prompt: str, schema: dict) -> dict: ...
    async def rank(self, items: list[dict], instructions: str) -> list[dict]: ...
    async def write(self, task: str, context: dict, style: str) -> dict: ...


def schema_type(schema):
    """Compile the supported JSON schema subset. Reject unsupported constraints."""
    if not isinstance(schema, dict):
        raise TypeError("Invalid output schema")
    kind = schema.get("type")
    allowed = {"type", "description", "title"}
    primitives = {"string": str, "integer": int, "number": float, "boolean": bool}
    if kind == "array":
        allowed.add("items")
        target = list[schema_type(schema["items"])]
    elif kind == "object":
        allowed.update(("properties", "required", "additionalProperties"))
        properties = schema.get("properties", {})
        required = set(schema.get("required", []))
        if not required.issubset(properties):
            raise ValueError("Unknown required property")
        fields = {name: (schema_type(prop), ... if name in required else None)
                  for name, prop in properties.items()}
        extra = schema.get("additionalProperties", True)
        if not isinstance(extra, bool):
            raise ValueError("Unsupported additionalProperties")
        target = create_model("LabelOutput", __config__=ConfigDict(
            extra="allow" if extra else "forbid", strict=True), **fields)
    else:
        target = primitives[kind]
    if schema.keys() - allowed:
        raise ValueError("Unsupported output schema constraint")
    return target


class JsonProvider:
    def timeout_for(self, operation: str) -> float:
        return 60.0

    async def generate(self, operation, prompt, frames, schema):
        raise NotImplementedError

    async def validated(self, operation, prompt, frames, schema, adapter, *, timeout: float | None = None):
        limit = timeout if timeout is not None else self.timeout_for(operation)
        for attempt in range(2):
            try:
                async with asyncio.timeout(limit):
                    raw = await self.generate(operation, prompt, frames, schema)
                value = adapter.validate_json(raw, strict=True)
                return adapter.dump_python(value, mode="json", exclude_unset=True)
            except ValidationError as exc:
                if attempt:
                    raise ProviderError("Invalid JSON output after one retry") from None
                detail = exc.errors()[0].get("msg", "schema mismatch") if exc.errors() else "schema mismatch"
                prompt += f"\nFix validation error ({detail}). Return only valid JSON matching every schema constraint."
            except (ValueError, KeyError, IndexError, TypeError):
                if attempt:
                    raise ProviderError("Invalid JSON output after one retry") from None
                prompt += "\nReturn only JSON matching the requested schema."
            except (httpx.HTTPError, TimeoutError):
                raise ProviderError("Provider request failed or timed out") from None

    async def label_frames(self, frames, prompt, schema, adapter=None):
        if schema.get("type") != "object":
            raise ValueError("Label output must be an object")
        if adapter is None:
            adapter = TypeAdapter(schema_type(schema))
        return await self.validated("label_frames", prompt, frames, schema, adapter)

    async def rank(self, items, instructions):
        return await self.validated("rank", json.dumps([instructions, items]), [],
                                    {"type": "array", "items": {"type": "object"}},
                                    TypeAdapter(list[dict[str, JsonValue]]))

    async def write(self, task, context, style):
        return await self.validated("write", json.dumps([task, context, style]), [],
                                    {"type": "object"}, TypeAdapter(dict[str, JsonValue]))
