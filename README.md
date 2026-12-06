# Cueframe

Cueframe makes subtitles from a video's audio on your computer. It supports English, Spanish, Japanese, and Korean. To watch a Japanese show with English subtitles, choose English as the subtitle language and open the video. Cueframe detects the spoken language and keeps the captions in sync when you seek or change playback speed.

## Getting started

On Windows, install 64-bit Python 3.12 and double-click **Start Cueframe.cmd**. Keep that window open while you watch. The first run installs the dependencies. The speech and translation models download the first time you need them, about 1 GB altogether.

On macOS or Linux, run these commands from the project folder.

```sh
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python server.py --open
```

Choose **Try the timing clip** for a quick demo, or **Open video** for your own file. You can save the result as an SRT file, import an SRT or VTT you already have, or use **Find subtitles** to search OpenSubtitles.

## Videos in your browser

Open **Browser tools** in the player for Chrome extension and Tampermonkey setup. On a video page, choose **Connect video**, generate the subtitles, then apply them to the page. Some streaming sites only expose short clips for capture. DRM-protected video needs a matching local file or subtitle track.

## License

Cueframe uses the [MIT license](LICENSE). The bundled Instrument Sans font has its [own license](web/InstrumentSans-LICENSE.txt).
