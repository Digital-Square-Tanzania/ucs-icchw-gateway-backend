import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { redactLogLine } from "../../utils/manager-audit-format.js";

function appName() {
  const raw = process.env.PM2_APP_NAME || "ucs-gateway-backend";
  return /^[A-Za-z0-9._-]{1,80}$/.test(raw) ? raw : "ucs-gateway-backend";
}

function logDirectory() {
  if (process.env.PM2_LOG_DIR) return path.resolve(process.env.PM2_LOG_DIR);
  const home = process.env.PM2_HOME ? path.resolve(process.env.PM2_HOME) : path.join(os.homedir(), ".pm2");
  return path.join(home, "logs");
}

function isInside(dir, file) {
  const root = path.resolve(dir);
  const target = path.resolve(file);
  return target === root || target.startsWith(`${root}${path.sep}`);
}

function findLogFile(dir, stream) {
  const suffix = stream === "error" ? "-error.log" : "-out.log";
  const exact = path.resolve(dir, `${appName()}${suffix}`);
  if (!isInside(dir, exact)) return null;
  if (fs.existsSync(exact)) return exact;
  if (!fs.existsSync(dir)) return null;
  const matches = fs
    .readdirSync(dir)
    .filter((name) => name.includes(appName()) && name.endsWith(suffix))
    .sort();
  if (!matches.length) return null;
  const chosen = path.resolve(dir, matches[matches.length - 1]);
  return isInside(dir, chosen) ? chosen : null;
}

export function resolveServerLogFiles(source) {
  const dir = logDirectory();
  const wanted = source === "out" || source === "error" ? [source] : ["out", "error"];
  return wanted
    .map((stream) => {
      const file = findLogFile(dir, stream);
      return file ? { stream, file, name: path.basename(file) } : { stream, file: null, name: `${appName()}-${stream === "error" ? "error" : "out"}.log` };
    });
}

function writeEvent(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function readLastLines(file, maxLines) {
  const stat = fs.statSync(file);
  const size = Math.min(stat.size, 1024 * 1024);
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(size);
    fs.readSync(fd, buffer, 0, size, Math.max(0, stat.size - size));
    return buffer.toString("utf8").split(/\r?\n/).filter((line) => line.length).slice(-maxLines);
  } finally {
    fs.closeSync(fd);
  }
}

function followWithTail(file, lines, onLine) {
  const child = spawn("tail", ["-n", String(lines), "-F", file], { stdio: ["ignore", "pipe", "pipe"] });
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() ?? "";
    for (const line of parts) onLine(line);
  });
  return child;
}

/**
 * Server-sent stream of the PM2 out/error logs for this gateway process.
 * The file set is fixed to the app name. Callers cannot choose an arbitrary path.
 */
export function streamServerLogs(req, res) {
  const lines = Math.min(1000, Math.max(0, Number.parseInt(req.query.lines, 10) || 200));
  const source = ["out", "error", "both"].includes(req.query.source) ? req.query.source : "both";
  const files = resolveServerLogFiles(source);

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();

  const found = files.filter((entry) => entry.file);
  const missing = files.filter((entry) => !entry.file).map((entry) => entry.name);
  if (!found.length) {
    writeEvent(res, "status", {
      level: "warn",
      message: `No PM2 log files were found in ${logDirectory()}. Expected ${missing.join(" and ")}.`,
    });
  } else {
    writeEvent(res, "status", {
      level: "ok",
      message: `Following ${found.map((entry) => entry.name).join(" and ")}`,
    });
    if (missing.length) {
      writeEvent(res, "status", { level: "warn", message: `Missing ${missing.join(" and ")}` });
    }
  }

  const children = [];
  for (const entry of found) {
    try {
      const child = followWithTail(entry.file, lines, (line) => {
        if (!line) return;
        writeEvent(res, "line", { stream: entry.stream, line: redactLogLine(line) });
      });
      child.on("error", () => {
        try {
          for (const line of readLastLines(entry.file, lines || 200)) {
            writeEvent(res, "line", { stream: entry.stream, line: redactLogLine(line) });
          }
        } catch {
          // The saved file could not be read. The status line below still explains that follow failed.
        }
        writeEvent(res, "status", { level: "warn", message: `Could not follow ${entry.name}. Showing the last saved lines only.` });
      });
      children.push(child);
    } catch {
      for (const line of readLastLines(entry.file, lines || 200)) {
        writeEvent(res, "line", { stream: entry.stream, line: redactLogLine(line) });
      }
      writeEvent(res, "status", { level: "warn", message: `Could not follow ${entry.name}. Showing the last saved lines only.` });
    }
  }

  const ping = setInterval(() => {
    if (!res.writableEnded) res.write(": ping\n\n");
  }, 15000);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(ping);
    for (const child of children) child.kill("SIGTERM");
    if (!res.writableEnded) res.end();
  };
  req.on("close", close);
}
