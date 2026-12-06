const $ = (id) => document.getElementById(id);
const video = $("video");
const names = { en: "English", es: "Spanish", ja: "Japanese", ko: "Korean" };
for (const id of ["source", "target"]) {
  for (const [code, name] of Object.entries(names)) $(id).add(new Option(name, code));
}
const api = (path, params, body, signal) =>
  fetch(path + "?" + new URLSearchParams(params), {
    method: "POST",
    headers: { "X-Cueframe": "1" },
    body,
    signal,
  });
let media, objectUrl, job, track, currentRow, bridge, pageOrigin, pageTitle, bridgeClipFile;
let cues = [],
  delay = 0,
  trackLanguage = "en",
  clipBase = 0;
let suggestions = null;
fetch("/health")
  .then((r) => r.json())
  .then((info) => {
    $("suggest-label").hidden = !info.subtitleSearch;
    $("suggest").checked = info.subtitleSearch && localStorage.getItem("cueframe-suggest") === "yes";
  })
  .catch(() => {});
const clock = (seconds) => {
  const whole = Math.max(0, Math.floor(seconds || 0));
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
    .slice(whole >= 3600 ? 0 : 1)
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
};
function timestamp(s) {
  const ms = Math.max(0, Math.round(s * 1000));
  return (
    [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
      .map((n) => String(n).padStart(2, "0"))
      .join(":") +
    "," +
    String(ms % 1000).padStart(3, "0")
  );
}
const status = (message) => {
  $("status").textContent = message;
};
function controls() {
  $("generate").disabled = !media || Boolean(job);
  $("generate").textContent = job ? "Generating…" : "Generate subtitles";
  $("cancel").hidden = !job;
  $("source").disabled = $("target").disabled = Boolean(job);
  $("import").disabled = !media && !bridge;
  for (const id of ["earlier", "later", "export"]) $(id).disabled = !cues.length;
  $("empty").hidden = Boolean(cues.length);
  $("apply").hidden = !bridge || !cues.length;
}
function newTrack() {
  if (track) {
    track.oncuechange = null;
    track.mode = "disabled";
  }
  const label = "Cueframe · " + names[trackLanguage];
  track =
    Array.from(video.textTracks).find((t) => t.label === label) ||
    video.addTextTrack("subtitles", label, trackLanguage);
  track.mode = "showing";
  for (const cue of Array.from(track.cues || [])) track.removeCue(cue);
  track.oncuechange = () => {
    currentRow?.classList.remove("active");
    const index = track.activeCues?.[0]?.id;
    currentRow = index === undefined ? null : $("cues").children[Number(index)];
    currentRow?.classList.add("active");
  };
}
function shifted(cue) {
  return {
    start: Math.max(0, cue.start + delay / 10),
    end: Math.max(0, cue.end + delay / 10),
    text: cue.text,
  };
}
function append(cue, index) {
  const { start, end, text } = shifted(cue);
  if (end > start) {
    const native = new VTTCue(
      start,
      end,
      text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    );
    native.id = String(index);
    track.addCue(native);
  }
  const row = document.createElement("li"),
    button = document.createElement("button");
  const time = document.createElement("span"),
    line = document.createElement("span");
  time.className = "time";
  time.textContent = timestamp(start)
    .slice(start >= 3600 ? 0 : 3, -1)
    .replace(",", ".");
  line.textContent = text;
  button.append(time, line);
  button.onclick = () => {
    video.currentTime = start;
  };
  button.disabled = !media;
  row.append(button);
  $("cues").append(row);
}
function rebuild() {
  $("cues").replaceChildren();
  newTrack();
  cues.forEach(append);
  $("offset").textContent = (delay > 0 ? "+" : "") + (delay / 10).toFixed(1) + " s";
  controls();
}
function cancel() {
  if (!job) return;
  api("/cancel", { job: job.id }).catch(() => {});
  job.controller.abort();
  job = null;
  $("progress").hidden = true;
  controls();
}
function loadMedia(file, base = 0) {
  cancel();
  $("context").textContent = bridge
    ? "Connected to " + new URL(pageOrigin).host + "."
    : "Local video · Subtitles follow the playback clock.";
  const previous = objectUrl;
  media = file;
  clipBase = base;
  cues = [];
  delay = 0;
  for (const previousTrack of video.textTracks)
    if (previousTrack.label.startsWith("Cueframe · ")) {
      previousTrack.mode = "hidden";
      for (const cue of Array.from(previousTrack.cues || [])) previousTrack.removeCue(cue);
      previousTrack.mode = "disabled";
    }
  objectUrl = URL.createObjectURL(file);
  video.src = objectUrl;
  video.controls = true;
  video.removeAttribute("poster");
  $("demo").hidden = true;
  if (previous) URL.revokeObjectURL(previous);
  $("filename").textContent = file.name;
  $("clock").textContent = "00:00";
  $("query").value = (pageTitle || file.name).replace(/\.[a-z0-9]{2,5}$/i, "");
  findSuggestions();
  rebuild();
  status("Ready to generate subtitles.");
}
async function generate() {
  if (!media || job) return;
  const task = { id: crypto.randomUUID(), controller: new AbortController() };
  job = task;
  cues = [];
  delay = 0;
  trackLanguage = $("target").value;
  rebuild();
  $("progress").hidden = false;
  $("progress").removeAttribute("value");
  status("Reading the video on this device…");
  try {
    const response = await api(
      "/generate",
      { source: $("source").value, target: trackLanguage, job: task.id },
      media,
      task.controller.signal,
    );
    if (!response.ok) throw Error((await response.json()).error || "The local engine is unavailable.");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "",
      doneEvent = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (job !== task) return;
      if (done) break;
      buffer += value;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line) continue;
        const event = JSON.parse(line);
        if (event.error) throw Error(event.error);
        if (event.status) status(event.status + "…");
        if (Number.isFinite(event.progress)) $("progress").value = event.progress;
        if (event.cues) {
          for (const cue of event.cues) {
            cues.push(cue);
            append(cue, cues.length - 1);
          }
          status("Generating " + names[trackLanguage] + " · " + cues.length + " cues");
          controls();
        }
        if (event.done) doneEvent = true;
      }
    }
    if (!doneEvent) throw Error("Generation stopped early. Generate again to retry.");
    status(
      cues.length
        ? names[trackLanguage] + " subtitles ready · " + cues.length + " cues."
        : "No speech detected. Check the audio and spoken language.",
    );
  } catch (error) {
    if (job === task) status(error.message);
  } finally {
    if (job === task) {
      job = null;
      $("progress").hidden = true;
      controls();
    }
  }
}
$("open").onclick = () => $("media").click();
$("media").onchange = () => {
  const file = $("media").files[0];
  $("media").value = "";
  if (file) {
    loadMedia(file);
    generate();
  }
};
$("generate").onclick = generate;
$("cancel").onclick = () => {
  cancel();
  status("Generation cancelled.");
};
$("demo").onclick = async () => {
  $("demo").disabled = true;
  try {
    const response = await fetch("/leader.mp4");
    if (!response.ok) throw Error("Could not open the timing clip.");
    loadMedia(new File([await response.blob()], "Timing clip.mp4", { type: "video/mp4" }));
    await generate();
  } catch (e) {
    status(e.message);
  } finally {
    $("demo").disabled = false;
  }
};
function updateClock() {
  $("clock").textContent =
    clock(video.currentTime) + " / " + (Number.isFinite(video.duration) ? clock(video.duration) : "––:––");
}
video.ontimeupdate = video.onloadedmetadata = updateClock;
video.onerror = () => {
  $("context").textContent =
    "This browser cannot play that codec. You can still generate and export subtitles.";
};
$("earlier").onclick = () => {
  delay--;
  rebuild();
};
$("later").onclick = () => {
  delay++;
  rebuild();
};
$("integrations").onclick = () => $("tools").showModal();
$("import").onclick = () => $("subtitle").click();
function parseSubtitles(input) {
  const result = [];
  const stamp = /^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})$/;
  function parse(value) {
    const m = value.match(stamp);
    if (!m || Number(m[2]) >= 60 || Number(m[3]) >= 60) return NaN;
    return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
  }
  for (const block of input
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n[ \t]*\n/)) {
    const lines = block.split("\n");
    if (/^(WEBVTT|NOTE|STYLE|REGION)(\s|$)/.test(lines[0])) continue;
    const i = lines[0].includes("-->") ? 0 : 1;
    const match = lines[i]?.trim().match(/^(\S+)\s+-->\s+(\S+)/);
    if (!match) continue;
    const start = parse(match[1]),
      end = parse(match[2]);
    const text = lines
      .slice(i + 1)
      .join("\n")
      .replace(/<\/?(?:i|b|u)>/gi, "")
      .trim();
    if (end > start && text) result.push({ start, end, text });
  }
  return result.sort((a, b) => a.start - b.start);
}
$("subtitle").onchange = async () => {
  const file = $("subtitle").files[0];
  $("subtitle").value = "";
  if (!file) return;
  if (file.size > 5 * 1024 ** 2) return status("Choose a subtitle file under 5 MiB.");
  try {
    const imported = parseSubtitles(await file.text());
    if (!imported.length) return status("No timed cues found. Choose a UTF-8 SRT or WebVTT file.");
    cancel();
    cues = imported;
    delay = 0;
    trackLanguage = $("target").value;
    rebuild();
    status("Imported " + cues.length + " cues from " + file.name + ".");
  } catch {
    status("Could not read this subtitle file.");
  }
};
$("export").onclick = () => {
  const entries = cues.map(shifted).filter((c) => c.end > c.start);
  const content = entries
    .map((c, i) => [i + 1, timestamp(c.start) + " --> " + timestamp(c.end), c.text].join("\r\n"))
    .join("\r\n\r\n");
  const url = URL.createObjectURL(new Blob(["\uFEFF", content, "\r\n"], { type: "application/x-subrip" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = (media?.name || "Subtitles").replace(/\.\w+$/, "") + "." + trackLanguage + ".srt";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
async function findSuggestions() {
  const request = { title: $("query").value.slice(0, 240), target: $("target").value };
  suggestions = request;
  $("find").textContent = "Find subtitles";
  if (!$("suggest").checked || !request.title.trim()) return;
  try {
    const result = await (await api("/matches", request)).json();
    if (suggestions !== request || !result.matches?.length) return;
    request.matches = result.matches;
    $("find").textContent = "Subtitle matches (" + result.matches.length + ")";
  } catch {
    /* The manual search remains available if the provider is offline. */
  }
}
$("suggest").onchange = () => {
  localStorage.setItem("cueframe-suggest", $("suggest").checked ? "yes" : "no");
  findSuggestions();
};
$("target").onchange = findSuggestions;
$("find").onclick = () => {
  $("matches").textContent = "";
  $("links").replaceChildren();
  if (suggestions?.matches) {
    $("query").value = suggestions.title;
    $("matches").textContent = "Possible matches";
    for (const match of suggestions.matches) addLink(match.title, match.url);
  }
  $("search").showModal();
};
function addLink(title, url) {
  const li = document.createElement("li"),
    a = document.createElement("a");
  a.textContent = title;
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  li.append(a);
  $("links").append(li);
}
$("lookup").onsubmit = async (e) => {
  e.preventDefault();
  const title = $("query").value.trim(),
    target = $("target").value;
  if (!title) return;
  $("links").replaceChildren();
  $("matches").textContent = "Searching…";
  const iso = { en: "eng", es: "spa", ja: "jpn", ko: "kor" }[target];
  addLink(
    "Search on OpenSubtitles ↗",
    "https://www.opensubtitles.org/en/search2/sublanguageid-" +
      iso +
      "/moviename-" +
      encodeURIComponent(title),
  );
  try {
    const result = await (await api("/matches", { title, target })).json();
    if (result.error) throw Error(result.error);
    for (const match of result.matches) addLink(match.title, match.url);
    $("matches").textContent = result.configured
      ? result.matches.length
        ? "Possible matches"
        : "No matching releases found."
      : "Open the website to see available releases.";
  } catch (error) {
    $("matches").textContent = error.message;
  }
};
// A companion accepts media from the one video tab that opened it. Exporting cues back requires a click here.
const peer = new URLSearchParams(location.hash.slice(1)).get("peer");
if (peer && window.opener) {
  try {
    pageOrigin = new URL(peer).origin;
    if (!/^https?:\/\//.test(pageOrigin)) throw Error();
    const channel = new MessageChannel();
    bridge = channel.port1;
    $("context").textContent = "Connected to " + new URL(pageOrigin).host + ".";
    $("apply").textContent = "Apply to " + new URL(pageOrigin).host;
    $("demo").hidden = true;
    bridge.onmessage = ({ data }) => {
      if (data.kind === "source" && data.file instanceof File) {
        pageTitle = String(data.title || "").slice(0, 240);
        bridgeClipFile = Number.isFinite(data.base) ? data.file : null;
        loadMedia(data.file, Number.isFinite(data.base) ? data.base : 0);
      } else if (data.kind === "note") {
        pageTitle = String(data.title || "").slice(0, 240);
        $("query").value = pageTitle;
        status(String(data.text).slice(0, 400));
      } else if (data.kind === "closed") {
        cancel();
        bridge.close();
        bridge = null;
        controls();
        status("The page changed videos. Reconnect to apply subtitles.");
      }
    };
    window.opener.postMessage({ kind: "cueframe-ready" }, pageOrigin, [channel.port2]);
  } catch {
    bridge = null;
    status("Reconnect from the video page.");
  }
}
$("apply").onclick = () => {
  const entries = cues
    .map(shifted)
    .filter((c) => c.end > c.start)
    .map((c) => ({ ...c, start: c.start + clipBase, end: c.end + clipBase }));
  bridge?.postMessage({
    kind: "track",
    cues: entries,
    language: trackLanguage,
    base: clipBase,
    clip: Boolean(media && bridgeClipFile === media),
  });
  status("Sent " + entries.length + " cues to the page video.");
};
controls();
