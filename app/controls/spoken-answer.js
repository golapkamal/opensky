// Hear a short yes or no while an approval is on screen. Only the person's
// microphone, transcribed by local Whisper, reaches this module. Never pass it
// a model reply, a provider transcript or text from the screen.
const { Speech, isLoud } = require("../speech");

const yes = [
  "ok|okay|okey|o k|yes|yeah|yep|yup|ya|sure|allow|approve|approved|confirm",
  "confirmed|proceed|go ahead|go for it|do it|fine|sounds good|looks good",
  "correct|absolutely|definitely|of course",
  "si|sí|vale|de acuerdo|claro|adelante|permitir|hazlo",
  "oui|daccord|vas y|allez y|autoriser|ja|klar|einverstanden|erlauben",
  "sì|va bene|certo|procedi|consenti|sim|pode|pode ser",
].join("|");
const filler = [
  "please|thanks|thank you|it|that|thats|this|its|is|once|now|well|um|uh|oh",
  "just|i|you can|then|and|good|opensky|open sky",
  "por favor|gracias|merci|sil vous plaît|sil te plaît|bitte|danke",
  "grazie|per favore|obrigado|obrigada",
].join("|");
// Whisper's small model can hear "nope" as "node" and "cancel" as "console".
// Guessing is safe only for a refusal, so never add sound-alikes to yes. Do not
// prompt Whisper with these words either. It can echo a prompt back as speech.
const no = new Set(
  (
    "no nope nah not dont do-not never cancel cancelled stop wait deny reject " +
    "refuse abort undo block cant wrong hold node know console " +
    "cancelar cancela para espera detener non annuler annule arrête attends " +
    "nein nicht abbrechen stopp halt warte annulla ferma aspetta não nao pare"
  ).split(" "),
);
// These scripts do not separate words. Check for a refusal anywhere first.
const eastNo =
  /[不别別停等]|取消|拒[绝絕]|いいえ|いや|だめ|ダメ|駄目|やめ|止め|待って|しない|キャンセル|아니|안\s*돼|안\s*해|취소|그만|멈춰|지\s*마|잠깐/u;
const eastYes =
  /^(?:はい|うん|ええ|いいよ|いいです|オーケー|オッケー|どうぞ|許可|네|예|응|그래|좋아요?|허용|확인|오케이|해\s*줘|好的?|可以|是的?|行|允[许許]|同意|确认|確認|没问题|沒問題)+(?:お願いします|ください|요|吧|啊|了|谢谢|謝謝)*$/u;

const normalize = (text) =>
  text
    .normalize("NFC")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
const escape = (word) => word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

// True allows, false cancels and null means ask again. A yes needs the whole
// sentence to be one. A single refusal is enough to cancel.
function understand(text, names = "") {
  const said = normalize(text);
  if (!said) return null;
  if (eastNo.test(said) || said.split(" ").some((word) => no.has(word)))
    return false;
  if (eastYes.test(said.replaceAll(" ", ""))) return true;
  // "Yes, send it" is clear when the button says Send. Its name is never
  // enough without a yes, because the app chose it.
  const named = normalize(names).split(" ").filter(Boolean).map(escape);
  const other = [filler, ...named].join("|");
  if (!RegExp(`^(?:(?:${yes}|${other})(?: |$))+$`, "u").test(said)) return null;
  return RegExp(`(?:^| )(?:${yes})(?: |$)`, "u").test(said) ? true : null;
}

// Whisper expects 16 kHz. Some connections capture at 24 kHz.
function resample(data, rate) {
  if (rate === 16000) return data;
  const length = 320;
  const out = Buffer.alloc(length * 2);
  const last = data.length / 2 - 1;
  for (let i = 0; i < length; i++) {
    const at = (i * rate) / 16000;
    const left = Math.min(last, Math.floor(at));
    const right = Math.min(last, left + 1);
    const a = data.readInt16LE(left * 2);
    const b = data.readInt16LE(right * 2);
    out.writeInt16LE(Math.round(a + (b - a) * (at - left)), i * 2);
  }
  return out;
}

const settleBlocks = 8; // 160 ms of quiet before listening
const spokenBlocks = 8; // 160 ms of speech before a yes counts

class SpokenAnswer {
  constructor({ rate, transcribe, answer, unclear, names }) {
    Object.assign(this, { rate, answer, unclear, names });
    this.quiet = 0;
    this.voiced = 0;
    this.speech = new Speech(
      // New speech replaces an answer that is still being transcribed.
      () => this.turn?.abort(),
      (audio, pending) => this.hear(audio, pending, this.voiced),
      null,
      16000,
    );
    this.speech.useLocalTranscription(transcribe);
  }
  push(bytes) {
    const data = Buffer.from(bytes);
    if (this.closed || data.length !== this.rate / 25) return;
    const block = resample(data, this.rate);
    const loud = isLoud(block);
    // Skip the rest of a sentence that began before the prompt appeared.
    if (this.quiet < settleBlocks) {
      this.quiet = loud ? 0 : this.quiet + 1;
      return;
    }
    if (loud) this.voiced++;
    else if (!this.speech.active) this.voiced = 0;
    this.speech.push(block);
    if (!this.speech.active && !loud) this.voiced = 0;
  }
  async hear(audio, pending, voiced) {
    const turn = (this.turn = pending?.controller ?? new AbortController());
    let allow = null;
    try {
      const text = await this.speech.transcript(audio, turn.signal, pending);
      if (turn.signal.aborted || this.closed || !text) return;
      allow = understand(text, this.names);
    } catch {
      if (turn.signal.aborted || this.closed) return;
    }
    // Whisper can turn a cough or a click into "okay".
    if (allow && voiced < spokenBlocks) allow = null;
    if (allow === null) return this.unclear();
    this.close();
    this.answer(allow);
  }
  close() {
    this.closed = true;
    this.turn?.abort();
    this.speech.reset();
  }
}
module.exports = { SpokenAnswer, understand };
