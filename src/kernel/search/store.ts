/**
 * One record in IndexedDB, for the search index to live in between sessions.
 *
 * Deliberately ignorant of what it is holding: the record is an opaque value
 * that `TitleIndex` stamps and validates, and this file only knows how to get
 * it in and out. That split is what keeps the version check in one place — the
 * side that knows what the bytes mean.
 *
 * **Nothing here throws or rejects.** The index is a cache in front of
 * `GET /api/notes`, never the record of what notes exist, so every failure —
 * a private window with storage blocked, a full quota, a database another tab
 * is upgrading — resolves to "no cache" and the notes are read from the server
 * as they always were.
 */

const DATABASE = "harness-search";
const VERSION = 1;
const STORE = "snapshots";
/** Only one record so far. Named rather than auto-keyed, so it is overwritten. */
const KEY = "note-titles";

let connection: Promise<IDBDatabase | null> | null = null;

function connect(): Promise<IDBDatabase | null> {
  // Server-side render, or a browser with IndexedDB switched off.
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }

  connection ??= new Promise<IDBDatabase | null>((resolve) => {
    const request = indexedDB.open(DATABASE, VERSION);

    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(STORE)) {
        database.createObjectStore(STORE);
      }
    };

    request.onsuccess = () => {
      const database = request.result;
      // A later build opening a newer version must not be blocked by this tab
      // holding the old one open — it would hang on `onblocked` until the tab
      // is closed, and a cache is not worth that.
      database.onversionchange = () => {
        database.close();
        connection = null;
      };
      resolve(database);
    };

    request.onerror = () => {
      // Cleared so a later write can try again: storage being unavailable is
      // often a state of the session rather than of the browser.
      connection = null;
      resolve(null);
    };
  });

  return connection;
}

/** The stored record, or null when there is none and when anything went wrong. */
export async function read(): Promise<unknown> {
  const database = await connect();
  if (!database) {
    return null;
  }

  return new Promise<unknown>((resolve) => {
    try {
      const request = database.transaction(STORE, "readonly").objectStore(STORE).get(KEY);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => resolve(null);
    } catch {
      // The store can be missing if the database was created by another build.
      resolve(null);
    }
  });
}

/**
 * Overwrites the record.
 *
 * @returns whether it landed, so a caller can keep its unsaved state marked
 *   dirty and try again on the next change rather than believing a write that
 *   hit the storage quota.
 */
export async function write(record: unknown): Promise<boolean> {
  const database = await connect();
  if (!database) {
    return false;
  }

  return new Promise<boolean>((resolve) => {
    try {
      const transaction = database.transaction(STORE, "readwrite");
      transaction.objectStore(STORE).put(record, KEY);
      transaction.oncomplete = () => resolve(true);
      transaction.onerror = () => resolve(false);
      transaction.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}
