const $ = (id) => document.getElementById(id);
const input = $("prompt");
const defaultPrompt = input.placeholder;
let wording;
let spoken = "";
let hint = defaultPrompt;
function preview(text) {
  spoken = text;
  input.placeholder = spoken || hint;
}
function applyLanguage(settings) {
  const entry = settings.languages.find((l) => l.id === settings.language);
  wording = entry?.status;
  input.lang = $("answer").lang = entry?.id || "";
  hint =
    entry?.examples && entry.id !== "en"
      ? "“" + entry.examples[0] + "”"
      : tr(defaultPrompt);
  preview(spoken);
  refresh();
}
let voice = false,
  audioReady = false,
  busy = false,
  stream,
  context,
  outputContext,
  outputTime = 0,
  outputSources = new Set(),
  audioTimer,
  recorder,
  display,
  opening,
  displayVersion = 0,
  version = 0;
const video = document.createElement("video");
video.muted = true;
const panel = document.querySelector("main");
function resizeBar() {
  const style = getComputedStyle(panel);
  const settings = $("settings");
  let height =
    panel.offsetHeight +
    parseFloat(style.marginTop) +
    parseFloat(style.marginBottom);
  if (!settings.hidden) {
    // Ask for the full page even when it is squeezed into the compact window.
    const limit = parseFloat(getComputedStyle(settings).maxHeight);
    height += Math.min(settings.scrollHeight, limit) - settings.offsetHeight;
  }
  sky.send("resize", height, !settings.hidden);
}
const barObserver = new ResizeObserver(resizeBar);
barObserver.observe(panel);
// Switching tabs can change the content height without resizing the panel.
for (const child of $("settings").children) barObserver.observe(child);

// The live state already has a dedicated line. Avoid opening an answer
// panel for a second copy of "Listening" on every quiet turn.
let listeningMessage = false;
function syncResponse() {
  $("response").hidden =
    !$("approval").hidden ||
    !$("answer").textContent ||
    (listeningMessage && voice && !$("identity").hidden);
}
function voiceStatus() {
  if (prefs?.liveModels?.[prefs.provider] || prefs?.provider === "minicpm")
    return tr("Sharing mic + screen");
  if (!audioReady) return tr("Starting mic…");
  return wording?.listening || tr("Listening");
}
function refresh() {
  const text = !!input.value.trim();
  $("go").hidden = !!prefs?.wayland && !text;
  $("go").classList.toggle("text", text);
  $("go").classList.toggle("voice", voice);
  $("go").title = text
    ? tr("Run command")
    : voice
      ? tr("End voice")
      : tr("Start voice");
  $("go").setAttribute("aria-label", $("go").title);
  $("stop").hidden = !busy && !voice;
  $("state").textContent = voice
    ? voiceStatus()
    : busy
      ? wording?.working || tr("Working")
      : "";
  $("identity").classList.toggle("listening", voice);
  syncResponse();
}
function showApprovalReset(requested, saved) {
  if (requested !== "all" && saved === "all")
    status(
      tr(
        "Connection changed. Action approval was reset to {mode}. You can change it in Settings.",
        { mode: $("reviewMode").selectedOptions[0].textContent.trim() },
      ),
    );
}
let whisperAttempt = 0;
let startErrorTimer;
function status(text, whisperHelp = false) {
  // Stop clears the status before displaying a startup error. Only a new
  // message or request should supersede that error.
  if (text) clearTimeout(startErrorTimer);
  $("copyAnswer").textContent = tr("Copy response");
  $("copyAnswer").setAttribute("aria-label", tr("Copy response"));
  whisperAttempt++;
  $("whisperHelp").hidden = !whisperHelp;
  $("whisperCheck").disabled = false;
  showSources([]);
  const answer = $("answer");
  const { scrollTop, scrollHeight, clientHeight, textContent } = answer;
  const atBottom = scrollHeight - clientHeight - scrollTop <= 1;
  listeningMessage = text === "Listening…" || text === tr("Listening…");
  answer.textContent =
    wording && text === "Listening…"
      ? wording.listening + "…"
      : wording && text === "Done"
        ? wording.done
        : text;
  syncResponse();
  // Keep the reader's place only while the same reply is growing or finishing.
  answer.scrollTop =
    !atBottom && answer.textContent.startsWith(textContent)
      ? scrollTop
      : answer.scrollHeight;
}
function showSources(items) {
  const section = $("sources");
  section.replaceChildren();
  const valid = [];
  for (const item of Array.isArray(items) ? items.slice(0, 5) : []) {
    if (!item || typeof item.url !== "string") continue;
    try {
      const url = new URL(item.url);
      if (url.protocol !== "https:" || url.username || url.password) continue;
      valid.push({
        title:
          typeof item.title === "string" && item.title.trim()
            ? item.title.trim().slice(0, 160)
            : url.hostname,
        url: url.href,
      });
    } catch {
      continue;
    }
  }
  if (!valid.length) {
    section.hidden = true;
    return;
  }
  const heading = document.createElement("strong");
  heading.textContent = tr("Sources");
  section.append(heading);
  for (const source of valid) {
    const link = document.createElement("button");
    link.type = "button";
    link.textContent = source.title;
    link.addEventListener("click", () => {
      sky.invoke("openSource", source.url).catch(fail);
    });
    section.append(link);
  }
  section.hidden = false;
}
function speak(text) {
  const spokenText = String(text || "").trim();
  if (
    !spokenText ||
    spokenText === "Done" ||
    spokenText === tr("Done") ||
    spokenText.startsWith("Listening") ||
    spokenText.startsWith("Paused")
  )
    return;
  const synthesis = window.speechSynthesis;
  if (!synthesis || typeof SpeechSynthesisUtterance !== "function") return;
  synthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(spokenText);
  if (input.lang) utterance.lang = input.lang;
  synthesis.speak(utterance);
}
function cancelOutputAudio() {
  for (const source of outputSources) {
    source.onended = null;
    source.stop();
    source.disconnect();
  }
  outputSources.clear();
  outputTime = 0;
}
function warmOutputAudio() {
  try {
    if (!outputContext) outputContext = new AudioContext();
    if (outputContext.state !== "running") outputContext.resume().catch(fail);
  } catch (error) {
    fail(error);
  }
}
function playOutputAudio(chunk) {
  const match = /^audio\/pcm(?:;rate=(\d+))?$/i.exec(chunk?.mimeType || "");
  const rate = Number(match?.[1] || 24000);
  if (
    !match ||
    !Number.isSafeInteger(rate) ||
    rate < 8000 ||
    rate > 96000 ||
    typeof chunk.data !== "string"
  )
    throw Error("Unsupported Gemini Live audio format.");
  const encoded = window.atob(chunk.data);
  if (!encoded.length || encoded.length % 2)
    throw Error("Invalid Gemini Live audio chunk.");
  const bytes = new Uint8Array(encoded.length);
  for (let i = 0; i < encoded.length; i++) bytes[i] = encoded.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const audio = outputContext || new AudioContext();
  outputContext = audio;
  if (audio.state !== "running") audio.resume().catch(fail);
  const buffer = audio.createBuffer(1, bytes.length / 2, rate);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i++)
    samples[i] = view.getInt16(i * 2, true) / 32768;
  const source = audio.createBufferSource();
  source.buffer = buffer;
  source.connect(audio.destination);
  source.onended = () => {
    outputSources.delete(source);
    source.disconnect();
  };
  const start = Math.max(audio.currentTime, outputTime);
  source.start(start);
  outputTime = start + buffer.duration;
  outputSources.add(source);
}
function fail(e) {
  status(
    tr(e.message.replace(/^Error invoking remote method '[^']+': Error: /, "")),
  );
}
input.oninput = () => {
  refresh();
  if (!prefs?.wayland && input.value.length === 1 && $("settings").hidden)
    sky.send("warm");
};
$("dismiss").onclick = () => status("");
$("copyAnswer").onclick = async () => {
  try {
    await sky.invoke("copyReply", $("answer").textContent);
    $("copyAnswer").textContent = tr("Copied");
    $("copyAnswer").setAttribute("aria-label", tr("Copied"));
  } catch (error) {
    fail(error);
  }
};
$("whisperGuide").onclick = async () => {
  const attempt = whisperAttempt;
  try {
    await sky.invoke("localGuide", "whisper");
  } catch (error) {
    if (attempt === whisperAttempt) fail(error);
  }
};
$("whisperCheck").onclick = async () => {
  status(tr("Checking local Whisper…"), true);
  $("whisperCheck").disabled = true;
  const attempt = whisperAttempt;
  try {
    const problem = await sky.invoke("checkWhisper");
    if (attempt !== whisperAttempt) return;
    if (problem) status(problem, true);
    else status(tr("Whisper ready. Press the microphone to start."));
  } catch (error) {
    if (attempt === whisperAttempt) fail(error);
  }
};
function release() {
  version++;
  releaseDisplay();
}
function releaseDisplay() {
  displayVersion++;
  if (recorder?.state === "recording") recorder.stop();
  display?.getTracks().forEach((t) => t.stop());
  display = null;
  video.srcObject = null;
  frameCanvas.width = 0;
  opening = null;
}
function reset() {
  release();
  window.speechSynthesis?.cancel();
  cancelOutputAudio();
  outputContext?.close();
  outputContext = null;
  clearTimeout(audioTimer);
  context?.close();
  context = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  voice = audioReady = busy = false;
  $("approval").hidden = true;
  showSources([]);
  preview("");
  refresh();
}
async function startVoice(automatic) {
  const v = version;
  const session = await sky.invoke("voice", automatic);
  if (v !== version || !session) return;
  voice = true;
  refresh();
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
  if (v !== version) {
    mic.getTracks().forEach((t) => t.stop());
    return;
  }
  stream = mic;
  function audioFailed() {
    if (v !== version) return;
    sky.send("stop", "microphone");
    // Drop queued audio and release capture before the main process replies.
    reset();
  }
  const track = mic.getAudioTracks()[0];
  if (!track || track.readyState === "ended") return audioFailed();
  track.onended = audioFailed;
  // Even complete silence produces a block every 20 ms. Start the deadline
  // after permission is granted, and avoid scheduling a timer per block.
  let lastBlock = performance.now();
  function checkAudio() {
    if (v !== version) return;
    const remaining = 5000 - (performance.now() - lastBlock);
    if (remaining <= 0) return audioFailed();
    audioTimer = setTimeout(checkAudio, remaining);
  }
  checkAudio();
  const rate = session.rate || 24000;
  context = new AudioContext({ sampleRate: rate });
  await context.audioWorklet.addModule("audio.js");
  if (v !== version) return;
  const processor = new AudioWorkletNode(context, "pcm");
  processor.onprocessorerror = audioFailed;
  processor.port.onmessage = ({ data }) => {
    if (!voice || v !== version) return;
    if (data?.byteLength !== rate / 25) return audioFailed();
    lastBlock = performance.now();
    if (!audioReady) {
      audioReady = true;
      refresh();
    }
    sky.send("audio", data);
  };
  context
    .createMediaStreamSource(stream)
    .connect(processor)
    .connect(context.destination);
  await context.resume();
  if (v === version && session.capture) await capture();
}
$("command").onsubmit = async (e) => {
  e.preventDefault();
  if (!$("settings").hidden) return;
  if (input.value.trim()) {
    warmOutputAudio();
    clearTimeout(startErrorTimer);
    preview("");
    sky.send("command", input.value);
    input.value = "";
    refresh();
  } else if (prefs?.wayland) return;
  else if (voice) sky.send("stop");
  else await beginVoice();
};
// A second press while voice is still connecting would open another
// microphone that Stop never releases.
let starting;
async function beginVoice(automatic = false) {
  if (starting === version) return;
  warmOutputAudio();
  clearTimeout(startErrorTimer);
  const requested = (starting = version);
  try {
    if (!prefs?.onboarded) {
      await openSettings();
      return;
    }
    await startVoice(automatic);
  } catch (e) {
    // Stop can close the AudioContext while addModule is still loading.
    // A cancelled start must never shut down the next recording.
    if (requested !== version) return;
    sky.send("stop");
    startErrorTimer = setTimeout(() => fail(e), 60);
  } finally {
    if (starting === requested) starting = undefined;
  }
}
$("stop").onclick = () => sky.send("stop");
document.onkeydown = (e) => {
  if (e.isComposing) return;
  if (e.key === "Escape") {
    if (!$("settings").hidden) $("back").click();
    else sky.send("hide");
  }
};
function capture() {
  if (opening) return opening;
  const v = displayVersion;
  const attempt = (async () => {
    let s;
    try {
      s = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 24 },
        audio: false,
      });
      if (v !== displayVersion) throw Error("Cancelled");
      display = s;
      s.getVideoTracks()[0].onended = () => {
        if (s === display) sky.send("stop");
      };
      video.srcObject = s;
      await video.play();
      // Stop can arrive while the video is starting. Don't hand a released
      // capture to the request that is waiting for a frame.
      if (v !== displayVersion) throw Error("Cancelled");
    } catch (error) {
      // A failed or cancelled capture must not keep sharing the screen.
      s?.getTracks().forEach((t) => t.stop());
      if (s && s === display) {
        display = null;
        video.srcObject = null;
      }
      throw error;
    }
  })();
  opening = attempt;
  // Forget a failed attempt so the next request can try again. Stop may
  // already have started a newer capture; leave that one alone.
  attempt.catch(() => {
    if (opening === attempt) opening = null;
  });
  return attempt;
}
const frameCanvas = document.createElement("canvas");
async function media(kind, arg, fresh = false) {
  if (fresh) {
    // Bind every GNOME recording to a new verified source. Leave the voice
    // session and any newer recording alone on failure or cancellation.
    releaseDisplay();
    const current = displayVersion;
    try {
      return await media(kind, arg);
    } finally {
      if (current === displayVersion) releaseDisplay();
    }
  }
  await capture();
  if (kind === "record") {
    const parts = [];
    const blob = await new Promise((resolve, reject) => {
      recorder = new MediaRecorder(display, { mimeType: "video/webm" });
      const current = recorder;
      current.ondataavailable = (e) => parts.push(e.data);
      current.onerror = () => reject(Error("Recording failed"));
      current.onstop = () => resolve(new Blob(parts));
      current.start();
      setTimeout(() => {
        if (current.state === "recording") current.stop();
      }, arg * 1000);
    });
    return blob.arrayBuffer();
  }
  const { videoWidth: w, videoHeight: h } = video;
  const c = kind === "crop" ? document.createElement("canvas") : frameCanvas;
  const r = kind === "crop" ? arg : { x: 0, y: 0, w: 1000, h: 1000 };
  const scale = kind === "crop" ? 1 : Math.min(1, 1440 / Math.max(w, h));
  const width = Math.max(1, Math.round(((w * r.w) / 1000) * scale));
  const height = Math.max(1, Math.round(((h * r.h) / 1000) * scale));
  if (c.width !== width) c.width = width;
  if (c.height !== height) c.height = height;
  c.getContext("2d").drawImage(
    video,
    (w * r.x) / 1000,
    (h * r.y) / 1000,
    (w * r.w) / 1000,
    (h * r.h) / 1000,
    0,
    0,
    c.width,
    c.height,
  );
  return kind === "crop" ? c.toDataURL() : c.toDataURL("image/jpeg", 0.78);
}
sky.on("ui", async (name, data) => {
  if (name === "updateProgress") {
    $("checkUpdates").disabled = !!data;
    $("updateStatus").textContent = data || tr("Updates from GitHub");
    return;
  }
  switch (name) {
    case "setup":
      input.value = data;
      refresh();
      if ($("settings").hidden) $("gear").click();
      break;
    case "reconnect":
      if ($("settings").hidden) openSettings(null, true);
      break;
    case "model":
      displayModel(prefs.provider, data);
      break;
    case "focus":
      input.focus();
      break;
    case "review":
      $("approval").hidden = !data;
      syncResponse();
      break;
    case "status":
      status(data);
      break;
    case "sources":
      showSources(data);
      break;
    case "whisperUnavailable":
      status(data, true);
      break;
    case "partial":
      preview(data);
      break;
    case "busy":
      if (data && !$("whisperHelp").hidden) status("");
      busy = data;
      refresh();
      break;
    case "reset":
      reset();
      break;
    case "speak":
      speak(data);
      break;
    case "audioOutput":
      try {
        playOutputAudio(data);
      } catch (error) {
        cancelOutputAudio();
        fail(error);
      }
      break;
    case "audioCancel":
      cancelOutputAudio();
      break;
    case "release":
      release();
      break;
    case "cancel":
      if (recorder?.state === "recording") recorder.stop();
      break;
    case "media":
      try {
        sky.send(
          "result",
          data.id,
          await media(data.kind, data.arg, data.fresh),
        );
      } catch (e) {
        sky.send("result", data.id, null, e.message);
      }
  }
});
input.focus();
