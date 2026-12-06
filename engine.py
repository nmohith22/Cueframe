"""Generate subtitles on the video's presentation timeline, in seconds."""
import os
import subprocess
from functools import lru_cache
from pathlib import Path

import av
import ctranslate2
import imageio_ffmpeg
import numpy as np
import sentencepiece
from faster_whisper import WhisperModel
from huggingface_hub import snapshot_download

ROOT = Path(__file__).resolve().parent
LANGUAGES = {"en": ("en", "eng"), "es": ("es", "spa"), "ja": ("ja", "jpn"), "ko": ("ko", "kor")}
RATE = 16000
MAX_SECONDS = 4 * 3600
FORMATS = "mov,matroska,webm,avi,mpeg,mpegts,ogg,wav,mp3,flac,aac"


def model_files(repo, revision, files):
    options = dict(repo_id=repo, revision=revision, cache_dir=ROOT / ".models", allow_patterns=files)
    try:
        directory = Path(snapshot_download(**options, local_files_only=True))
        if all((directory / name).is_file() for name in files):
            return directory
    except FileNotFoundError:
        pass
    return Path(snapshot_download(**options))


@lru_cache(maxsize=1)
def recognizer():
    path = model_files("Systran/faster-whisper-small", "536b0662742c02347bc0e980a01041f333bce120",
                       ["model.bin", "config.json", "vocabulary.txt", "tokenizer.json"])
    return WhisperModel(str(path), device="cpu", compute_type="int8", cpu_threads=min(os.cpu_count() or 1, 8))


@lru_cache(maxsize=1)
def translator():
    path = model_files("gn64/M2M100_418M_CTranslate2", "18e406c615ef2991fa74d53734bf66b0a6b10cb4",
                       ["model.bin", "config.json", "shared_vocabulary.json", "sentencepiece.bpe.model"])
    return (ctranslate2.Translator(str(path), device="cpu", compute_type="int8", intra_threads=min(os.cpu_count() or 1, 8)),
            sentencepiece.SentencePieceProcessor(model_file=str(path / "sentencepiece.bpe.model")))


def translate(lines, source, target):
    if source == target or not lines:
        return lines
    model, tokenizer = translator()
    inputs = [[f"__{source}__", *tokenizer.encode(line, out_type=str), "</s>"] for line in lines]
    outputs = model.translate_batch(inputs, target_prefix=[[f"__{target}__"] for _ in lines], beam_size=4)
    return [tokenizer.decode(result.hypotheses[0][1:]).strip() for result in outputs]


def extract_audio(media, pcm, source):
    options = {"protocol_whitelist": "file", "format_whitelist": FORMATS}
    with av.open(str(media), options=options) as container:
        streams = list(container.streams.audio)
        if not streams:
            raise ValueError("This file has no audio track.")
        preferred = [s for s in streams if s.metadata.get("language", "").lower() in LANGUAGES.get(source, ())]
        stream = (preferred or [s for s in streams if s.disposition & av.stream.Disposition.default] or streams)[0]
        index = stream.index
        language = next((key for key, tags in LANGUAGES.items() if stream.metadata.get("language") in tags), None)
    # Preserve audio PTS against media zero, including delayed audio tracks and midstream gaps.
    command = [imageio_ffmpeg.get_ffmpeg_exe(), "-nostdin", "-v", "error", "-protocol_whitelist", "file",
               "-format_whitelist", FORMATS, "-copyts", "-start_at_zero", "-i", str(media),
               "-map", f"0:{index}", "-af", f"aresample={RATE}:async=1:first_pts=0",
               "-ac", "1", "-t", str(MAX_SECONDS + 1), "-f", "s16le", "-y", str(pcm)]
    result = subprocess.run(command, capture_output=True, timeout=1800)
    if result.returncode or not pcm.stat().st_size:
        raise ValueError("Could not decode the audio. Try a playable MP4, WebM, or MKV file.")
    if pcm.stat().st_size > MAX_SECONDS * RATE * 2:
        raise ValueError("Choose a recording under four hours.")
    return language


def chunks(samples):
    start = 0
    while start < len(samples):
        end = min(start + 120 * RATE, len(samples))
        if end < len(samples):
            # ponytail: a continuous speech passage may split at the quietest 40 ms;
            # overlapping inference with word deduplication would handle that case.
            window = samples[end - 5 * RATE:end].reshape(-1, 640).astype(np.float32)
            end += int(np.argmin(np.mean(window * window, axis=1))) * 640 + 320 - 5 * RATE
        yield start / RATE, samples[start:end].astype(np.float32) / 32768
        start = end


def timed_lines(segments, base):
    result = []
    for segment in segments:
        group = []
        def flush():
            if group:
                text = "".join(w.word for w in group).strip()
                if text and group[-1].end > group[0].start:
                    result.append(dict(start=base + group[0].start, end=base + group[-1].end, text=text))
                group.clear()
        for word in segment.words or ():
            if group and (word.start - group[-1].end > 0.65 or word.end - group[0].start > 6):
                flush()
            group.append(word)
        flush()
    return result


def generate(media, pcm, source, target, emit, stopped):
    emit(status="Aligning the audio track")
    language = extract_audio(media, pcm, source)
    if source != "auto":
        language = source
    emit(status="Loading the speech model")
    model = recognizer()
    samples = np.memmap(pcm, dtype="<i2", mode="r")
    duration = len(samples) / RATE
    try:
        for base, audio in chunks(samples):
            if stopped.is_set():
                return
            emit(status="Listening for speech", progress=base / duration)
            # Keep short speech padding. Whisper can otherwise place the first word
            # half a second into the silence before each line.
            segments, info = model.transcribe(audio, language=language, word_timestamps=True,
                                              vad_filter=True, vad_parameters={"min_silence_duration_ms": 450,
                                                                               "speech_pad_ms": 75},
                                              condition_on_previous_text=False)
            for segment in segments:
                if stopped.is_set():
                    return
                cues = timed_lines([segment], base)
                if not cues:
                    continue
                language = language or info.language
                if language not in LANGUAGES:
                    raise ValueError("The detected language is outside the four supported languages. Choose the spoken language.")
                if language != target:
                    emit(status="Translating speech", progress=min(1, (base + segment.start) / duration))
                    for cue, text in zip(cues, translate([c["text"] for c in cues], language, target), strict=True):
                        cue["text"] = text
                emit(cues=cues, language=language, progress=min(1, (base + segment.end) / duration))
    finally:
        del samples
