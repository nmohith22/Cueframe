"""Run with the project Python. Exercises real models and delayed audio PTS."""
import subprocess
import tempfile
from pathlib import Path
from threading import Event

import imageio_ffmpeg
import numpy as np
from engine import ROOT, RATE, chunks, extract_audio, generate, translate


def check():
    with tempfile.TemporaryDirectory() as folder:
        temp = Path(folder)
        media = ROOT / "web/leader.mp4"
        original = temp / "original.pcm"
        events = []
        generate(media, original, "auto", "en", lambda **e: events.append(e), Event())
        cues = [c for e in events for c in e.get("cues", [])]
        assert len(cues) == 3, cues
        errors = [round((cue["start"] - expected) * 1000) for cue, expected in zip(cues, [1,4,7])]
        assert max(map(abs, errors)) <= 200, (errors, cues)
        assert all(0 < c["end"] - c["start"] < 2 for c in cues), cues
        print("Spoken marker onset errors (ms):", errors)

        shifted = temp / "delayed.mkv"
        subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(), "-loglevel", "error", "-i", str(media),
                        "-itsoffset", "1.5", "-i", str(media), "-map", "0:v:0", "-map", "1:a:0",
                        "-c", "copy", str(shifted)], check=True)
        pcm = temp / "delayed.pcm"
        extract_audio(shifted, pcm, "auto")
        positions = [np.flatnonzero(np.abs(np.fromfile(p,dtype="<i2").astype(float)) > 500)[0]
                     for p in (original, pcm)]
        seconds = (positions[1] - positions[0]) / RATE
        assert abs(seconds - 1.5) < 0.06, seconds
        print("Muxed 1.5 s audio delay preserved:", round(seconds,3), "s")
        samples = np.arange(125 * RATE, dtype=np.int16)
        parts = list(chunks(samples))
        assert len(parts) == 2 and round(parts[1][0]*RATE) == len(parts[0][1])
        np.testing.assert_array_equal(np.concatenate([a for _,a in parts])*32768, samples)

        for target, word in (("es","tren"),("ja","駅"),("ko","역")):
            result = translate(["The train is arriving at the station."], "en", target)[0]
            assert word in result.lower(), result
        japanese = translate(["電車が駅に到着します。"], "ja", "en")[0]
        assert "station" in japanese.lower(), japanese
        print("All four subtitle languages passed.")


if __name__ == "__main__":
    check()
