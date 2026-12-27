/**
 * recording.ts — cross-browser microphone and MediaRecorder helpers (client only).
 *
 * Safari differs from Chrome in two ways that matter here:
 *  - Before 18.4 it can't record WebM, only MP4/AAC.
 *  - It may keep an AudioContext suspended unless it is started from a user
 *    gesture, and a suspended context records silence.
 */

const RECORDING_MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"];

const CONTEXT_START_TIMEOUT_MS = 3000;

/** An error whose message is already written for the user. */
export class RecordingError extends Error {
  name = "RecordingError";
}

/** Best supported recording format, or undefined to use the browser's default. */
export function pickRecordingMimeType(): string | undefined {
  return RECORDING_MIME_TYPES.find(t => MediaRecorder.isTypeSupported(t));
}

/** File extension for a recorded MIME type, e.g. "audio/mp4;codecs=mp4a.40.2" → "m4a". */
export function recordingExtension(mimeType: string): string {
  if (mimeType.includes("mp4")) return "m4a";
  if (mimeType.includes("ogg")) return "ogg";
  return "webm";
}

/** Ask for the raw microphone stream. */
export async function requestMicrophone({ autoGainControl }: { autoGainControl: boolean }): Promise<MediaStream> {
  // Undefined on insecure origins (http:// on anything but localhost)
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new RecordingError("This browser only allows microphone access over a secure (https://) connection.");
  }
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl, sampleRate: 48000 },
  });
}

/**
 * Open the microphone with a running AudioContext.
 *
 * Call this directly from a click handler: the context is created and resumed
 * before the first await so that it still counts as user-initiated.
 * On failure everything is released, so the mic never stays on.
 */
export async function openMicrophone(
  options: { autoGainControl: boolean },
): Promise<{ stream: MediaStream; ctx: AudioContext }> {
  const ctx = new AudioContext({ sampleRate: 48000 });
  ctx.resume().catch(() => {}); // retried, and checked, once the mic is open

  let stream: MediaStream | undefined;
  try {
    stream = await requestMicrophone(options);
    await ensureRunning(ctx);
    return { stream, ctx };
  } catch (err) {
    closeMicrophone(stream, ctx);
    throw err;
  }
}

export function closeMicrophone(stream?: MediaStream | null, ctx?: AudioContext | null) {
  stream?.getTracks().forEach(t => t.stop());
  if (ctx && ctx.state !== "closed") ctx.close().catch(() => {});
}

/** resume() can stay pending forever when the browser blocks audio, so cap the wait. */
async function ensureRunning(ctx: AudioContext) {
  if (ctx.state === "running") return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    ctx.resume(),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new RecordingError("The browser didn't start its audio engine. Please try again.")),
        CONTEXT_START_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/** User-facing message that says what actually went wrong. */
export function describeRecordingError(err: unknown): string {
  if (err instanceof RecordingError) return err.message;

  // DOMException isn't an Error subclass in every environment, so read fields directly
  const { name, message } = (err ?? {}) as { name?: string; message?: string };
  switch (name) {
    case "NotAllowedError":
      return "Microphone access denied. Allow it in both your browser's and your computer's privacy settings, then try again.";
    case "NotFoundError":
      return "No microphone found. Check that one is connected.";
    case "NotReadableError":
      return "The microphone couldn't be started. Another app may be using it.";
    default:
      return `Couldn't start recording (${[name, message].filter(Boolean).join(": ") || "unknown error"}).`;
  }
}
