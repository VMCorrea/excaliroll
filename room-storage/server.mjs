import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";

import { ClassicLevel } from "classic-level";

const root = resolve(process.env.ROOM_STORAGE_DIRECTORY || "data");
const files = resolve(root, "files");
await mkdir(files, { recursive: true });

const db = new ClassicLevel(resolve(root, "scenes"), {
  valueEncoding: "buffer",
});
await db.open();

// Serialize each room's revision check and write within this process.
const pending = new Map();
async function saveScene(room, request, payload) {
  const previous = pending.get(room) ?? Promise.resolve();
  const save = previous
    .catch(() => {})
    .then(async () => {
      const current = await db.get(room);
      const revision = current
        ? `"${current.subarray(0, 36).toString()}"`
        : null;
      if (
        revision
          ? request.headers["if-match"] !== revision
          : request.headers["if-none-match"] !== "*"
      ) {
        return null;
      }

      const nextRevision = randomUUID();
      await db.put(room, Buffer.concat([Buffer.from(nextRevision), payload]), {
        sync: true,
      });
      return `"${nextRevision}"`;
    });
  pending.set(room, save);
  try {
    return await save;
  } finally {
    if (pending.get(room) === save) {
      pending.delete(room);
    }
  }
}

const maxPayloadBytes = 16 * 1024 * 1024;
async function readPayload(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxPayloadBytes) {
      request.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const server = createServer(async (request, response) => {
  response.setHeader("Cache-Control", "no-store");
  const send = (status, data) => {
    response.statusCode = status;
    response.end(data);
  };

  try {
    const path = /^\/room-storage\/(scene|files\/([\w-]{1,128}))$/.exec(
      request.url,
    );
    if (!path) {
      return send(404);
    }

    // The browser derives this storage capability from the invite key.
    const authorization = /^Bearer ([a-f0-9]{64})$/.exec(
      request.headers.authorization ?? "",
    );
    if (!authorization) {
      return send(401);
    }

    const room = authorization[1];
    const fileId = path[2];
    const directory = resolve(files, room);
    const file = fileId && resolve(directory, fileId);
    response.setHeader("Content-Type", "application/octet-stream");

    if (request.method === "GET") {
      if (file) {
        return send(200, await readFile(file));
      }
      const scene = await db.get(room);
      if (!scene) {
        return send(404);
      }
      response.setHeader("ETag", `"${scene.subarray(0, 36).toString()}"`);
      return send(200, scene.subarray(36));
    }

    if (request.method !== "PUT") {
      response.setHeader("Allow", "GET, PUT");
      return send(405);
    }

    const payload = await readPayload(request);
    if (!payload) {
      return send(413);
    }
    // An AES-GCM payload includes a 16-byte tag. Scenes also carry a 12-byte IV.
    if (payload.length < (file ? 16 : 28)) {
      return send(400);
    }

    if (file) {
      await mkdir(directory, { recursive: true });
      const temporary = resolve(directory, `${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, payload, { flag: "wx" });
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true });
      }
    } else {
      const revision = await saveScene(room, request, payload);
      if (!revision) {
        return send(412);
      }
      response.setHeader("ETag", revision);
    }

    return send(204);
  } catch (error) {
    if (error.code === "ENOENT" && request.method === "GET") {
      return send(404);
    }
    console.error("Room storage request failed", error);
    return send(500);
  }
});

server.listen(Number(process.env.ROOM_STORAGE_PORT ?? 3003), () => {
  console.log("Room storage listening on port", server.address().port);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => server.close(() => db.close()));
}
