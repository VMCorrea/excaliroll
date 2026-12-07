import { toBrandedType } from "@excalidraw/common";
import { hashElementsVersion } from "@excalidraw/element";
import { reconcileElements } from "@excalidraw/excalidraw";
import {
  decryptData,
  encryptData,
  IV_LENGTH_BYTES,
} from "@excalidraw/excalidraw/data/encryption";
import { restoreElements } from "@excalidraw/excalidraw/data/restore";

import type { ExcalidrawElement, FileId } from "@excalidraw/element/types";
import type { RemoteExcalidrawElement } from "@excalidraw/excalidraw/data/reconcile";
import type { AppState } from "@excalidraw/excalidraw/types";

import { loadEncryptedFiles } from "./encryptedFiles";
import { getSyncableElements } from "./syncable";

import type { Socket } from "socket.io-client";

import type Portal from "../collab/Portal";
import type { SyncableExcalidrawElement } from "./syncable";

export const useLevelRoomStorage =
  import.meta.env.VITE_APP_ROOM_STORAGE === "leveldb";

export const createLevelRoomStorage = (
  getOwnerWindow: () => Window | null | undefined,
) => {
  const savedVersions = new WeakMap<Socket, number>();

  const roomRequest = async (roomId: string, roomKey: string) => {
    const ownerWindow = getOwnerWindow();
    if (!ownerWindow) {
      throw new Error("Room storage requires a mounted editor");
    }
    // Keep the original prefix so previously saved invites still find their rooms.
    const digest = await ownerWindow.crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`excalirow:room-storage:${roomId}:${roomKey}`),
    );
    const capability = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");

    return (path: string, init?: RequestInit) =>
      ownerWindow.fetch(`/room-storage/${path}`, {
        ...init,
        headers: {
          ...init?.headers,
          Authorization: `Bearer ${capability}`,
        },
      });
  };

  const readScene = async (
    request: Awaited<ReturnType<typeof roomRequest>>,
    roomKey: string,
    deleteInvisibleElements = false,
  ) => {
    const response = await request("scene");
    if (response.status === 404) {
      return null;
    }
    const revision = response.headers.get("ETag");
    if (!response.ok || !revision) {
      throw new Error(`Room scene read failed (${response.status})`);
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    const decrypted = await decryptData(
      bytes.subarray(0, IV_LENGTH_BYTES),
      bytes.subarray(IV_LENGTH_BYTES),
      roomKey,
    );
    const elements = getSyncableElements(
      restoreElements(JSON.parse(new TextDecoder().decode(decrypted)), null, {
        deleteInvisibleElements,
      }),
    );
    return { revision, elements };
  };

  const isSaved = (portal: Portal, elements: readonly ExcalidrawElement[]) =>
    !portal.socket ||
    !portal.roomId ||
    !portal.roomKey ||
    savedVersions.get(portal.socket) === hashElementsVersion(elements);

  return {
    isSaved,

    async save(
      portal: Portal,
      elements: readonly SyncableExcalidrawElement[],
      appState: AppState,
    ) {
      const { roomId, roomKey, socket } = portal;
      if (!roomId || !roomKey || !socket || isSaved(portal, elements)) {
        return null;
      }

      const request = await roomRequest(roomId, roomKey);
      for (let attempt = 0; attempt < 5; attempt++) {
        const current = await readScene(request, roomKey);
        const reconciled = current
          ? getSyncableElements(
              reconcileElements(
                elements,
                toBrandedType<RemoteExcalidrawElement[]>(current.elements),
                appState,
              ),
            )
          : elements;
        const { encryptedBuffer, iv } = await encryptData(
          roomKey,
          JSON.stringify(reconciled),
        );
        const payload = new Uint8Array(iv.length + encryptedBuffer.byteLength);
        payload.set(iv);
        payload.set(new Uint8Array(encryptedBuffer), iv.length);
        const response = await request("scene", {
          method: "PUT",
          headers: current
            ? { "If-Match": current.revision }
            : { "If-None-Match": "*" },
          body: payload,
        });
        if (response.status === 412) {
          continue;
        }
        if (!response.ok) {
          throw new Error(`Room scene write failed (${response.status})`);
        }

        savedVersions.set(socket, hashElementsVersion(reconciled));
        return toBrandedType<RemoteExcalidrawElement[]>([...reconciled]);
      }

      throw new Error("Room scene changed during each save attempt");
    },

    async load(roomId: string, roomKey: string, socket: Socket | null) {
      const request = await roomRequest(roomId, roomKey);
      const scene = await readScene(request, roomKey, true);
      if (scene && socket) {
        savedVersions.set(socket, hashElementsVersion(scene.elements));
      }
      return scene?.elements ?? null;
    },

    async loadFiles(roomId: string, roomKey: string, ids: readonly FileId[]) {
      const request = await roomRequest(roomId, roomKey);
      return loadEncryptedFiles(roomKey, ids, (id) =>
        request(`files/${encodeURIComponent(id)}`),
      );
    },

    async saveFiles(
      roomId: string,
      roomKey: string,
      files: { id: FileId; buffer: Uint8Array }[],
    ) {
      const request = await roomRequest(roomId, roomKey);
      const savedFiles: FileId[] = [];
      const erroredFiles: FileId[] = [];
      await Promise.all(
        files.map(async ({ id, buffer }) => {
          try {
            const response = await request(`files/${encodeURIComponent(id)}`, {
              method: "PUT",
              body: new Uint8Array(buffer),
            });
            (response.ok ? savedFiles : erroredFiles).push(id);
          } catch {
            erroredFiles.push(id);
          }
        }),
      );
      return { savedFiles, erroredFiles };
    },
  };
};
