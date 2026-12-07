import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("persists rooms and files and rejects concurrent stale writes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "excaliroll-storage-"));
  let stop;

  async function start() {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("./server.mjs", import.meta.url))],
      {
        env: {
          ...process.env,
          ROOM_STORAGE_DIRECTORY: directory,
          ROOM_STORAGE_PORT: "0",
        },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    const exit = once(child, "exit");
    stop = async () => {
      child.kill();
      await exit;
    };

    const output = createInterface({ input: child.stdout });
    const port = await Promise.race([
      once(output, "line").then(([line]) => Number(line.split(" ").at(-1))),
      exit.then(([code]) => {
        throw new Error(`Room storage stopped during startup (${code})`);
      }),
    ]);
    const url = `http://127.0.0.1:${port}/room-storage/`;
    return (path, init) =>
      fetch(url + path, {
        ...init,
        headers: {
          Authorization: `Bearer ${"a".repeat(64)}`,
          ...init?.headers,
        },
      });
  }

  try {
    let request = await start();
    assert.equal((await request("scene")).status, 404);
    assert.equal(
      (await request("scene", { headers: { Authorization: "" } })).status,
      401,
    );

    const payload = Buffer.alloc(32, 1);
    const created = await request("scene", {
      method: "PUT",
      headers: { "If-None-Match": "*" },
      body: payload,
    });
    assert.equal(created.status, 204);

    const updates = await Promise.all(
      [2, 3].map((value) =>
        request("scene", {
          method: "PUT",
          headers: { "If-Match": created.headers.get("ETag") },
          body: Buffer.alloc(32, value),
        }),
      ),
    );
    assert.deepEqual(updates.map(({ status }) => status).sort(), [204, 412]);
    const winner = updates.findIndex(({ ok }) => ok);

    const file = await request("files/map", { method: "PUT", body: payload });
    assert.equal(file.status, 204);
    await stop();

    request = await start();
    const scene = await request("scene");
    assert.equal(
      scene.headers.get("ETag"),
      updates[winner].headers.get("ETag"),
    );
    assert.deepEqual(
      Buffer.from(await scene.arrayBuffer()),
      Buffer.alloc(32, winner + 2),
    );
    assert.deepEqual(
      Buffer.from(await (await request("files/map")).arrayBuffer()),
      payload,
    );
    assert.equal(
      (
        await request("scene", {
          headers: { Authorization: `Bearer ${"b".repeat(64)}` },
        })
      ).status,
      404,
    );
  } finally {
    await stop?.();
    await rm(directory, { recursive: true, force: true });
  }
});
