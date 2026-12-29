import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export class HttpError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function remainingMs(deadlineAt?: number): number | null {
  if (!deadlineAt) return null;
  return deadlineAt - Date.now();
}

function cappedTimeout(timeoutMs: number, deadlineAt?: number): number {
  const remaining = remainingMs(deadlineAt);
  if (remaining == null) return timeoutMs;
  if (remaining <= 250) {
    throw new Error("Исчерпан лимит времени запроса");
  }
  return Math.max(250, Math.min(timeoutMs, remaining));
}

function curlExecTimeout(timeoutMs: number): number {
  return timeoutMs + 1_500;
}

function describeError(error: unknown, url: string, timeoutMs: number): Error {
  if (error instanceof Error && error.name === "AbortError") {
    return new Error(`Таймаут ${timeoutMs} мс: ${url}`);
  }
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause;
    const causeMessage = cause instanceof Error ? cause.message : "";
    return new Error(causeMessage ? `${error.message}: ${causeMessage}` : error.message);
  }
  return new Error(`Не удалось загрузить ${url}`);
}

function isTlsOrNetworkError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.message} ${String((error as Error & { cause?: unknown }).cause ?? "")}` : String(error);
  return /SSL|TLS|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket|network|fetch failed|curl/i.test(text);
}

async function curlText(url: string, timeoutMs: number, http1: boolean): Promise<string> {
  const seconds = Math.max(5, Math.ceil(timeoutMs / 1000));
  const args = [
    "-sS",
    "-L",
    ...(http1 ? ["--http1.1"] : []),
    "--max-time",
    String(seconds),
    "-A",
    USER_AGENT,
    "-H",
    "Accept: text/html,application/xhtml+xml",
    "-H",
    "Accept-Language: ru-RU,ru;q=0.9",
    url,
  ];
  const { stdout } = await execFileAsync("curl", args, {
    maxBuffer: 12_000_000,
    timeout: curlExecTimeout(timeoutMs),
  });
  if (!stdout || stdout.length < 200) {
    throw new Error(`Пустой ответ curl: ${url}`);
  }
  return stdout;
}

async function fetchWithCurl(url: string, timeoutMs: number, deadlineAt?: number): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const attemptTimeout = cappedTimeout(timeoutMs, deadlineAt);
      return await curlText(url, attemptTimeout, attempt % 2 === 0);
    } catch (error) {
      lastError = error;
      const remaining = remainingMs(deadlineAt);
      if (remaining != null && remaining <= 400) break;
      await sleep(250 * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`curl не смог загрузить ${url}`);
}

export async function fetchText(
  url: string,
  timeoutMs: number,
  retries = 1,
  deadlineAt?: number,
): Promise<{ url: string; status: number; text: string }> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const attemptTimeout = cappedTimeout(timeoutMs, deadlineAt);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), attemptTimeout);
    try {
      const response = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
        },
      });
      const text = await response.text();
      if (!response.ok) {
        throw new HttpError(`HTTP ${response.status} для ${url}`, response.status);
      }
      return { url: response.url || url, status: response.status, text };
    } catch (error) {
      lastError = error;
      if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
        throw error;
      }
      const remaining = remainingMs(deadlineAt);
      if (remaining != null && remaining <= 400) break;
      if (attempt < retries) {
        await sleep(250 * (attempt + 1));
      }
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    const text = await fetchWithCurl(url, timeoutMs, deadlineAt);
    return { url, status: 200, text };
  } catch (curlError) {
    lastError = curlError ?? lastError;
  }

  throw describeError(lastError, url, timeoutMs);
}

async function curlBinary(
  url: string,
  timeoutMs: number,
  http1: boolean,
): Promise<{ contentType: string; buffer: Buffer }> {
  const seconds = Math.max(3, Math.ceil(timeoutMs / 1000));
  const tempFile = path.join(os.tmpdir(), `poster-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  try {
    const { stdout } = await execFileAsync(
      "curl",
      [
        "-sS",
        "-L",
        ...(http1 ? ["--http1.1"] : []),
        "--max-time",
        String(seconds),
        "-A",
        USER_AGENT,
        "-H",
        "Referer:",
        "-o",
        tempFile,
        "-w",
        "%{http_code} %{content_type}",
        url,
      ],
      { timeout: curlExecTimeout(timeoutMs) },
    );
    const [statusText, ...typeParts] = stdout.trim().split(" ");
    const status = Number(statusText);
    const contentType = typeParts.join(" ") || "application/octet-stream";
    if (!Number.isFinite(status) || status >= 400) {
      throw new HttpError(`HTTP ${status || "?"} для ${url}`, status || 500);
    }
    if (!contentType.startsWith("image/")) {
      throw new Error(`Ответ не является изображением: ${url}`);
    }
    const buffer = await fs.readFile(tempFile);
    if (buffer.length < 32) {
      throw new Error(`Пустое изображение: ${url}`);
    }
    return { contentType, buffer };
  } finally {
    await fs.unlink(tempFile).catch(() => undefined);
  }
}

export async function fetchBinary(
  url: string,
  timeoutMs: number,
  retries = 1,
  deadlineAt?: number,
): Promise<{ contentType: string; buffer: Buffer }> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const attemptTimeout = cappedTimeout(timeoutMs, deadlineAt);
    try {
      if (attempt === 0) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), attemptTimeout);
        try {
          const response = await fetch(url, {
            method: "GET",
            redirect: "follow",
            signal: controller.signal,
            headers: {
              "User-Agent": USER_AGENT,
              Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
            },
          });
          if (!response.ok) {
            throw new HttpError(`HTTP ${response.status} для ${url}`, response.status);
          }
          const contentType = response.headers.get("content-type") || "application/octet-stream";
          if (!contentType.startsWith("image/")) {
            throw new Error(`Ответ не является изображением: ${url}`);
          }
          const buffer = Buffer.from(await response.arrayBuffer());
          if (buffer.length < 32) {
            throw new Error(`Пустое изображение: ${url}`);
          }
          return { contentType, buffer };
        } finally {
          clearTimeout(timer);
        }
      }
      return await curlBinary(url, attemptTimeout, attempt % 2 === 1);
    } catch (error) {
      lastError = error;
      if (error instanceof HttpError && error.status >= 400 && error.status < 500 && !isTlsOrNetworkError(error)) {
        throw error;
      }
      const remaining = remainingMs(deadlineAt);
      if (remaining != null && remaining <= 400) break;
      if (attempt < retries) {
        await sleep(200 * (attempt + 1));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Не удалось загрузить ${url}`);
}

export async function fetchJson<T>(url: string, timeoutMs: number): Promise<T | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "application/json,text/plain,*/*",
          "Cache-Control": "no-cache",
        },
      });
      if (!response.ok) return null;
      return (await response.json()) as T;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    try {
      const seconds = Math.max(5, Math.ceil(timeoutMs / 1000));
      const { stdout } = await execFileAsync(
        "curl",
        ["-sS", "-L", "--fail", "--max-time", String(seconds), "-A", USER_AGENT, "-H", "Accept: application/json", url],
        { maxBuffer: 12_000_000, timeout: curlExecTimeout(timeoutMs) },
      );
      if (!stdout) return null;
      return JSON.parse(stdout) as T;
    } catch {
      return null;
    }
  }
}
