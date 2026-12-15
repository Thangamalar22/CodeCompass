import { expect, test } from "@playwright/test";
import { build, preview } from "vite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
      code: "def attention(q, k):\n    return q @ k.T",
    },
  ],
};

let previewServer;

test.beforeAll(async () => {
  if (!fs.existsSync(path.join(frontendDir, "dist", "index.html"))) {
    await build({ root: frontendDir, logLevel: "silent" });
  }
  previewServer = await preview({
    root: frontendDir,
    configFile: false,
    preview: { port: 4173, strictPort: true, host: "localhost" },
  });
});

test.afterAll(async () => {
  if (!previewServer) return;
  previewServer.httpServer?.closeAllConnections?.();
  await previewServer.close();
});

async function mockBackendRoutes(page, { transcribeStatus = 200 } = {}) {
  await page.route("http://localhost:8000/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const corsHeaders = {
      "Access-Control-Allow-Origin": "http://localhost:4173",
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    };

    if (req.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: corsHeaders });
      return;
    }

    const fulfillJson = (data, status = 200) =>
      route.fulfill({
        status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });

    if (url.pathname === "/auth/me") {
      await fulfillJson({ logged_in: false, configured: false });
      return;
    }
    if (url.pathname === "/repos") {
      await fulfillJson([{ repo: SAMPLE_REPO.repo, files: 1, commit: SAMPLE_REPO.commit }]);
      return;
    }
    if (url.pathname === `/repos/${encodeURIComponent(SAMPLE_REPO.repo)}`) {
      await fulfillJson(SAMPLE_REPO);
      return;
    }
    if (url.pathname === "/chats" && req.method() === "GET") {
      await fulfillJson([]);
      return;
    }
    if (url.pathname === "/chats" && req.method() === "POST") {
      await fulfillJson({ id: "chat-e2e-1" });
      return;
    }
    if (url.pathname === "/chats/chat-e2e-1" && req.method() === "PUT") {
      await fulfillJson({ id: "chat-e2e-1", title: "show me client attention py" });
      return;
    }
    if (url.pathname === "/transcribe" && req.method() === "POST") {
      if (transcribeStatus === 503) {
        await fulfillJson({ detail: "Voice transcription is not configured" }, 503);
        return;
      }
      await fulfillJson({ text: "show me client attention py" });
      return;
    }
    if (url.pathname === "/ask" && req.method() === "POST") {
      await fulfillJson({
        answer: "Attention computes query key similarity[1].",
        found: true,
        citations: [
          {
            number: 1,
            path: "client/attention.py",
            symbol: "attention",
            start_line: 1,
            end_line: 10,
          },
        ],
      });
      return;
    }

    await fulfillJson({});
  });
}

test("voice recording -> /transcribe -> ask -> citation chip -> read aloud end-to-end", async ({ page }) => {
  await page.addInitScript(() => {
    window.__trackStops = 0;
    window.__spokenUtterances = [];

    class FakeMediaRecorder {
      static isTypeSupported(t) {
        return t === "audio/webm;codecs=opus";
      }

      constructor(stream, opts = {}) {
        this.stream = stream;
        this.mimeType = opts.mimeType || "audio/webm";
        this.state = "inactive";
        this.ondataavailable = null;
        this.onstop = null;
      }

      start() {
        this.state = "recording";
      }

      stop() {
        this.state = "inactive";
        const chunk = new Blob([new Uint8Array(2048)], { type: this.mimeType });
        this.ondataavailable?.({ data: chunk });
        this.onstop?.();
      }
    }

    window.MediaRecorder = FakeMediaRecorder;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        async getUserMedia() {
          return {
            getTracks() {
              return [
                {
                  stop() {
                    window.__trackStops += 1;
                  },
                },
              ];
            },
          };
        },
      },
    });

    window.SpeechSynthesisUtterance = class FakeSpeechSynthesisUtterance {
      constructor(text = "") {
        this.text = text;
        this.lang = "";
        this.rate = 1;
        this.onend = null;
        this.onerror = null;
      }
    };

    Object.defineProperty(window, "speechSynthesis", {
      value: {
        speaking: false,
        speak(utterance) {
          this.speaking = true;
          window.__spokenUtterances.push(utterance.text);
        },
        cancel() {
          this.speaking = false;
        },
      },
      configurable: true,
      writable: true,
    });
  });

  await mockBackendRoutes(page);
  await page.goto("/");

  await page.getByRole("button", { name: "Continue without signing in" }).click();
  await page.getByRole("button", { name: /owner\/demo/i }).click();

  const questionInput = page.getByRole("textbox", { name: "Question" });
  await expect(questionInput).toBeVisible();

  await page.getByRole("button", { name: "Voice input" }).click();
  await expect(page.getByRole("button", { name: "Stop voice input" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".voice-timer")).toBeVisible();

  await page.getByRole("button", { name: "Stop voice input" }).click();

  await expect(questionInput).toHaveValue("show me client attention py");
  expect(await page.evaluate(() => window.__trackStops)).toBe(1);

  await page.getByRole("button", { name: "Send" }).click();

  await expect(page.locator(".msg-user")).toHaveText("show me client attention py");
  await expect(page.locator(".answer")).toContainText("Attention computes query key similarity");
  await expect(page.getByRole("button", { name: "[1] client/attention.py:1" })).toBeVisible();

  const readAloudBtn = page.getByRole("button", { name: "Read answer aloud" });
  await expect(readAloudBtn).toBeVisible();
  await readAloudBtn.click();

  const spoken = await page.evaluate(() => window.__spokenUtterances);
  expect(spoken).toEqual(["Attention computes query key similarity."]);
});

test("falls back to Web Speech when MediaRecorder is unavailable", async ({ page }) => {
  await page.addInitScript(() => {
    delete window.MediaRecorder;
    window.__latestRecognition = null;

    class FakeSpeechRecognition {
      constructor() {
        this.continuous = false;
        this.interimResults = false;
        this.maxAlternatives = 1;
        this.lang = "";
        this.onspeechstart = null;
        this.onresult = null;
        this.onerror = null;
        this.onend = null;
        window.__latestRecognition = this;
      }

      start() {}
      stop() { this.onend?.(); }
      abort() {}
    }

    window.SpeechRecognition = FakeSpeechRecognition;
    window.__emitSpeechResult = (transcript, isFinal = true) => {
      const rec = window.__latestRecognition;
      if (!rec || !rec.onresult) return;
      const result = Object.assign([{ transcript }], { isFinal });
      rec.onresult({ results: [result], resultIndex: 0 });
    };
  });

  await mockBackendRoutes(page);
  await page.goto("/");

  await page.getByRole("button", { name: "Continue without signing in" }).click();
  await page.getByRole("button", { name: /owner\/demo/i }).click();

  const questionInput = page.getByRole("textbox", { name: "Question" });
  await expect(questionInput).toBeVisible();

  await page.getByRole("button", { name: "Voice input" }).click();
  await expect(page.getByRole("button", { name: "Stop voice input" })).toHaveAttribute("aria-pressed", "true");

  await page.evaluate(() => {
    window.__emitSpeechResult("show me client attention py");
  });
  await expect(questionInput).toHaveValue("show me client attention py");
});
