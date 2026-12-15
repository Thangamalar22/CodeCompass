import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App.jsx";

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

const SAVED_CHATS = [
  { id: "chat-1", title: "Previous chat one", updated: 2000 },
  { id: "chat-2", title: "Previous chat two", updated: 1000 },
];

const CHAT_DETAILS = {
  "chat-1": {
    id: "chat-1",
    messages: [
      {
        id: 11,
        question: "What is in chat one?",
        answer: "Answer from chat one.",
        found: true,
        citations: [],
      },
    ],
  },
  "chat-2": {
    id: "chat-2",
    messages: [
      {
        id: 22,
        question: "What is in chat two?",
        answer: "Answer from chat two.",
        found: true,
        citations: [],
      },
    ],
  },
};

function installMockBackend() {
  let createdCount = 0;

  const fetchSpy = vi.fn(async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    const method = (init?.method || "GET").toUpperCase();
    const json = (data) =>
      new Response(JSON.stringify(data), {
        status: 200,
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
      return json(SAVED_CHATS);
    }
    if (url.endsWith("/chats/chat-1") && method === "GET") {
      return json(CHAT_DETAILS["chat-1"]);
    }
    if (url.endsWith("/chats/chat-2") && method === "GET") {
      return json(CHAT_DETAILS["chat-2"]);
    }
    if (url.endsWith("/chats") && method === "POST") {
      createdCount += 1;
      return json({ id: `chat-new-${createdCount}` });
    }
    if (url.includes("/chats/") && method === "PUT") {
      return json({ id: url.split("/").pop(), title: "First message" });
    }
    if (url.endsWith("/ask") && method === "POST") {
      const body = JSON.parse(init?.body || "{}");
      return json({
        answer: `Answer to: ${body.question}`,
        found: true,
        citations: [],
      });
    }
    return json({});
  });

  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

describe("Startup and repo-open chat selection", () => {
  beforeEach(() => {
    localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("(a) opening a repo with saved chats shows the empty new chat without loading or creating a chat", async () => {
    const user = userEvent.setup();
    const fetchSpy = installMockBackend();

    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Continue without signing in" }));
    await user.click(await screen.findByRole("button", { name: /owner\/demo/i }));

    expect(await screen.findByRole("heading", { name: /Ask about/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "What does this project do?" })).toBeInTheDocument();
    expect(screen.queryByText("Answer from chat one.")).not.toBeInTheDocument();

    const chatDetailGets = fetchSpy.mock.calls.filter(
      ([u, init]) => String(u).includes("/chats/chat-") && ((init?.method || "GET").toUpperCase() === "GET"),
    );
    const chatCreates = fetchSpy.mock.calls.filter(
      ([u, init]) => String(u).endsWith("/chats") && (init?.method || "GET").toUpperCase() === "POST",
    );
    expect(chatDetailGets).toHaveLength(0);
    expect(chatCreates).toHaveLength(0);
    expect(window.location.hash).toBe("#/r/owner%2Fdemo/ask");
  });

  it("(b) the History list still shows the saved chats", async () => {
    const user = userEvent.setup();
    installMockBackend();

    localStorage.setItem("entered", "1");
    localStorage.setItem("lastRepo", JSON.stringify({ repo: SAMPLE_REPO.repo, tab: "ask" }));

    render(<App />);

    await screen.findByRole("heading", { name: /Ask about/i }, { timeout: 5000 });
    await user.click(screen.getByRole("button", { name: "Chat history" }));

    const dialog = await screen.findByRole("dialog", { name: "Chat history" });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Previous chat one/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Previous chat two/i })).toBeInTheDocument();
  });

  it("(c) clicking a saved chat in History loads its messages", async () => {
    const user = userEvent.setup();
    installMockBackend();

    localStorage.setItem("entered", "1");
    localStorage.setItem("lastRepo", JSON.stringify({ repo: SAMPLE_REPO.repo, tab: "ask" }));

    render(<App />);

    await screen.findByRole("heading", { name: /Ask about/i }, { timeout: 5000 });
    await user.click(screen.getByRole("button", { name: "Chat history" }));
    await user.click(await screen.findByRole("button", { name: /^Previous chat one/i }));

    expect(await screen.findByText("What is in chat one?")).toBeInTheDocument();
    expect(screen.getByText("Answer from chat one.")).toBeInTheDocument();
    expect(window.location.hash).toBe("#/r/owner%2Fdemo/ask?chat=chat-1");
  });

  it("(d) sending the first message creates the chat once lazily", async () => {
    const user = userEvent.setup();
    const fetchSpy = installMockBackend();

    localStorage.setItem("entered", "1");
    localStorage.setItem("lastRepo", JSON.stringify({ repo: SAMPLE_REPO.repo, tab: "ask" }));

    render(<App />);

    const input = await screen.findByRole("textbox", { name: "Question" }, { timeout: 5000 });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "New chat" })).toBeEnabled();
    });

    const countChatPosts = () =>
      fetchSpy.mock.calls.filter(
        ([u, init]) => String(u).endsWith("/chats") && (init?.method || "GET").toUpperCase() === "POST",
      ).length;

    expect(countChatPosts()).toBe(0);

    await user.type(input, "First question");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await screen.findByRole("button", { name: "Copy answer" });
    expect(screen.getByText("Answer to: First question")).toBeInTheDocument();
    expect(countChatPosts()).toBe(1);
    await waitFor(() => {
      expect(window.location.hash).toBe("#/r/owner%2Fdemo/ask?chat=chat-new-1");
    });

    await user.type(screen.getByRole("textbox", { name: "Question" }), "Second question");
    await user.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: "Copy answer" })).toHaveLength(2);
    });
    expect(screen.getByText("Answer to: Second question")).toBeInTheDocument();
    expect(countChatPosts()).toBe(1);
  });

  it("(e) reload with a chat id in the hash restores that chat, while repo+tab only opens a new empty chat", async () => {
    installMockBackend();

    localStorage.setItem("entered", "1");
    localStorage.setItem("chatId:owner/demo", "chat-1");
    window.history.replaceState(null, "", "#/r/owner%2Fdemo/ask?chat=chat-2");

    const { unmount } = render(<App />);

    expect(await screen.findByText("What is in chat two?", {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByText("Answer from chat two.")).toBeInTheDocument();
    expect(window.location.hash).toBe("#/r/owner%2Fdemo/ask?chat=chat-2");

    unmount();

    window.history.replaceState(null, "", "#/r/owner%2Fdemo/ask");
    render(<App />);

    expect(await screen.findByRole("heading", { name: /Ask about/i }, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByText("Answer from chat one.")).not.toBeInTheDocument();
    expect(screen.queryByText("Answer from chat two.")).not.toBeInTheDocument();
  });

  it("(f) New chat button opens an empty chat and clears the chat id from the hash", async () => {
    const user = userEvent.setup();
    installMockBackend();

    localStorage.setItem("entered", "1");
    window.history.replaceState(null, "", "#/r/owner%2Fdemo/ask?chat=chat-1");

    render(<App />);

    expect(await screen.findByText("Answer from chat one.", {}, { timeout: 5000 })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "New chat" }));

    expect(await screen.findByRole("heading", { name: /Ask about/i })).toBeInTheDocument();
    expect(screen.queryByText("Answer from chat one.")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(window.location.hash).toBe("#/r/owner%2Fdemo/ask");
    });
  });
});
