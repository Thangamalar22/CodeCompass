import fs from "node:fs";
import path from "node:path";
import { chromium, defineConfig } from "@playwright/test";

function resolveCachedChromiumExecutable() {
  const defaultPath = chromium.executablePath();
  if (defaultPath && fs.existsSync(defaultPath)) return undefined;

  const cacheRoot = path.join(
    process.env.LOCALAPPDATA || process.env.HOME || "",
    "ms-playwright",
  );
  if (!fs.existsSync(cacheRoot)) return undefined;

  const entries = fs.readdirSync(cacheRoot).filter((d) => d.startsWith("chromium-")).sort().reverse();
  for (const dir of entries) {
    const winExe = path.join(cacheRoot, dir, "chrome-win64", "chrome.exe");
    if (fs.existsSync(winExe)) return winExe;
    const linuxExe = path.join(cacheRoot, dir, "chrome-linux", "chrome");
    if (fs.existsSync(linuxExe)) return linuxExe;
  }
  return undefined;
}

const executablePath = resolveCachedChromiumExecutable();

export default defineConfig({
  testDir: "./e2e",
  timeout: 30_000,
  fullyParallel: false,
  reporter: "list",
  use: {
    baseURL: "http://localhost:4173",
    headless: true,
    launchOptions: executablePath ? { executablePath } : undefined,
  },
});
