import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeAudioContext,
  FakeMediaRecorder,
  FakeSpeechRecognition,
  installAudioContext,
  installMediaRecorder,
  installSpeechRecognition,
  installSpeechSynthesis,
  removeAudioContext,
  removeMediaRecorder,
  removeSpeechRecognition,
  removeSpeechSynthesis,
} from "./speechMock";

const SAMPLE_REPO = {
  repo: "owner/demo",
  url: "https://github.com/owner/demo",
  files: 1,
  commit: "abc1234",
  chunks: [
    {
      path: "client/attention.py",
      symbol: "attention",
      kind: "function",
      start_line: 1,
      end_line: 10,
      code: "def attention():\n    return True",
    },
  ],
};

function mockBackend({
  initialMessages = null,
  transcribeHandler = null,
} = {}) {
  const fetchSpy = vi.fn(async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    if (url.endsWith("/auth/me")) {
      return json({ logged_in: false, configured: false });
    }
    if (url.endsWith("/repos")) {
      return json([{ repo: SAMPLE_REPO.repo, files: 1, commit: SAMPLE_REPO.commit }]);
    }
    if (url.includes(`/repos/${encodeURIComponent(SAMPLE_REPO.repo)}`)) {
      return json(SAMPLE_REPO);
    }
    if (url.includes("/chats?repo=")) {
      if (initialMessages) {
        return json([{ id: "chat-1", title: "Test chat", updated: 1000 }]);
      }
      return json([]);
    }
    if (url.endsWith("/chats/chat-1")) {
      return json({ id: "chat-1", messages: initialMessages ?? [] });
    }
    if (url.endsWith("/chats")) {
      return json({ id: "chat-1" });
    }
    if (url.endsWith("/transcribe")) {
      if (transcribeHandler) {
        return transcribeHandler(input, init);
      }
      return json({ text: "show me client attention py" });
    }
    if (url.endsWith("/ask")) {
      return json({
        answer: "Attention is implemented in client/attention.py.",
        found: true,
        citations: [],
      });
    }
    return json({});
  });

  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

async function renderChatApp({ initialMessages = null, transcribeHandler = null } = {}) {
  localStorage.setItem("entered", "1");
  localStorage.setItem("lastRepo", JSON.stringify({ repo: SAMPLE_REPO.repo, tab: "ask" }));
  if (initialMessages) {
    window.history.replaceState(null, "", `#/r/${encodeURIComponent(SAMPLE_REPO.repo)}/ask?chat=chat-1`);
  }

  const fetchSpy = mockBackend({ initialMessages, transcribeHandler });
  vi.resetModules();
  const { default: App } = await import("../App.jsx");
  const view = render(<App />);

  await screen.findByRole("textbox", { name: "Question" }, { timeout: 5000 });
  return { fetchSpy, ...view };
}

describe("Voice input (MediaRecorder + /transcribe)", () => {
  let media;

  beforeEach(() => {
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    media = installMediaRecorder();
    installSpeechRecognition();
    installSpeechSynthesis();
  });

  afterEach(() => {
    vi.useRealTimers();
    removeAudioContext();
    removeMediaRecorder();
    removeSpeechRecognition();
    removeSpeechSynthesis();
    vi.unstubAllGlobals();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("starts and stops recording, uploads FormData without Content-Type, appends transcript once, and does not auto-send", async () => {
    const user = userEvent.setup();
    const { fetchSpy } = await renderChatApp();

    const input = screen.getByRole("textbox", { name: "Question" });
    await user.type(input, "Explain:");

    const micBtn = screen.getByRole("button", { name: "Voice input" });
    expect(micBtn).toHaveAttribute("aria-pressed", "false");

    await user.click(micBtn);

    expect(media.getUserMedia).toHaveBeenCalledWith({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    const recorder = FakeMediaRecorder.latest;
    expect(recorder).not.toBeNull();
    expect(recorder.mimeType).toBe("audio/webm;codecs=opus");
    expect(recorder.start).toHaveBeenCalledTimes(1);

    const stopBtn = screen.getByRole("button", { name: "Stop voice input" });
    expect(stopBtn).toHaveAttribute("aria-pressed", "true");
    expect(stopBtn).toHaveClass("listening");
    expect(screen.getByText("0:00")).toBeInTheDocument();

    await user.click(stopBtn);

    expect(recorder.stop).toHaveBeenCalledTimes(1);
    expect(media.streams[0].getTracks()[0].stop).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(input).toHaveValue("Explain: show me client attention py");
    });

    const transcribeCalls = fetchSpy.mock.calls.filter(([url]) => String(url).endsWith("/transcribe"));
    expect(transcribeCalls).toHaveLength(1);
    const [, init] = transcribeCalls[0];
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("include");
    expect(init.body).toBeInstanceOf(FormData);
    expect(init.headers).toBeUndefined();

    const askCalls = fetchSpy.mock.calls.filter(([url]) => String(url).endsWith("/ask"));
    expect(askCalls).toHaveLength(0);
  });

  it("picks the first supported MIME type from webm/opus, webm, mp4", async () => {
    FakeMediaRecorder.supportedTypes = ["audio/mp4"];
    const user = userEvent.setup();
    await renderChatApp();

    await user.click(screen.getByRole("button", { name: "Voice input" }));
    expect(FakeMediaRecorder.latest.mimeType).toBe("audio/mp4");

    await user.click(screen.getByRole("button", { name: "Stop voice input" }));
  });

  it("shows elapsed timer, auto-stops after 120 seconds, and shows disabled Transcribing... state while waiting", async () => {
    let resolveTranscribe;
    const transcribePromise = new Promise((resolve) => {
      resolveTranscribe = resolve;
    });

    const { fetchSpy } = await renderChatApp({
      transcribeHandler: () => transcribePromise,
    });

    vi.useFakeTimers();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
      await Promise.resolve();
    });

    expect(screen.getByText("0:00")).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByText("0:03")).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(117000);
    });

    expect(FakeMediaRecorder.latest.stop).toHaveBeenCalledTimes(1);
    const transcribingBtn = screen.getByRole("button", { name: "Transcribing..." });
    expect(transcribingBtn).toBeDisabled();
    expect(transcribingBtn).toHaveTextContent("Transcribing...");

    // Attempting a second click while transcribing does not start a new recording
    fireEvent.click(transcribingBtn);
    expect(media.getUserMedia).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveTranscribe(
        new Response(JSON.stringify({ text: "hello world" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    vi.useRealTimers();
    expect(screen.getByRole("textbox", { name: "Question" })).toHaveValue("hello world");
    expect(screen.getByRole("button", { name: "Voice input" })).not.toBeDisabled();
    expect(fetchSpy.mock.calls.filter(([url]) => String(url).endsWith("/transcribe"))).toHaveLength(1);
  });

  it("shows 'No speech detected' and skips /transcribe for tiny or empty recordings", async () => {
    FakeMediaRecorder.nextStopSize = 200;
    const user = userEvent.setup();
    const { fetchSpy } = await renderChatApp();

    await user.click(screen.getByRole("button", { name: "Voice input" }));
    await user.click(screen.getByRole("button", { name: "Stop voice input" }));

    expect(screen.getByRole("alert")).toHaveTextContent("No speech detected");
    expect(fetchSpy.mock.calls.filter(([url]) => String(url).endsWith("/transcribe"))).toHaveLength(0);
  });

  it("shows 'No speech detected' and keeps typed text when /transcribe returns empty text", async () => {
    const user = userEvent.setup();
    await renderChatApp({
      transcribeHandler: () =>
        new Response(JSON.stringify({ text: "   " }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });

    const input = screen.getByRole("textbox", { name: "Question" });
    await user.type(input, "existing");

    await user.click(screen.getByRole("button", { name: "Voice input" }));
    await user.click(screen.getByRole("button", { name: "Stop voice input" }));

    await screen.findByRole("alert");
    expect(screen.getByRole("alert")).toHaveTextContent("No speech detected");
    expect(input).toHaveValue("existing");
  });

  it("falls back to Web Speech for the session when /transcribe returns 503", async () => {
    const user = userEvent.setup();
    await renderChatApp({
      transcribeHandler: () =>
        new Response(JSON.stringify({ detail: "Voice transcription is not configured" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        }),
    });

    await user.click(screen.getByRole("button", { name: "Voice input" }));
    await user.click(screen.getByRole("button", { name: "Stop voice input" }));

    await screen.findByRole("alert");
    expect(FakeSpeechRecognition.latest).toBeNull();

    // Next click uses Web Speech fallback instead of getUserMedia
    await user.click(screen.getByRole("button", { name: "Voice input" }));
    expect(media.getUserMedia).toHaveBeenCalledTimes(1);
    const rec = FakeSpeechRecognition.latest;
    expect(rec).not.toBeNull();
    expect(rec.start).toHaveBeenCalledTimes(1);

    act(() => {
      rec.emitResult("fallback speech text");
    });
    expect(screen.getByRole("textbox", { name: "Question" })).toHaveValue("fallback speech text");
  });

  it("shows the quota message on 429 and keeps typed text", async () => {
    const user = userEvent.setup();
    const quotaMsg = "Every online model has reached its free usage limit right now.";
    await renderChatApp({
      transcribeHandler: () =>
        new Response(JSON.stringify({ detail: quotaMsg }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        }),
    });

    const input = screen.getByRole("textbox", { name: "Question" });
    await user.type(input, "keep this");

    await user.click(screen.getByRole("button", { name: "Voice input" }));
    await user.click(screen.getByRole("button", { name: "Stop voice input" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(quotaMsg);
    expect(input).toHaveValue("keep this");
  });

  it("stops mic tracks on MediaRecorder error and on component unmount", async () => {
    const user = userEvent.setup();
    const { unmount } = await renderChatApp();

    await user.click(screen.getByRole("button", { name: "Voice input" }));
    const firstStreamTrack = media.streams[0].getTracks()[0];
    act(() => {
      FakeMediaRecorder.latest.emitError("AudioError");
    });
    expect(firstStreamTrack.stop).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toHaveTextContent(/voice recording error/i);

    await user.click(screen.getByRole("button", { name: "Voice input" }));
    const secondStreamTrack = media.streams[1].getTracks()[0];
    unmount();
    expect(secondStreamTrack.stop).toHaveBeenCalledTimes(1);
  });

  it("keeps permission-denied message when getUserMedia rejects with NotAllowedError", async () => {
    removeMediaRecorder();
    media = installMediaRecorder({
      getUserMediaImpl: async () => {
        const err = new Error("Permission denied");
        err.name = "NotAllowedError";
        throw err;
      },
    });
    const user = userEvent.setup();
    await renderChatApp();

    await user.click(screen.getByRole("button", { name: "Voice input" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/microphone access was denied/i);
  });

  it("skips upload and shows quiet-microphone error when input level stays near silence", async () => {
    installAudioContext({ sampleByte: 128 });
    const user = userEvent.setup();
    const { fetchSpy } = await renderChatApp();

    await user.click(screen.getByRole("button", { name: "Voice input" }));
    await user.click(screen.getByRole("button", { name: "Stop voice input" }));

    expect(screen.getByRole("alert")).toHaveTextContent("Your microphone is too quiet. Check your input device.");
    expect(fetchSpy.mock.calls.filter(([url]) => String(url).endsWith("/transcribe"))).toHaveLength(0);
    expect(FakeAudioContext.latest.close).toHaveBeenCalledTimes(1);
  });

  it("shows a live level indicator on the mic button while recording", async () => {
    installAudioContext({ sampleByte: 192 });
    const user = userEvent.setup();
    await renderChatApp();

    await user.click(screen.getByRole("button", { name: "Voice input" }));

    const stopBtn = screen.getByRole("button", { name: "Stop voice input" });
    const levelBar = stopBtn.querySelector(".voice-level-bar");
    expect(levelBar).not.toBeNull();
    expect(levelBar.style.transform).toBe("scaleX(0.5)");

    await user.click(stopBtn);
    expect(document.querySelector(".voice-level-bar")).toBeNull();
  });
});

describe("Voice input (Web Speech fallback)", () => {
  beforeEach(() => {
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    removeMediaRecorder();
    installSpeechRecognition();
    installSpeechSynthesis();
  });

  afterEach(() => {
    removeMediaRecorder();
    removeSpeechRecognition();
    removeSpeechSynthesis();
    vi.unstubAllGlobals();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("falls back to SpeechRecognition when MediaRecorder is unavailable", async () => {
    const user = userEvent.setup();
    await renderChatApp();

    await user.click(screen.getByRole("button", { name: "Voice input" }));
    const rec = FakeSpeechRecognition.latest;
    expect(rec).not.toBeNull();
    expect(rec.start).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Stop voice input" })).toHaveAttribute("aria-pressed", "true");

    act(() => {
      rec.emitResult("show me client attention py");
    });
    expect(screen.getByRole("textbox", { name: "Question" })).toHaveValue("show me client attention py");

    await user.click(screen.getByRole("button", { name: "Stop voice input" }));
    expect(rec.stop).toHaveBeenCalledTimes(1);
  });

  it("handles not-allowed and repeated no-speech errors in Web Speech fallback", async () => {
    const user = userEvent.setup();
    await renderChatApp();

    await user.click(screen.getByRole("button", { name: "Voice input" }));
    const rec = FakeSpeechRecognition.latest;

    act(() => {
      rec.emitError("not-allowed");
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/microphone access was denied/i);
    expect(screen.getByRole("button", { name: "Voice input" })).toHaveAttribute("aria-pressed", "false");

    await user.click(screen.getByRole("button", { name: "Voice input" }));
    const rec2 = FakeSpeechRecognition.latest;
    act(() => {
      rec2.emitError("no-speech");
      rec2.emitError("no-speech");
      rec2.emitError("no-speech");
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/no speech detected/i);
    expect(screen.getByRole("button", { name: "Voice input" })).toHaveAttribute("aria-pressed", "false");
  });

  it("shows unsupported or insecure-context message without crashing when no voice API exists", async () => {
    removeSpeechRecognition();
    const user = userEvent.setup();
    await renderChatApp();

    await user.click(screen.getByRole("button", { name: "Voice input" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/not supported in this browser/i);

    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    await user.click(screen.getByRole("button", { name: "Voice input" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/requires HTTPS or localhost/i);
  });
});

describe("Read aloud (speechSynthesis)", () => {
  const answerText = "Scaled dot product attention computes weights from queries and keys.";
  const sampleHistory = [
    {
      id: 101,
      question: "How does attention work?",
      answer: answerText,
      found: true,
      citations: [],
    },
  ];

  beforeEach(() => {
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    installSpeechRecognition();
    installSpeechSynthesis();
  });

  afterEach(() => {
    removeSpeechRecognition();
    removeSpeechSynthesis();
    vi.unstubAllGlobals();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("calls speak once with an utterance matching the answer text when clicking Read aloud", async () => {
    const user = userEvent.setup();
    await renderChatApp({ initialMessages: sampleHistory });

    const readBtn = await screen.findByRole("button", { name: "Read answer aloud" });
    await user.click(readBtn);

    expect(window.speechSynthesis.speak).toHaveBeenCalledTimes(1);
    const [utterance] = window.speechSynthesis.speak.mock.calls[0];
    expect(utterance.text).toBe(answerText);
  });

  it("calls cancel when clicking Read aloud again while speaking", async () => {
    const user = userEvent.setup();
    await renderChatApp({ initialMessages: sampleHistory });

    const readBtn = await screen.findByRole("button", { name: "Read answer aloud" });
    await user.click(readBtn);

    const stopBtn = screen.getByRole("button", { name: "Stop reading" });
    expect(stopBtn).toHaveAttribute("aria-pressed", "true");

    window.speechSynthesis.cancel.mockClear();
    await user.click(stopBtn);

    expect(window.speechSynthesis.cancel).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Read answer aloud" })).toHaveAttribute("aria-pressed", "false");
  });

  it("does not crash when speechSynthesis is missing", async () => {
    removeSpeechSynthesis();
    await renderChatApp({ initialMessages: sampleHistory });

    expect(await screen.findByText(answerText)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /read answer aloud/i })).toBeNull();
  });
});
