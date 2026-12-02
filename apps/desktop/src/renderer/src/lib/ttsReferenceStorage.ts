const DB_NAME = "fern-tts-references:v1";
const STORE_NAME = "clips";

interface StoredClip {
  name: string;
  type: string;
  lastModified: number;
  blob: Blob;
}

export interface SerializedTtsReference {
  name: string;
  type: string;
  lastModified: number;
  dataBase64: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (db: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      resolve(db);
    };
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => finish(request.result);
      request.onerror = () => {
        console.warn("Could not open TTS reference storage:", request.error);
        finish(null);
      };
      request.onblocked = () => {
        console.warn("TTS reference storage open was blocked by another connection.");
        finish(null);
      };
    } catch (error) {
      console.warn("Could not initialize TTS reference storage:", error);
      finish(null);
    }
  });
}

export async function readTtsReference(threadId: string): Promise<File | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(threadId);
      req.onsuccess = () => {
        const stored = req.result as StoredClip | undefined;
        if (!stored?.blob || typeof stored.name !== "string") {
          resolve(null);
          return;
        }
        resolve(
          new File([stored.blob], stored.name, {
            type: stored.type || "audio/wav",
            lastModified: stored.lastModified || Date.now(),
          }),
        );
      };
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onabort = () => db.close();
    } catch {
      db.close();
      resolve(null);
    }
  });
}

export async function writeTtsReference(threadId: string, file: File | null): Promise<void> {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      if (file) {
        const entry: StoredClip = {
          name: file.name,
          type: file.type || "audio/wav",
          lastModified: file.lastModified || Date.now(),
          blob: file,
        };
        store.put(entry, threadId);
      } else {
        store.delete(threadId);
      }
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export async function readAllTtsReferences(
  threadIds: readonly string[],
): Promise<Map<string, SerializedTtsReference>> {
  const results = new Map<string, SerializedTtsReference>();
  for (const threadId of threadIds) {
    const file = await readTtsReference(threadId);
    if (!file) continue;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      results.set(threadId, {
        name: file.name,
        type: file.type || "audio/wav",
        lastModified: file.lastModified || Date.now(),
        dataBase64: bytesToBase64(bytes),
      });
    } catch (error) {
      console.warn(`Could not serialize TTS reference clip for ${threadId}:`, error);
    }
  }
  return results;
}

export async function writeAllTtsReferences(
  entries: ReadonlyMap<string, SerializedTtsReference>,
): Promise<void> {
  await clearTtsReferences();
  if (entries.size === 0) return;
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      for (const [threadId, item] of entries) {
        const bytes = base64ToBytes(item.dataBase64);
        const entry: StoredClip = {
          name: item.name,
          type: item.type || "audio/wav",
          lastModified: item.lastModified || Date.now(),
          blob: new Blob([bytes], { type: item.type || "audio/wav" }),
        };
        store.put(entry, threadId);
      }
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        console.warn("Could not restore TTS reference clips:", tx.error);
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    } catch (error) {
      console.warn("Could not write TTS reference clips:", error);
      db.close();
      resolve();
    }
  });
}

export async function clearTtsReferences(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}
