// ==UserScript==
// @name         Cueframe — subtitle this video
// @version      1.0.0
// @description  Generate and translate subtitles with your local Cueframe player.
// @namespace    cueframe.local
// @match        https://*/*
// @match        http://*/*
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// ==/UserScript==
(() => {
  "use strict";
  const local = "http://127.0.0.1:8765";
  if (location.origin === local) return;
  const languages = { en: "English", es: "Spanish", ja: "Japanese", ko: "Korean" };
  function show() {
    const existing = document.querySelector("dialog[data-cueframe-panel]");
    if (existing) {
      existing.dispatchEvent(new Event("cueframe-refresh"));
      if (existing.isConnected) {
        existing.showModal();
        return;
      }
    }
    const videos = Array.from(document.querySelectorAll("video"));
    if (!videos.length && window !== window.top) return;
    const host = document.createElement("dialog");
    host.dataset.cueframePanel = "";
    const root = document.createElement("section");
    host.append(root);
    const shadow = root.attachShadow({ mode: "open" });
    shadow.innerHTML =
      '<style>:host{all:initial}*{box-sizing:border-box}section{width:min(350px,75vw);background:#202623;color:#f1f3ea;font:15px/1.45 system-ui;padding:18px}h2{font-size:22px;margin:0}p{margin:10px 0;color:#c3cfc5}button,select{font:inherit;border:1px solid #6c786e;border-radius:4px;background:#29322c;color:#fff;padding:7px 9px;margin:5px 4px 0 0}button{cursor:pointer}select{width:100%}.go{background:#f7c771;color:#241f17}.close{float:right;margin:0}label{display:block;margin-top:9px}button:focus-visible,select:focus-visible{outline:2px solid #f7c771;outline-offset:2px}</style><section><button class="close" aria-label="Close">×</button><h2>Cueframe</h2><p role="status"></p></section>';
    const section = shadow.querySelector("section"),
      note = shadow.querySelector("p");
    shadow.querySelector(".close").onclick = () => host.close();
    host.style.cssText =
      "padding:0;border:1px solid #66736a;border-radius:8px;background:#202623;max-width:95vw";
    document.documentElement.append(host);
    host.showModal();
    const notify = (text) => {
      note.textContent = text;
    };
    if (!videos.length) {
      notify("No video found in this frame. Start the video or open the embedded player in its own tab.");
      host.onclose = () => host.remove();
      return;
    }
    const choose = document.createElement("select");
    choose.setAttribute("aria-label", "Video to subtitle");
    videos.forEach((v, i) =>
      choose.add(
        new Option("Video " + (i + 1) + (v.duration ? " · " + Math.round(v.duration) + " s" : ""), i),
      ),
    );
    choose.value = String(
      videos.indexOf(
        videos.find((v) => !v.paused) ||
          videos.reduce((a, b) => (a.clientWidth * a.clientHeight >= b.clientWidth * b.clientHeight ? a : b)),
      ),
    );
    if (videos.length > 1) section.append(choose);
    const selected = () => videos[Number(choose.value)];
    host.addEventListener("cueframe-refresh", () => {
      const current = Array.from(document.querySelectorAll("video"));
      if (videos.length !== current.length || videos.some((v, i) => v !== current[i])) {
        disconnect();
        host.remove();
      }
    });
    function button(text, action, primary = false) {
      const b = document.createElement("button");
      b.textContent = text;
      b.onclick = action;
      if (primary) b.className = "go";
      section.append(b);
      return b;
    }
    notify("Open the local player to generate subtitles for this video.");
    let peer,
      port,
      readyHandler,
      cleanup,
      download,
      capturing = false,
      clipEnd = null;
    function disconnect() {
      download?.abort();
      if (readyHandler) window.removeEventListener("message", readyHandler);
      cleanup?.();
      cleanup = null;
      port?.postMessage({ kind: "closed" });
      port?.close();
      port = null;
    }
    const connect = button(
      "Connect video",
      () => {
        disconnect();
        const v = selected(),
          src = v.currentSrc,
          title = document.title;
        if (!src && !v.srcObject) return notify("Start the video, then connect again.");
        peer = window.open(
          local + "/#peer=" + encodeURIComponent(location.origin),
          "_blank",
          "popup,width=1000,height=800",
        );
        if (!peer) return notify("Allow the Cueframe popup, then connect again.");
        notify("Connecting to the player. Keep Cueframe running on this computer.");
        const invalidate = () => {
          disconnect();
          for (const t of v.textTracks)
            if (t.label.startsWith("Cueframe · ")) {
              t.mode = "hidden";
              for (const c of Array.from(t.cues || [])) t.removeCue(c);
              t.mode = "disabled";
            }
          notify("The video source changed. Connect the new video.");
        };
        v.addEventListener("emptied", invalidate, { once: true });
        cleanup = () => v.removeEventListener("emptied", invalidate);
        readyHandler = async (event) => {
          if (
            event.source !== peer ||
            event.origin !== local ||
            event.data?.kind !== "cueframe-ready" ||
            !event.ports[0]
          )
            return;
          window.removeEventListener("message", readyHandler);
          const link = event.ports[0];
          port = link;
          clipEnd = null;
          link.onmessage = ({ data }) => {
            if (
              data.kind !== "track" ||
              !Array.isArray(data.cues) ||
              !languages[data.language] ||
              v.currentSrc !== src
            )
              return;
            const label = "Cueframe · " + languages[data.language];
            const track =
              Array.from(v.textTracks).find((t) => t.label === label) ||
              v.addTextTrack("subtitles", label, data.language);
            for (const t of v.textTracks) if (t !== track && t.mode === "showing") t.mode = "disabled";
            track.mode = "showing";
            for (const cue of Array.from(track.cues || [])) {
              if (!data.clip || (cue.endTime > data.base && cue.startTime < clipEnd)) track.removeCue(cue);
            }
            for (const c of data.cues)
              if (
                Number.isFinite(c.start) &&
                Number.isFinite(c.end) &&
                c.end > c.start &&
                typeof c.text === "string"
              ) {
                track.addCue(
                  new VTTCue(
                    c.start,
                    c.end,
                    c.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
                  ),
                );
              }
            notify("Subtitles are on. Play the video to watch.");
            host.close();
          };
          notify("Connected. Generate subtitles in the Cueframe window.");
          const transfer = new AbortController();
          download = transfer;
          try {
            if (!/^(https?:|blob:)/.test(src) || v.mediaKeys || v.duration === Infinity) throw Error();
            const response = await fetch(src, { signal: transfer.signal });
            if (
              !response.ok ||
              Number(response.headers.get("content-length")) > 4 * 1024 ** 3 ||
              /mpegurl|dash\+xml|text\/html/i.test(response.headers.get("content-type") || "")
            )
              throw Error();
            const blob = await response.blob();
            if (!blob.size || port !== link) throw Error();
            const name = decodeURIComponent(new URL(src).pathname.split("/").pop() || "Page video").slice(
              -180,
            );
            link.postMessage({ kind: "source", title, file: new File([blob], name, { type: blob.type }) });
          } catch {
            if (port !== link || transfer.signal.aborted) return;
            const text =
              "The site does not expose a readable video file. Open the matching file in Cueframe, or return to the page and prepare a 30-second clip if supported.";
            link.postMessage({ kind: "note", title, text });
            notify(text);
          }
        };
        window.addEventListener("message", readyHandler);
      },
      true,
    );
    const capture = button("Prepare next 30 seconds", async () => {
      const v = selected(),
        link = port;
      if (!link || !peer || peer.closed) return notify("Connect the video first.");
      if (capturing) return;
      if (
        !v.captureStream ||
        !window.MediaRecorder ||
        !Number.isFinite(v.duration) ||
        !v.seekable.length ||
        v.mediaKeys
      ) {
        return notify("This video cannot be recorded here. Open the matching file in Cueframe.");
      }
      const base = v.currentTime,
        rate = v.playbackRate;
      if (base >= v.duration - 0.2) return notify("Seek to an earlier part of the video.");
      let stream,
        recorder,
        timer,
        moved = false,
        failed = false;
      const fragments = [];
      const stop = () => {
        if (recorder?.state === "recording") recorder.stop();
      };
      const interrupted = () => {
        failed = true;
        stop();
      };
      const tick = () => {
        if (v.currentTime >= Math.min(base + 30, v.duration)) stop();
      };
      try {
        download?.abort();
        capturing = true;
        choose.disabled = connect.disabled = capture.disabled = true;
        v.pause();
        v.playbackRate = 1;
        stream = v.captureStream();
        const tracks = stream.getAudioTracks();
        if (!tracks.length) throw Error("The browser did not expose an audio track.");
        recorder = new MediaRecorder(new MediaStream(tracks), { mimeType: "audio/webm;codecs=opus" });
        const finished = new Promise((resolve, reject) => {
          recorder.onstop = resolve;
          recorder.onerror = () => reject(Error("Audio capture failed."));
        });
        recorder.ondataavailable = (e) => {
          if (e.data.size) fragments.push(e.data);
        };
        await v.play();
        moved = true;
        const start = v.currentTime,
          wall = performance.now();
        recorder.start();
        host.close();
        for (const event of ["seeking", "waiting", "ratechange"]) v.addEventListener(event, interrupted);
        v.addEventListener("ended", stop);
        v.addEventListener("timeupdate", tick);
        timer = setTimeout(interrupted, 33000);
        await finished;
        const end = v.currentTime,
          elapsed = (performance.now() - wall) / 1000;
        if (failed || Math.abs(elapsed - (end - start)) > 0.35 || !fragments.length || port !== link)
          throw Error("Playback was interrupted. Retry the clip or open the matching file.");
        clipEnd = end;
        link.postMessage({
          kind: "source",
          title: document.title,
          base: start,
          file: new File(fragments, "Page clip.webm", { type: "audio/webm" }),
        });
        notify("Clip ready in Cueframe. Generate subtitles, then apply them to this page.");
        peer.focus();
      } catch (e) {
        notify(e.message + " You can also use a matching local video.");
        if (!host.open) host.showModal();
      } finally {
        clearTimeout(timer);
        stop();
        for (const event of ["seeking", "waiting", "ratechange"]) v.removeEventListener(event, interrupted);
        v.removeEventListener("ended", stop);
        v.removeEventListener("timeupdate", tick);
        stream?.getTracks().forEach((t) => t.stop());
        v.pause();
        v.playbackRate = rate;
        if (moved && port === link) v.currentTime = base;
        choose.disabled = connect.disabled = capture.disabled = capturing = false;
      }
    });
    const offered = document.createElement("div");
    section.append(offered);
    function existingTracks() {
      offered.replaceChildren();
      for (const t of selected().textTracks)
        if (["captions", "subtitles"].includes(t.kind) && !t.label.startsWith("Cueframe")) {
          const b = document.createElement("button");
          b.textContent = "Use page track · " + (t.label || t.language || "Subtitles");
          b.onclick = () => {
            for (const other of selected().textTracks) if (other.mode === "showing") other.mode = "disabled";
            t.mode = "showing";
            host.close();
          };
          offered.append(b);
        }
    }
    existingTracks();
    choose.onchange = () => {
      disconnect();
      existingTracks();
    };
    // Reopen the picker on demand so SPA video replacements are discovered.
    host.addEventListener("close", () => {
      if (!port && !capturing) {
        disconnect();
        host.remove();
      }
    });
    host.addEventListener("cancel", () => {
      if (!videos.includes(selected()) || !selected().isConnected) {
        disconnect();
        host.remove();
      }
    });
  }
  if (typeof GM_registerMenuCommand === "function") GM_registerMenuCommand("Subtitle this video", show);
  else show();
})();
