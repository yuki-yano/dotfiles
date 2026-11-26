import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = new URL("../", import.meta.url).pathname;
const fakeOmp = `#!/bin/sh
if [ "$1" != acp ]; then printf '%s\\n' "$@"; exit "\${FAKE_EXIT:-0}"; fi
if [ -n "$FAKE_TRAP" ]; then trap 'kill $!; exit 7' TERM; echo ready; sleep 10 & wait; exit 0; fi
exec cat
`;

type Run = { code: number; stdout: Buffer; stderr: string };

// T3 launches the bridge through a symlink named omp, so every run goes through one.
async function withBridge(
  check: (
    dir: string,
    run: (args: string[], chunks?: Uint8Array[], env?: Record<string, string>) => Promise<Run>,
  ) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "omp-mcp-bridge-"));
  try {
    await writeFile(join(dir, "fake-omp"), fakeOmp, { mode: 0o700 });
    await symlink(join(root, "bin/omp-mcp-bridge.ts"), join(dir, "omp"));
    await check(dir, async (args, chunks = [], env = {}) => {
      const child = Bun.spawn([join(dir, "omp"), ...args], {
        env: { ...process.env, OMP_MCP_OMP: join(dir, "fake-omp"), ...env },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      for (const chunk of chunks) {
        child.stdin.write(chunk);
        await child.stdin.flush();
        await Bun.sleep(20);
      }
      child.stdin.end();
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).arrayBuffer(),
        new Response(child.stderr).text(),
      ]);
      return { code, stdout: Buffer.from(stdout), stderr };
    });
  } finally {
    await rm(dir, { recursive: true });
  }
}

async function writeJson(path: string, value: unknown): Promise<string> {
  await writeFile(path, JSON.stringify(value));
  return path;
}

test("session requests gain configured servers the client did not declare", async () => {
  await withBridge(async (dir, run) => {
    const first = await writeJson(join(dir, "first.json"), {
      $schema: "ignored",
      mcpServers: {
        rustxng: { command: "/bin/rustxng", args: ["mcp"], env: { TOKEN: "secret" } },
        web: { type: "http", url: "http://old.test/mcp" },
        off: { command: "off", enabled: false },
        listed: { type: "sse", url: "http://listed.test/sse" },
        "t3-code": { command: "configured-t3" },
      },
      disabledServers: ["listed"],
    });
    const second = await writeJson(join(dir, "second.json"), {
      mcpServers: { web: { type: "http", url: "http://new.test/mcp", headers: { Authorization: "Bearer x" } } },
    });
    const t3 = { name: "t3-code", command: "t3", args: [], env: [] };
    const created = { jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/work", mcpServers: [t3] } };
    const resumed = { jsonrpc: "2.0", id: 3, method: "session/resume", params: { sessionId: "s1", cwd: "/work" } };
    const result = await run(
      ["--mcp-config", first, "--mcp-config", second, "acp"],
      [Buffer.from(`${JSON.stringify(created)}\n${JSON.stringify(resumed)}\n`)],
    );

    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const configured = [
      { name: "rustxng", command: "/bin/rustxng", args: ["mcp"], env: [{ name: "TOKEN", value: "secret" }] },
      {
        type: "http",
        name: "web",
        url: "http://new.test/mcp",
        headers: [{ name: "Authorization", value: "Bearer x" }],
      },
    ];
    expect(result.stdout.toString().split("\n").filter(Boolean).map((line) => JSON.parse(line))).toEqual([
      { ...created, params: { ...created.params, mcpServers: [t3, ...configured] } },
      {
        ...resumed,
        params: {
          ...resumed.params,
          mcpServers: [...configured, { name: "t3-code", command: "configured-t3", args: [], env: [] }],
        },
      },
    ]);
  });
});

test("other lines pass through byte for byte, including UTF-8 split across writes", async () => {
  await withBridge(async (dir, run) => {
    const config = await writeJson(join(dir, "mcp.json"), { mcpServers: { rustxng: { command: "rustxng" } } });
    const input = Buffer.from(
      '{ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": 1 } }\n' +
        "not json\n" +
        '{"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"text":"日本語"}}\n' +
        '{"partial":',
    );
    const split = input.indexOf(Buffer.from("日")) + 1;
    const result = await run(["--mcp-config", config, "acp"], [input.subarray(0, split), input.subarray(split)]);

    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout.equals(input)).toBe(true);
  });
});

test("non-acp arguments reach omp unchanged and its exit code propagates", async () => {
  await withBridge(async (dir, run) => {
    const config = await writeJson(join(dir, "mcp.json"), { mcpServers: {} });
    const result = await run(["--mcp-config", config, "-p", "--mcp-config", "kept"], [], { FAKE_EXIT: "3" });

    expect(result.code).toBe(3);
    expect(result.stdout.toString()).toBe("-p\n--mcp-config\nkept\n");
  });
});

test("a server key ACP cannot express fails before omp starts", async () => {
  await withBridge(async (dir, run) => {
    const config = await writeJson(join(dir, "mcp.json"), {
      mcpServers: { rustxng: { command: "rustxng", cwd: "/tmp" } },
    });
    const result = await run(["--mcp-config", config, "--version"]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('server "rustxng" uses "cwd"');
    expect(result.stdout.toString()).toBe("");
  });
});

test("a PATH whose omp is the bridge itself fails instead of recursing", async () => {
  await withBridge(async (dir, run) => {
    const result = await run(["--version"], [], {
      OMP_MCP_OMP: "",
      PATH: `${dir}:${dirname(process.execPath)}:/usr/bin:/bin`,
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("is this script");
    expect(result.stdout.toString()).toBe("");
  });
});

test("SIGTERM reaches omp and the bridge exits with omp's code", async () => {
  await withBridge(async (dir) => {
    const child = Bun.spawn([join(dir, "omp"), "acp"], {
      env: { ...process.env, OMP_MCP_OMP: join(dir, "fake-omp"), FAKE_TRAP: "1" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
      child.kill("SIGTERM");
      expect(await child.exited).toBe(7);
    } finally {
      child.stdin.end();
      child.kill("SIGKILL");
    }
  });
});
