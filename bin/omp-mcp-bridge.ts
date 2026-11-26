#!/usr/bin/env bun

import { readFileSync, realpathSync } from "node:fs";

type Pair = { name: string; value: string };
type McpServer =
  | { name: string; command: string; args: string[]; env: Pair[] }
  | { type: "http" | "sse"; name: string; url: string; headers: Pair[] };

const sessionMethods = new Set<unknown>(["session/new", "session/load", "session/resume", "session/fork"]);
const serverKeys = {
  stdio: ["type", "command", "args", "env", "enabled"],
  http: ["type", "url", "headers", "enabled"],
  sse: ["type", "url", "headers", "enabled"],
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
const isStringMap = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((item) => typeof item === "string");

function toServer(file: string, name: string, raw: unknown): McpServer | undefined {
  function fail(problem: string): never {
    throw new Error(`${file}: server "${name}" ${problem}`);
  }
  function pairs(field: string, value: unknown = {}): Pair[] {
    if (!isStringMap(value)) fail(`${field} must map names to strings`);
    return Object.entries(value).map(([name, value]) => ({ name, value }));
  }

  if (!isRecord(raw)) fail("must be an object");
  const type = raw.type ?? "stdio";
  if (type !== "stdio" && type !== "http" && type !== "sse") fail(`has unsupported type ${JSON.stringify(type)}`);
  const unsupported = Object.keys(raw).find((key) => !serverKeys[type].includes(key));
  if (unsupported) fail(`uses "${unsupported}", which ACP cannot pass to omp`);
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") fail("enabled must be a boolean");

  let server: McpServer;
  if (type === "stdio") {
    if (typeof raw.command !== "string") fail("command must be a string");
    const args = raw.args ?? [];
    if (!isStrings(args)) fail("args must be an array of strings");
    server = { name, command: raw.command, args, env: pairs("env", raw.env) };
  } else {
    if (typeof raw.url !== "string") fail("url must be a string");
    server = { type, name, url: raw.url, headers: pairs("headers", raw.headers) };
  }
  return raw.enabled === false ? undefined : server;
}

// A later file's entry replaces an earlier one of the same name, and disabledServers applies across all files.
function loadServers(files: string[]): McpServer[] {
  const servers = new Map<string, McpServer | undefined>();
  const disabled = new Set<string>();
  for (const file of files) {
    let config: unknown;
    try {
      config = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isRecord(config) || !isRecord(config.mcpServers)) throw new Error(`${file}: mcpServers must be an object`);
    const disabledServers = config.disabledServers ?? [];
    if (!isStrings(disabledServers)) throw new Error(`${file}: disabledServers must be an array of strings`);
    for (const name of disabledServers) disabled.add(name);
    for (const [name, raw] of Object.entries(config.mcpServers)) servers.set(name, toServer(file, name, raw));
  }
  return [...servers.values()].filter((server): server is McpServer =>
    server !== undefined && !disabled.has(server.name)
  );
}

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

function injectServers(line: Uint8Array, servers: McpServer[]): Uint8Array {
  let message: unknown;
  try {
    message = JSON.parse(decoder.decode(line));
  } catch {
    return line;
  }
  if (!isRecord(message) || !sessionMethods.has(message.method) || !isRecord(message.params)) return line;
  const client: unknown[] = Array.isArray(message.params.mcpServers) ? message.params.mcpServers : [];
  const declared = new Set(client.map((server) => isRecord(server) ? server.name : undefined));
  message.params.mcpServers = [...client, ...servers.filter((server) => !declared.has(server.name))];
  return encoder.encode(JSON.stringify(message) + "\n");
}

async function pump(input: ReadableStream<Uint8Array>, output: Bun.FileSink, servers: McpServer[]): Promise<void> {
  // A line spans many chunks when a message is large; it is only joined once its newline arrives.
  let pending: Uint8Array[] = [];
  for await (const chunk of input) {
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      pending.push(chunk.subarray(start, end + 1));
      output.write(injectServers(Buffer.concat(pending), servers));
      pending = [];
      start = end + 1;
    }
    if (start < chunk.length) pending.push(chunk.slice(start));
    await output.flush();
  }
  for (const part of pending) output.write(part);
  await output.end();
}

try {
  const argv = process.argv.slice(2);
  const files: string[] = [];
  while (argv[0] === "--mcp-config") {
    const file = argv[1];
    if (!file) throw new Error("--mcp-config requires a file");
    files.push(file);
    argv.splice(0, 2);
  }
  const servers = loadServers(files);

  const omp = Bun.which(process.env.OMP_MCP_OMP || "omp");
  if (!omp) throw new Error(`cannot find ${process.env.OMP_MCP_OMP || "omp in PATH"}; set OMP_MCP_OMP to the real omp`);
  if (realpathSync(omp) === realpathSync(import.meta.path)) {
    throw new Error(`${omp} is this script; set OMP_MCP_OMP to the real omp`);
  }

  const acp = argv[0] === "acp";
  const child = Bun.spawn([omp, ...argv], { stdin: acp ? "pipe" : "inherit", stdout: "inherit", stderr: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  if (acp) {
    pump(Bun.stdin.stream(), child.stdin as Bun.FileSink, servers).catch((error) => {
      console.error(`omp-mcp-bridge.ts: ${error instanceof Error ? error.message : String(error)}`);
      child.kill();
    });
  }
  // Bun resolves a signal-killed child to 128 + the signal number.
  process.exit(await child.exited);
} catch (error) {
  console.error(`omp-mcp-bridge.ts: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
