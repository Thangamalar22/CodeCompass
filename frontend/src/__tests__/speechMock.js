import { vi } from "vitest";

export class FakeSpeechRecognition {
  static instances = [];

  static get latest() {
    return FakeSpeechRecognition.instances[FakeSpeechRecognition.instances.length - 1] || null;
  }

  static reset() {
    FakeSpeechRecognition.instances = [];
  }

  constructor() {
    this.continuous = false;
    this.interimResults = false;
    this.maxAlternatives = 1;
    this.lang = "";
    this.onspeechstart = null;
    this.onresult = null;
    this.onerror = null;
    this.onend = null;

    this.start = vi.fn();
    this.stop = vi.fn();
    this.abort = vi.fn();

    FakeSpeechRecognition.instances.push(this);
  }

  emitResult(transcript, { isFinal = true } = {}) {
    const result = Object.assign([{ transcript }], { isFinal });
    this.onresult?.({
      results: [result],
      resultIndex: 0,
    });
  }

  emitError(error, message = "") {
    this.onerror?.({ error, message });
  }

  emitEnd() {
    this.onend?.();
  }
}

export function installSpeechRecognition(property = "SpeechRecognition") {
  FakeSpeechRecognition.reset();
  Object.defineProperty(window, property, {
    value: FakeSpeechRecognition,
    configurable: true,
    writable: true,
  });
  return FakeSpeechRecognition;
}

export function removeSpeechRecognition() {
  delete window.SpeechRecognition;
  delete window.webkitSpeechRecognition;
  FakeSpeechRecognition.reset();
}

export class FakeSpeechSynthesisUtterance {
  constructor(text = "") {
    this.text = text;
    this.lang = "";
    this.rate = 1;
    this.onend = null;
    this.onerror = null;
  }
}

export function installSpeechSynthesis() {
  const utterances = [];
  const synthesis = {
    speaking: false,
    speak: vi.fn((utterance) => {
      synthesis.speaking = true;
      utterances.push(utterance);
    }),
    cancel: vi.fn(() => {
      synthesis.speaking = false;
    }),
    utterances,
  };

  Object.defineProperty(window, "speechSynthesis", {
    value: synthesis,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, "SpeechSynthesisUtterance", {
    value: FakeSpeechSynthesisUtterance,
    configurable: true,
    writable: true,
  });

  return synthesis;
}

export function removeSpeechSynthesis() {
  delete window.speechSynthesis;
  delete window.SpeechSynthesisUtterance;
}

export class FakeMediaStreamTrack {
  constructor() {
    this.kind = "audio";
    this.readyState = "live";
    this.stop = vi.fn(() => {
      this.readyState = "ended";
    });
  }
}

export class FakeMediaStream {
  constructor(trackCount = 1) {
    this._tracks = Array.from({ length: trackCount }, () => new FakeMediaStreamTrack());
  }

  getTracks() {
    return this._tracks;
  }
}

export class FakeMediaRecorder {
  static instances = [];
  static supportedTypes = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
  static nextStopSize = 2048;
  static throwOnStart = false;

  static get latest() {
    return FakeMediaRecorder.instances[FakeMediaRecorder.instances.length - 1] || null;
  }

  static reset() {
    FakeMediaRecorder.instances = [];
    FakeMediaRecorder.supportedTypes = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"];
    FakeMediaRecorder.nextStopSize = 2048;
    FakeMediaRecorder.throwOnStart = false;
  }

  static isTypeSupported(type) {
    return FakeMediaRecorder.supportedTypes.includes(type);
  }

  constructor(stream, options = {}) {
    this.stream = stream;
    this.mimeType = options.mimeType || "audio/webm";
    this.state = "inactive";
    this.ondataavailable = null;
    this.onerror = null;
    this.onstop = null;

    this.start = vi.fn(() => {
      if (FakeMediaRecorder.throwOnStart) {
        throw new Error("MediaRecorder start failed");
      }
      this.state = "recording";
    });

    this.stop = vi.fn(() => {
      if (this.state === "inactive") return;
      this.state = "inactive";
      if (FakeMediaRecorder.nextStopSize > 0) {
        const chunk = new Blob([new Uint8Array(FakeMediaRecorder.nextStopSize)], { type: this.mimeType });
        this.ondataavailable?.({ data: chunk });
      }
      this.onstop?.();
    });

    FakeMediaRecorder.instances.push(this);
  }

  emitError(name = "UnknownError") {
    this.state = "inactive";
    this.onerror?.({ error: new Error(name) });
  }
}

export function installMediaRecorder({ getUserMediaImpl } = {}) {
  FakeMediaRecorder.reset();
  const streams = [];
  const getUserMedia = vi.fn(
    getUserMediaImpl ||
      (async () => {
        const stream = new FakeMediaStream();
        streams.push(stream);
        return stream;
      }),
  );

  Object.defineProperty(window, "MediaRecorder", {
    value: FakeMediaRecorder,
    configurable: true,
    writable: true,
  });

  Object.defineProperty(navigator, "mediaDevices", {
    value: { getUserMedia },
    configurable: true,
    writable: true,
  });

  return { getUserMedia, streams, FakeMediaRecorder };
}

export function removeMediaRecorder() {
  delete window.MediaRecorder;
  Object.defineProperty(navigator, "mediaDevices", {
    value: undefined,
    configurable: true,
    writable: true,
  });
  FakeMediaRecorder.reset();
}

export class FakeAnalyserNode {
  constructor() {
    this.fftSize = 256;
    this.disconnect = vi.fn();
  }

  getByteTimeDomainData(arr) {
    arr.fill(FakeAudioContext.nextSampleByte);
  }
}

export class FakeAudioContext {
  static instances = [];
  static nextSampleByte = 160;

  static get latest() {
    return FakeAudioContext.instances[FakeAudioContext.instances.length - 1] || null;
  }

  static reset() {
    FakeAudioContext.instances = [];
    FakeAudioContext.nextSampleByte = 160;
  }

  constructor() {
    this.state = "running";
    this.resume = vi.fn(async () => {});
    this.close = vi.fn(async () => {});
    this.analyser = new FakeAnalyserNode();
    this.source = {
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    this.createMediaStreamSource = vi.fn(() => this.source);
    this.createAnalyser = vi.fn(() => this.analyser);
    FakeAudioContext.instances.push(this);
  }
}

export function installAudioContext({ sampleByte = 160 } = {}) {
  FakeAudioContext.reset();
  FakeAudioContext.nextSampleByte = sampleByte;
  Object.defineProperty(window, "AudioContext", {
    value: FakeAudioContext,
    configurable: true,
    writable: true,
  });
  return FakeAudioContext;
}

export function removeAudioContext() {
  delete window.AudioContext;
  delete window.webkitAudioContext;
  FakeAudioContext.reset();
}
