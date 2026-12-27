import { describe, it, expect, vi, afterEach } from "vitest";
import {
  pickRecordingMimeType, recordingExtension, openMicrophone, describeRecordingError,
} from "@/lib/recording";

const supportOnly = (...types: string[]) =>
  vi.stubGlobal("MediaRecorder", { isTypeSupported: (t: string) => types.includes(t) });

function stubAudio({ state = "suspended", resume }: { state?: string; resume?: () => Promise<void> } = {}) {
  const calls: string[] = [];
  const track = { stop: vi.fn() };
  const ctx = {
    state,
    resume: vi.fn(() => {
      calls.push("resume");
      if (resume) return resume();
      ctx.state = "running";
      return Promise.resolve();
    }),
    close: vi.fn(() => { ctx.state = "closed"; return Promise.resolve(); }),
  };
  vi.stubGlobal("AudioContext", vi.fn(() => ctx));
  const getUserMedia = vi.fn(async () => {
    calls.push("getUserMedia");
    return { getTracks: () => [track] };
  });
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  return { calls, track, ctx, getUserMedia };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("pickRecordingMimeType", () => {
  it("keeps WebM/Opus where it is supported", () => {
    supportOnly("audio/webm;codecs=opus", "audio/webm", "audio/mp4");
    expect(pickRecordingMimeType()).toBe("audio/webm;codecs=opus");
  });

  it("falls back to MP4 when WebM is unsupported (Safari before 18.4)", () => {
    supportOnly("audio/mp4");
    expect(pickRecordingMimeType()).toBe("audio/mp4");
  });

  it("leaves the choice to the browser when nothing matches", () => {
    supportOnly();
    expect(pickRecordingMimeType()).toBeUndefined();
  });
});

describe("recordingExtension", () => {
  it.each([
    ["audio/mp4", "m4a"],
    ["audio/mp4;codecs=mp4a.40.2", "m4a"],
    ["audio/webm;codecs=opus", "webm"],
    ["audio/ogg", "ogg"],
  ])("%s → %s", (mime, ext) => expect(recordingExtension(mime)).toBe(ext));
});

describe("openMicrophone", () => {
  it("resumes audio before waiting on the permission prompt", async () => {
    const { calls, ctx } = stubAudio();
    await openMicrophone({ autoGainControl: false });
    expect(calls).toEqual(["resume", "getUserMedia"]);
    expect(ctx.close).not.toHaveBeenCalled();
  });

  it("releases the mic if the audio engine never starts", async () => {
    vi.useFakeTimers();
    const { track, ctx } = stubAudio({ resume: () => new Promise(() => {}) });
    const result = expect(openMicrophone({ autoGainControl: false })).rejects.toThrow(/audio engine/);
    await vi.advanceTimersByTimeAsync(3000);
    await result;
    expect(track.stop).toHaveBeenCalled();
    expect(ctx.close).toHaveBeenCalled();
  });

  it("closes the audio context when permission is denied", async () => {
    const { ctx, getUserMedia } = stubAudio();
    getUserMedia.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    await expect(openMicrophone({ autoGainControl: false })).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(ctx.close).toHaveBeenCalled();
  });

  it("explains insecure origins", async () => {
    stubAudio();
    vi.stubGlobal("navigator", {});
    await expect(openMicrophone({ autoGainControl: false })).rejects.toThrow(/https/);
  });
});

describe("describeRecordingError", () => {
  it("only blames permissions for permission errors", () => {
    expect(describeRecordingError(new DOMException("x", "NotAllowedError"))).toMatch(/access denied/);
    const unsupported = describeRecordingError(new DOMException("mimeType is not supported", "NotSupportedError"));
    expect(unsupported).not.toMatch(/denied/);
    expect(unsupported).toContain("NotSupportedError: mimeType is not supported");
  });
});
