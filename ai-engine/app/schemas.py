from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, JsonValue, model_validator


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CacheContext(StrictModel):
    videoHash: str = Field(pattern=r"^[a-fA-F0-9]{64}$")
    timestamp: float = Field(ge=0, allow_inf_nan=False)
    promptVersion: str = Field(min_length=1)


class Params(StrictModel):
    cache: CacheContext | None = None


class Label(Params):
    prompt: str = Field(min_length=1)
    output_schema: dict = Field(alias="schema")


class Rank(Params):
    items: list[dict[str, JsonValue]]
    instructions: str = Field(min_length=1)


class Write(Params):
    task: str = Field(min_length=1)
    context: dict[str, JsonValue]
    style: str


class Request(StrictModel):
    videoId: str = Field(min_length=1, max_length=128)
    paths: list[str] = Field(default_factory=list, max_length=8)


class LabelJob(Request):
    type: Literal["label_frames"]
    params: Label

    @model_validator(mode="after")
    def require_frames(self):
        if not self.paths:
            raise ValueError("Supply at least one keyframe")
        return self


class RankJob(Request):
    type: Literal["rank"]
    params: Rank


class WriteJob(Request):
    type: Literal["write"]
    params: Write


class MediaJob(Request):
    type: Literal["transcribe", "scenes"]
    paths: list[str] = Field(min_length=1, max_length=1)
    params: StrictModel = Field(default_factory=StrictModel)


Seconds = Annotated[float, Field(ge=0, allow_inf_nan=False)]


class Word(StrictModel):
    w: str = Field(min_length=1)
    s: Seconds
    e: Seconds
    c: float = Field(ge=0, le=1, allow_inf_nan=False)

    @model_validator(mode="after")
    def ordered(self):
        if self.e < self.s:
            raise ValueError("Word ends before its start")
        return self


class SignalParams(StrictModel):
    words: list[Word] | None = None
    chat: list[Seconds] | None = None


class SignalJob(Request):
    type: Literal["signals"]
    paths: list[str] = Field(min_length=2, max_length=2, description="Ingest WAV, then proxy MP4")
    params: SignalParams


class CandidateWindow(StrictModel):
    start: Seconds
    end: Seconds
    score: float | None = Field(default=None, ge=0, le=1, allow_inf_nan=False)

    @model_validator(mode="after")
    def ordered(self):
        if self.end <= self.start:
            raise ValueError("Expected a nonempty candidate window")
        return self


class VisionParams(StrictModel):
    windows: list[CandidateWindow]
    maxFrames: int | None = Field(default=None, ge=1, le=160, strict=True)
    allowPartial: bool = Field(default=False, strict=True)
    provider: Literal["ollama", "gemini"] | None = None
    useOllamaOnly: bool = Field(default=False, strict=True)


class VisionJob(Request):
    type: Literal["vision_labels"]
    paths: list[str] = Field(min_length=1, max_length=1)
    params: VisionParams


JobRequest = Annotated[LabelJob | RankJob | WriteJob | MediaJob | SignalJob | VisionJob, Field(discriminator="type")]


class Accepted(BaseModel):
    jobId: UUID


class Status(BaseModel):
    state: Literal["queued", "running", "completed", "failed", "cancelled"]
    progress: int
    result: dict | list | None = None
    error: str | None = None
    designation: Literal["AI SUGGESTED"] | None = None


class ProviderHealth(BaseModel):
    status: Literal["available", "unconfigured", "unavailable"]
    availableModels: list[str]
    configuredModels: dict[str, str | None]


class Health(BaseModel):
    providers: dict[str, ProviderHealth]
    gpuMemoryMiB: dict[str, int] | None
    gpuLock: Literal["idle", "busy", "recovery_required", "unavailable"] | None = None
    ollamaReachable: bool | None = None
