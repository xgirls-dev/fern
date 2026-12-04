const DB_NAME = "fern-tts-references:v1";
const STORE_NAME = "clips";
let referenceWrites: Promise<void> = Promise.resolve();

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
      if (settled) { db?.close(); return; }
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
  await referenceWrites.catch(() => undefined);
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(threadId);
      req.onsuccess = () => {
        const stored = req.result as StoredClip | undefined;
        if (!(stored?.blob instanceof Blob) || typeof stored.name !== "string") {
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
      tx.onabort = () => { db.close(); resolve(null); };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

function editReferenceStorage(edit: (store: IDBObjectStore) => void): Promise<void> {
  const write = referenceWrites.catch(() => undefined).then(async () => {
    const db = await openDb();
    if (!db) throw new Error("Fern could not open its saved voice clips.");
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("Fern could not save the reference clip."));
        try {
          edit(tx.objectStore(STORE_NAME));
        } catch (error) {
          tx.abort();
          reject(error);
        }
      });
    } finally {
      db.close();
    }
  });
  referenceWrites = write;
  return write;
}

export function writeTtsReference(threadId: string, file: File | null): Promise<void> {
  return editReferenceStorage((store) => {
    if (file) {
      const entry: StoredClip = { name: file.name, type: file.type || "audio/wav", lastModified: file.lastModified, blob: file };
      store.put(entry, threadId);
    } else store.delete(threadId);
  });
}

export async function validateTtsReference(file: File): Promise<void> {
  if (!file.size) throw new Error("This clip is empty. Choose a WAV or FLAC with recorded speech.");
  if (!/\.(wav|flac)$/i.test(file.name)) throw new Error("Choose a WAV or FLAC audio file.");
  if (file.size > 12_000_000) throw new Error("Reference audio must be smaller than 12 MB.");

  const preview = new Audio();
  const url = URL.createObjectURL(file);
  try {
    await new Promise<void>((resolve, reject) => {
      const finish = (message?: string) => {
        clearTimeout(timeout);
        preview.onloadeddata = null;
        preview.onerror = null;
        if (message) reject(new Error(message));
        else resolve();
      };
      const timeout = setTimeout(() => finish("Fern could not load this clip. Choose another WAV or FLAC."), 8_000);
      preview.preload = "auto";
      preview.onloadeddata = () => finish(Number.isFinite(preview.duration) && preview.duration > 0
        ? undefined : "This clip contains no playable audio. Choose another recording.");
      preview.onerror = () => finish("This clip could not be decoded. Choose a playable WAV or FLAC.");
      preview.src = url;
    });
  } finally {
    preview.removeAttribute("src");
    preview.load();
    URL.revokeObjectURL(url);
  }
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

export function writeAllTtsReferences(
  entries: ReadonlyMap<string, SerializedTtsReference>,
): Promise<void> {
  return editReferenceStorage((store) => {
    store.clear();
    for (const [threadId, item] of entries) {
      const entry: StoredClip = {
        name: item.name,
        type: item.type || "audio/wav",
        lastModified: item.lastModified,
        blob: new Blob([base64ToBytes(item.dataBase64)], { type: item.type || "audio/wav" }),
      };
      store.put(entry, threadId);
    }
  });
}

export function clearTtsReferences(): Promise<void> {
  return editReferenceStorage((store) => { store.clear(); });
}
